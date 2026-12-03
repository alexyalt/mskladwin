'use strict';

/**
 * Остатки перемещения одним запросом (1.3.0).
 *
 * Раньше на каждую строку очереди перемещения уходило два запроса `report/stock/all`:
 * по исходному и по целевому складу. При лимите МойСклад «2 запроса в секунду» это
 * ровно один запрос в секунду на строку — сотня строк растягивалась на минуты.
 * `report/stock/bystore` отдаёт остатки обоих складов одной строкой товара.
 *
 * Главное требование к оптимизации: при любом сомнении в отчёте возвращаемся
 * к прежнему поведению (`stockOf` по складам). Молчаливая подмена остатка нулём
 * превратилась бы в ложное «недостаточно товара» и остановила бы отгрузку.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { DocumentRepository } = require('../src/server/documents');
const { ApiError } = require('../src/server/moysklad');
const { DocumentType, M, LIMITS } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const PRODUCT = `${API}/entity/product/00000000-0000-4000-8000-000000000001`;
const VARIANT = `${API}/entity/variant/00000000-0000-4000-8000-000000000002`;
const STORE = `${API}/entity/store/00000000-0000-4000-8000-000000000011`;
const TARGET = `${API}/entity/store/00000000-0000-4000-8000-000000000012`;

const move = {
  type: DocumentType.MOVE,
  id: 'm1',
  name: 'Перемещение 1',
  store: { href: STORE, name: 'Основной склад' },
  target: { href: TARGET, name: 'Первый склад' },
};

/** Заглушка отчёта «остатки по складам»: одна строка товара с массивом `stockByStore`. */
function bystoreRow(productHref, stocks) {
  return {
    meta: { href: `${productHref}?expand=supplier`, type: 'product' },
    stockByStore: Object.keys(stocks).map((href) => ({
      meta: { href, type: 'store' },
      name: 'склад',
      stock: stocks[href],
    })),
  };
}

/**
 * Заглушка API. `bystore` описывает ответ отчёта по складам:
 * `'ok'` — штатный ответ, `'empty'` — товара нет на обоих складах,
 * `'no-field'` — строки без `stockByStore` (другая схема отчёта), `'fail'` — отказ 400.
 */
function makeApi(options = {}) {
  const state = { stock: 0, bystore: 0, filters: [], stores: [] };
  const live = options.stores || { [STORE]: 25, [TARGET]: 10 };

  const api = {
    state,
    async bystore({ filter, limit }) {
      state.bystore += 1;
      state.filters.push(filter);
      state.stores.push(limit);
      const mode = options.bystore || 'ok';
      if (mode === 'fail') throw new ApiError(M.noConnection, { status: 400 });
      if (mode === 'empty') return { rows: [], meta: { size: 0 } };
      if (mode === 'no-field') return { rows: [{ meta: { href: PRODUCT, type: 'product' } }] };
      return { rows: [bystoreRow(PRODUCT, live)], meta: { size: 1 } };
    },
    async stock({ filter }) {
      state.stock += 1;
      state.filters.push(filter);
      const store = String(filter).split('store=')[1] || '';
      return { rows: [{ stock: live[store] || 0 }] };
    },
  };

  if (options.withoutBystore) delete api.bystore;
  return api;
}

test('остатки обоих складов перемещения берутся одним запросом отчёта', async () => {
  const api = makeApi();
  const repository = new DocumentRepository(api);

  const pair = await repository.stockPair('product', PRODUCT, STORE, TARGET);

  assert.deepEqual(pair, { source: 25, target: 10 });
  assert.equal(api.state.bystore, 1, 'отчёт по складам запрошен один раз');
  assert.equal(api.state.stock, 0, 'report/stock/all по каждому складу не нужен');
  assert.equal(api.state.filters[0], `product=${PRODUCT}`, 'фильтр — по товару, без склада');
});

test('модификация фильтруется как variant, а не product', async () => {
  const api = makeApi();
  const repository = new DocumentRepository(api);

  await repository.stockPair('variant', VARIANT, STORE, TARGET);

  assert.equal(api.state.filters[0], `variant=${VARIANT}`);
});

test('отчёт недоступен (старая версия API) — откат на запрос по каждому складу', async () => {
  const api = makeApi({ bystore: 'fail' });
  const repository = new DocumentRepository(api);

  const pair = await repository.stockPair('product', PRODUCT, STORE, TARGET);

  assert.deepEqual(pair, { source: 25, target: 10 }, 'остатки те же, что и по отчёту');
  assert.equal(api.state.stock, 2, 'по одному запросу на склад — как было до 1.3.0');
});

test('клиент без метода bystore работает по-старому', async () => {
  const api = makeApi({ withoutBystore: true });
  const repository = new DocumentRepository(api);

  const pair = await repository.stockPair('product', PRODUCT, STORE, TARGET);

  assert.deepEqual(pair, { source: 25, target: 10 });
  assert.equal(api.state.stock, 2);
});

test('смена схемы отчёта не превращается в нулевой остаток', async () => {
  // В ответе есть строки, но поля `stockByStore` нет: считать это «остатка нет» нельзя —
  // перемещение упало бы с «недостаточно товара» на ровном месте.
  const api = makeApi({ bystore: 'no-field' });
  const repository = new DocumentRepository(api);

  const pair = await repository.stockPair('product', PRODUCT, STORE, TARGET);

  assert.deepEqual(pair, { source: 25, target: 10 }, 'остатки получены запросами по каждому складу');
  assert.equal(api.state.stock, 2, 'непонятный отчёт — повод откатиться, а не обнулить');
});

test('товара нет на обоих складах: отчёт пуст — это законный нулевой остаток', async () => {
  const api = makeApi({ bystore: 'empty' });
  const repository = new DocumentRepository(api);

  const pair = await repository.stockPair('product', PRODUCT, STORE, TARGET);

  assert.deepEqual(pair, { source: 0, target: 0 });
  assert.equal(api.state.stock, 0, 'пустой отчёт не повод для дополнительных запросов');
});

test('перемещение в документе: одна строка очереди — один запрос остатков', async () => {
  const api = makeApi();
  api.document = async () => ({ applicable: false, positions: { rows: [] } });
  api.updateDocument = async (apiName, id, body) => ({
    applicable: false,
    positions: { rows: body.positions },
  });
  const repository = new DocumentRepository(api);

  const result = await repository.addToDocument(
    move,
    { meta: { href: PRODUCT, type: 'product' }, name: 'Товар', code: '00001' },
    3,
  );

  assert.equal(api.state.bystore, 1, 'на перемещение — один запрос отчёта, а не два');
  assert.equal(api.state.stock, 0);
  assert.equal(result.confirmed, true);
  assert.equal(result.storeBefore, 25, 'остаток исходного склада');
  assert.equal(result.sourceAfter, 22);
  assert.equal(result.targetAfter, 13, 'к остатку целевого склада прибавилось количество');
});

test('приход и списание остались на отчёте по одному складу', async () => {
  for (const type of [DocumentType.SUPPLY, DocumentType.LOSS]) {
    const api = makeApi();
    api.document = async () => ({ applicable: false, positions: { rows: [] } });
    api.updateDocument = async (apiName, id, body) => ({
      applicable: false,
      positions: { rows: body.positions },
    });
    const repository = new DocumentRepository(api);
    const doc = { type, id: 'd1', name: 'Документ', store: { href: STORE, name: 'Склад' }, target: null };

    await repository.addToDocument(
      doc,
      { meta: { href: PRODUCT, type: 'product' }, name: 'Товар', code: '00001' },
      1,
    );

    assert.equal(api.state.bystore, 0, `${type}: отчёт по складам не нужен`);
    assert.equal(api.state.stock, 1, `${type}: хватает одного запроса по складу`);
  }
});

test('лимит строк отчёта допускает товар с модификациями', () => {
  assert.ok(LIMITS.STOCK_BATCH_LIMIT >= 50, 'иначе строки модификаций обрежутся и остаток занизится');
});
