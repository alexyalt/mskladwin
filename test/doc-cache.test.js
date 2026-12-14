'use strict';

/**
 * Кэш документа на время выгрузки очереди.
 *
 * Выгрузка идёт пачкой по товарам, и каждая строка раньше заново читала документ
 * с позициями. При лимите МойСклада «2 запроса в секунду» это половина времени
 * синхронизации: 10 строк — 10 лишних `GET`.
 *
 * С 2.0.0 документ читается один раз на тип и дальше живёт в кэше прогона: состояние
 * после каждой записи поддерживаем сами. Кэш живёт ровно один прогон и сбрасывается,
 * как только исход записи неизвестен: работать по устаревшим позициям нельзя —
 * следующая запись затрёт чужое изменение.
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

const nth = (n) => `${API}/entity/product/00000000-0000-4000-8000-00000000000${n}`;

const line = (productHref, quantity) => ({
  type: DocumentType.SUPPLY,
  productHref,
  code: '00001',
  name: 'Товар',
  quantity,
  uom: 'шт',
});

/**
 * Заглушка API: документ один, пишем в него позиции адресно.
 * `failFirstWrite` — обрыв на первой записи (исход неизвестен).
 */
function makeApi(options = {}) {
  const state = { positions: [], reads: 0, writes: 0, nextId: 1 };
  const asResponse = () => ({
    applicable: false,
    positions: { rows: state.positions.map((p) => ({ ...p })) },
  });

  return {
    state,
    async assortment() {
      return { rows: [{ meta: { href: HREF, type: 'product' }, name: 'Товар', code: '00001' }] };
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
    async positionPut(apiName, id, positionId, body) {
      state.writes += 1;
      if (options.failFirstWrite && state.writes === 1) throw new ApiError(M.noConnection);
      for (const row of state.positions) {
        if (row.id === positionId) row.quantity = body.quantity;
      }
      return { ...(state.positions.find((row) => row.id === positionId) || {}) };
    },
    async positionPost(apiName, id, body) {
      state.writes += 1;
      if (options.failFirstWrite && state.writes === 1) throw new ApiError(M.noConnection);
      const created = { id: `p${state.nextId}`, assortment: body.assortment, quantity: body.quantity };
      state.nextId += 1;
      state.positions.push(created);
      return { ...created };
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
  const pending = [1, 2, 3, 4, 5].map((n) => line(nth(n), 1));
  const { outcome } = await push(api, pending);

  assert.equal(outcome.sent, 5);
  assert.equal(api.state.reads, 1, 'пять строк — одно чтение документа');
});

test('пакет не теряет позиции: каждый товар дописан в тот же документ', async () => {
  const api = makeApi();
  await push(api, [line(HREF, 2), line(OTHER, 3)]);

  assert.equal(api.state.positions.length, 2);
  assert.equal(api.state.positions[0].assortment.meta.href, HREF);
  assert.equal(api.state.positions[0].quantity, 2);
  assert.equal(api.state.positions[1].assortment.meta.href, OTHER);
  assert.equal(api.state.positions[1].quantity, 3);
});

test('вне прогона кэша нет: следующий запуск читает документ заново', async () => {
  const api = makeApi();
  const { repository } = await push(api, [line(HREF, 2)]);
  assert.equal(api.state.reads, 1);

  await repository.pushPending(docs, [line(OTHER, 1)]);
  assert.equal(api.state.reads, 2, 'между прогонами документ перечитывается — его мог изменить кто-то ещё');
});

test('неизвестный исход записи сбрасывает кэш: следующий прогон читает документ заново', async () => {
  const api = makeApi({ failFirstWrite: true });
  const { outcome } = await push(api, [line(HREF, 2), line(OTHER, 3)]);

  assert.equal(outcome.unconfirmed.length, 1, 'первая строка осталась в очереди с меткой');
  assert.equal(outcome.sent, 1, 'вторая строка записана');
  assert.deepEqual(
    api.state.positions.map((p) => [p.assortment.meta.href, p.quantity]),
    [[OTHER, 3]],
    'в документе только подтверждённая позиция',
  );

  // Кэш прогона сброшен: следующий прогон обязан прочитать документ заново.
  await push(api, [line(HREF, 2)]);
  assert.equal(api.state.reads, 2, 'после обрыва документ перечитан, а не взят из кэша');
});
