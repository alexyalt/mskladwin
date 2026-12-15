'use strict';

/**
 * Склад у списания и оприходования.
 *
 * Инвентаризуют один склад — источник пары перемещения. Целевой склад виртуальный: туда уезжает факт
 * перемещением, и его остаток никто, кроме перемещения, не двигает. Поэтому списание и оприходование
 * считаются по складу-источнику, а документ, созданный на другом складе, не пишется вовсе — иначе
 * сервер увёл бы товар со своего склада, а локальная книга уменьшилась бы на источнике.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const offline = require('../src/server/offline');
const { DocumentRepository } = require('../src/server/documents');
const { DocumentType } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const STORE = `${API}/entity/store/00000000-0000-4000-8000-000000000001`;
const TARGET = `${API}/entity/store/00000000-0000-4000-8000-000000000002`;
const HREF = `${API}/entity/product/00000000-0000-4000-8000-000000000001`;

function snapshot() {
  return offline.normalizeSnapshot({
    sourceHref: `${STORE}?expand=organization`,
    targetHref: TARGET,
    sourceName: 'Склад А',
    targetName: 'Склад Б',
    items: [{ href: HREF, name: 'Товар', code: '00001', uom: 'шт', sourceQty: 10, targetQty: 0 }],
  });
}

const line = (type, quantity) => ({
  type,
  productHref: HREF,
  code: '00001',
  name: 'Товар',
  quantity,
  uom: 'шт',
});

test('списание уменьшает склад-источник', () => {
  const snap = offline.withPending(snapshot(), line(DocumentType.LOSS, 4));
  assert.equal(offline.sourceQty(snap, HREF), 6);
  assert.equal(offline.targetQty(snap, HREF), 0, 'виртуальный склад не трогаем');
});

test('оприходование увеличивает склад-источник', () => {
  const snap = offline.withPending(snapshot(), line(DocumentType.SUPPLY, 4));
  assert.equal(offline.sourceQty(snap, HREF), 14);
  assert.equal(offline.targetQty(snap, HREF), 0);
});

test('перемещение снимает с источника и кладёт на целевой', () => {
  const snap = offline.withPending(snapshot(), line(DocumentType.MOVE, 4));
  assert.equal(offline.sourceQty(snap, HREF), 6);
  assert.equal(offline.targetQty(snap, HREF), 4, 'очередь уже считается в живом остатке целевого');
  const baked = offline.baked(snap, line(DocumentType.MOVE, 4));
  assert.equal(offline.targetQty(baked, HREF), 4, 'после выгрузки факт остаётся на целевом');
});

test('списание и оприходование видят только остаток источника', () => {
  const snap = snapshot();
  assert.equal(offline.available(snap, HREF), 10);
  const after = offline.withPending(snap, line(DocumentType.LOSS, 7));
  assert.equal(offline.available(after, HREF), 3);
});

test('склады пары переживают запись и чтение снимка', () => {
  const snap = snapshot();
  assert.equal(snap.sourceHref, STORE, 'ссылка хранится без строки запроса');
  assert.equal(snap.targetHref, TARGET);

  const old = offline.normalizeSnapshot({ sourceName: 'А', targetName: 'Б' });
  assert.equal(old.sourceHref, '', 'снимок прежних версий складов не знает');
});

// ---------------------------------------------------------------- сторож остатков при выгрузке

function makeApi() {
  const state = { writes: 0, written: [] };
  return {
    state,
    async assortment() { return { rows: [] }; },
    async uoms() { return { rows: [] }; },
    async store() { return { name: 'Склад' }; },
    async stock() { return { rows: [] }; },
    async document() { return { applicable: false, positions: { rows: [] } }; },
    async positionPost(apiName, id, body) {
      state.writes += 1;
      state.written.push({ apiName, quantity: body.quantity });
      return [{ id: 'p1', assortment: body.assortment, quantity: body.quantity }];
    },
    async positionPut(apiName, id, positionId, body) {
      state.writes += 1;
      state.written.push({ apiName, quantity: body.quantity });
      return { id: positionId, quantity: body.quantity };
    },
  };
}

const doc = (type, storeHref, storeName) => ({
  type,
  id: 'd1',
  name: 'Документ',
  store: { href: storeHref, name: storeName },
  target: type === DocumentType.MOVE ? { href: TARGET, name: 'Склад Б' } : null,
});

/** Провайдер остатков из снимка: как `localstock.localStockProvider`, но с фиксированной парой складов. */
function stockProvider(source, target, sourceHref = STORE, sourceName = 'Склад А') {
  const provider = () => ({ source, target });
  provider.sourceHref = sourceHref;
  provider.sourceName = sourceName;
  return provider;
}

async function push(storeDoc, lines, provider) {
  const api = makeApi();
  const repository = new DocumentRepository(api);
  const outcome = await repository.pushPending({ [storeDoc.type]: storeDoc }, lines, { stockOf: provider });
  return { outcome, api };
}

test('списание проходит, когда товар есть на складе-источнике', async () => {
  const { outcome, api } = await push(doc(DocumentType.LOSS, STORE, 'Склад А'), [line(DocumentType.LOSS, 4)], stockProvider(40, 0));
  assert.equal(outcome.sent, 1);
  assert.equal(api.state.written[0].quantity, 4);
  assert.equal(api.state.written[0].apiName, 'loss');
});

test('списание не проходит, когда на складе-источнике не хватает', async () => {
  const { outcome, api } = await push(doc(DocumentType.LOSS, STORE, 'Склад А'), [line(DocumentType.LOSS, 4)], stockProvider(3, 40));
  assert.equal(outcome.sent, 0, 'чужой остаток не в счёт: на источнике только 3');
  assert.equal(api.state.writes, 0);
  assert.match(outcome.failed[0].reason, /Недостаточно/);
});

test('документ списания на другом складе не пишется: книга ведётся по источнику', async () => {
  const { outcome, api } = await push(doc(DocumentType.LOSS, TARGET, 'Склад Б'), [line(DocumentType.LOSS, 4)], stockProvider(40, 0));
  assert.equal(outcome.sent, 0);
  assert.equal(api.state.writes, 0);
  assert.match(outcome.failed[0].reason, /Склад Б/);
  assert.match(outcome.failed[0].reason, /Склад А/);
});

test('оприходование не сторожится и тоже требует склад-источник', async () => {
  const ok = await push(doc(DocumentType.SUPPLY, STORE, 'Склад А'), [line(DocumentType.SUPPLY, 99)], stockProvider(0, 0));
  assert.equal(ok.outcome.sent, 1, 'приход не может уйти в минус');

  const wrong = await push(doc(DocumentType.SUPPLY, TARGET, 'Склад Б'), [line(DocumentType.SUPPLY, 1)], stockProvider(0, 0));
  assert.equal(wrong.outcome.sent, 0);
  assert.match(wrong.outcome.failed[0].reason, /Склад Б/);
});

test('перемещение берёт со склада-источника', async () => {
  const short = await push(doc(DocumentType.MOVE, STORE, 'Склад А'), [line(DocumentType.MOVE, 4)], stockProvider(0, 40));
  assert.equal(short.outcome.sent, 0, 'на источнике пусто');

  const ok = await push(doc(DocumentType.MOVE, STORE, 'Склад А'), [line(DocumentType.MOVE, 4)], stockProvider(10, 0));
  assert.equal(ok.outcome.sent, 1);
});

test('снимок без ссылок на склады не мешает выгрузке', async () => {
  const provider = stockProvider(40, 0, '', '');
  const { outcome } = await push(doc(DocumentType.LOSS, TARGET, 'Склад Б'), [line(DocumentType.LOSS, 4)], provider);
  assert.equal(outcome.sent, 1, 'проверять нечем — последнее слово за сервером');
});
