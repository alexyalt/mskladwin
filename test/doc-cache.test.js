'use strict';

/**
 * Кэш документа на время выгрузки очереди (1.3.0).
 *
 * Выгрузка идёт по строкам, и каждая строка раньше заново читала документ с позициями. При лимите
 * МойСклад «2 запроса в секунду» это половина времени синхронизации: 10 строк — 10 лишних `GET`.
 * Кэш живёт ровно один прогон и сбрасывается, как только исход записи неизвестен: работать
 * по устаревшим позициям нельзя — следующая запись затрёт чужое изменение.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { DocumentRepository } = require('../src/server/documents');
const { ApiError } = require('../src/server/moysklad');
const { DocumentType, M } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const HREF = `${API}/entity/product/00000000-0000-4000-8000-000000000001`;
const OTHER = `${API}/entity/product/00000000-0000-4000-8000-000000000002`;
const STORE = `${API}/entity/store/00000000-0000-4000-8000-000000000001`;

const doc = {
  type: DocumentType.SUPPLY,
  id: 'p1',
  name: 'Оприходование 1',
  store: { href: STORE, name: 'Основной склад' },
};
const docs = { [DocumentType.SUPPLY]: doc };

const line = (productHref, code, quantity) => ({
  type: DocumentType.SUPPLY,
  productHref,
  code,
  name: 'Товар',
  quantity,
  uom: 'шт',
});

/** Заглушка API: документ один, пишем в него позиции; `failFirstWrite` — обрыв на первой записи. */
function makeApi(options = {}) {
  const state = { positions: [], reads: 0, writes: 0 };
  const asResponse = () => ({
    applicable: false,
    positions: { rows: state.positions.map((p) => ({ ...p })) },
  });

  return {
    state,
    async assortment(filter) {
      const href = filter.includes(OTHER.split('/').pop()) ? OTHER : HREF;
      return { rows: [{ meta: { href, type: 'product' }, name: 'Товар', code: '00001' }] };
    },
    async uoms() {
      return { rows: [] };
    },
    async stock() {
      return { rows: [{ stock: 100 }] };
    },
    async document() {
      state.reads += 1;
      return asResponse();
    },
    async updateDocument(apiName, id, body) {
      state.writes += 1;
      if (options.failFirstWrite && state.writes === 1) throw new ApiError(M.noConnection);
      state.positions = (Array.isArray(body.positions) ? body.positions : []).map((p) => ({
        assortment: p.assortment,
        quantity: p.quantity,
      }));
      return asResponse();
    },
  };
}

async function push(api, pending) {
  const repository = new DocumentRepository(api);
  const outcome = await repository.pushPending(docs, pending);
  return { outcome, repository };
}

test('документ читается один раз за прогон, а не на каждую строку', async () => {
  const api = makeApi();
  const { outcome } = await push(api, [line(HREF, '00001', 2), line(OTHER, '00002', 3)]);

  assert.equal(outcome.sent, 2, 'обе строки подтверждены записью');
  assert.equal(api.state.writes, 2, 'на каждую строку — своя запись');
  assert.equal(api.state.reads, 1, 'документ прочитан один раз на весь прогон');
  assert.deepEqual(
    api.state.positions.map((p) => p.quantity),
    [2, 3],
    'позиции второй строки легли поверх состояния после первой',
  );
});

test('строчный мерж не теряет позиции: второй товар дописан в тот же документ', async () => {
  const api = makeApi();
  await push(api, [line(HREF, '00001', 2), line(OTHER, '00002', 3)]);

  assert.equal(api.state.positions.length, 2);
  assert.equal(api.state.positions[0].assortment.meta.href, HREF);
  assert.equal(api.state.positions[1].assortment.meta.href, OTHER);
});

test('вне прогона кэша нет: следующий запуск читает документ заново', async () => {
  const api = makeApi();
  const { repository } = await push(api, [line(HREF, '00001', 2)]);
  assert.equal(api.state.reads, 1);

  await repository.pushPending(docs, [line(OTHER, '00002', 1)]);
  assert.equal(api.state.reads, 2, 'между прогонами документ перечитывается — его мог изменить кто-то ещё');
});

test('неизвестный исход записи сбрасывает кэш: следующая строка читает документ заново', async () => {
  const api = makeApi({ failFirstWrite: true });
  const { outcome } = await push(api, [line(HREF, '00001', 2), line(OTHER, '00002', 3)]);

  assert.equal(outcome.unconfirmed.length, 1, 'первая строка осталась в очереди с меткой');
  assert.equal(outcome.sent, 1, 'вторая строка записана');
  assert.equal(api.state.reads, 2, 'после обрыва документ перечитан, а не взят из кэша');
  assert.deepEqual(
    api.state.positions.map((p) => p.quantity),
    [3],
    'в документе только подтверждённая позиция',
  );
});
