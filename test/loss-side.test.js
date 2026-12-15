'use strict';

/**
 * Сторона склада у списания и оприходования.
 *
 * Снимок остатков строится по паре складов перемещения «ИЗ» → «В». Списание и оприходование — отдельные
 * документы со своим складом, и он не обязан быть первым из пары. До этой правки любой такой документ
 * считался документом склада-источника: сторож проверял остаток первого склада, а очередь списывала
 * количество с него же — даже когда документ писал во второй.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const offline = require('../src/server/offline');
const { DocumentRepository } = require('../src/server/documents');
const { DocumentType } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const STORE = `${API}/entity/store/00000000-0000-4000-8000-000000000001`;
const TARGET = `${API}/entity/store/00000000-0000-4000-8000-000000000002`;
const THIRD = `${API}/entity/store/00000000-0000-4000-8000-000000000003`;
const HREF = `${API}/entity/product/00000000-0000-4000-8000-000000000001`;

function snapshot() {
  return offline.normalizeSnapshot({
    sourceHref: STORE,
    targetHref: TARGET,
    sourceName: 'Склад А',
    targetName: 'Склад Б',
    items: [
      { href: HREF, name: 'Товар', code: '00001', uom: 'шт', sourceQty: 10, targetQty: 2 },
    ],
  });
}

const line = (type, quantity, side) => ({
  type,
  side,
  productHref: HREF,
  code: '00001',
  name: 'Товар',
  quantity,
  uom: 'шт',
});

test('списание со второго склада снимает со второго и не трогает первый', () => {
  const snap = offline.withPending(snapshot(), line(DocumentType.LOSS, 2, offline.SIDE.TARGET));
  assert.equal(offline.targetQty(snap, HREF), 0, 'со второго склада списано 2 из 2');
  assert.equal(offline.sourceQty(snap, HREF), 10, 'первый склад не изменился');
});

test('оприходование на второй склад добавляет второму', () => {
  const snap = offline.withPending(snapshot(), line(DocumentType.SUPPLY, 3, offline.SIDE.TARGET));
  assert.equal(offline.targetQty(snap, HREF), 5);
  assert.equal(offline.sourceQty(snap, HREF), 10);
});

test('оприходование на первый склад добавляет первому', () => {
  const snap = offline.withPending(snapshot(), line(DocumentType.SUPPLY, 3, offline.SIDE.SOURCE));
  assert.equal(offline.sourceQty(snap, HREF), 13);
  assert.equal(offline.targetQty(snap, HREF), 2);
});

test('строка старой очереди без стороны считается строкой первого склада', () => {
  const snap = offline.withPending(snapshot(), line(DocumentType.LOSS, 4, undefined));
  assert.equal(offline.sourceQty(snap, HREF), 6);
  assert.equal(offline.targetQty(snap, HREF), 2);
});

test('склад вне пары не двигает ни один из двух', () => {
  const snap = offline.withPending(snapshot(), line(DocumentType.LOSS, 4, offline.SIDE.NONE));
  assert.equal(offline.sourceQty(snap, HREF), 10);
  assert.equal(offline.targetQty(snap, HREF), 2);
});

test('доступное количество считается по стороне документа', () => {
  const snap = snapshot();
  assert.equal(offline.available(snap, HREF, offline.SIDE.SOURCE), 10);
  assert.equal(offline.available(snap, HREF, offline.SIDE.TARGET), 2);
  assert.equal(offline.available(snap, HREF, offline.SIDE.NONE), null, 'по третьему складу данных нет');
  assert.equal(offline.available(snap, HREF), 10, 'без стороны — прежнее поведение');
});

test('сторона документа определяется по ссылке склада', () => {
  const snap = snapshot();
  assert.equal(offline.sideOf(snap, STORE), offline.SIDE.SOURCE);
  assert.equal(offline.sideOf(snap, `${TARGET}?expand=organization`), offline.SIDE.TARGET, 'строка запроса не мешает');
  assert.equal(offline.sideOf(snap, THIRD), offline.SIDE.NONE, 'третий склад вне пары');
  assert.equal(offline.sideOf(snap, ''), offline.SIDE.SOURCE, 'склад неизвестен — как раньше');

  const old = offline.normalizeSnapshot({ sourceName: 'А', targetName: 'Б' });
  assert.equal(offline.sideOf(old, TARGET), offline.SIDE.SOURCE, 'снимок старого формата складов не знает');
});

test('склады пары и сторона строки переживают запись и чтение снимка', () => {
  const raw = {
    sourceHref: `${STORE}?expand=organization`,
    targetHref: TARGET,
    items: [{ href: HREF, sourceQty: 1, targetQty: 0 }],
    pending: [line(DocumentType.LOSS, 1, offline.SIDE.TARGET)],
  };
  const snap = offline.normalizeSnapshot(raw);
  assert.equal(snap.sourceHref, STORE, 'ссылка хранится без строки запроса');
  assert.equal(snap.targetHref, TARGET);
  assert.equal(snap.pending[0].side, offline.SIDE.TARGET);

  const garbage = offline.normalizeSnapshot({ pending: [line(DocumentType.LOSS, 1, 'куда-то')] });
  assert.equal(garbage.pending[0].side, offline.SIDE.SOURCE, 'незнакомая сторона не ломает учёт');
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
      // Живой МойСклад отвечает на создание позиции массивом.
      return [{ id: 'p1', assortment: body.assortment, quantity: body.quantity }];
    },
    async positionPut(apiName, id, positionId, body) {
      state.writes += 1;
      state.written.push({ apiName, quantity: body.quantity });
      return { id: positionId, quantity: body.quantity };
    },
  };
}

const lossDoc = {
  type: DocumentType.LOSS,
  id: 'l1',
  name: 'Списание 1',
  store: { href: TARGET, name: 'Склад Б' },
  target: null,
};

async function pushLoss(lines, stock) {
  const api = makeApi();
  const repository = new DocumentRepository(api);
  const outcome = await repository.pushPending(
    { [DocumentType.LOSS]: lossDoc },
    lines,
    { stockOf: () => stock },
  );
  return { outcome, api };
}

test('списание со второго склада не проходит по остатку первого', async () => {
  // На первом складе 40 штук, на втором — ни одной. Очередь просит 4 со второго.
  const { outcome, api } = await pushLoss(
    [line(DocumentType.LOSS, 4, offline.SIDE.TARGET)],
    { source: 40, target: 0 },
  );
  assert.equal(outcome.sent, 0, 'писать нечего: на этом складе товара нет');
  assert.equal(api.state.writes, 0, 'ни одной записи в документ');
  assert.equal(outcome.failed.length, 1);
  assert.match(outcome.failed[0].reason, /Недостаточно/, outcome.failed[0].reason);
});

test('списание со второго склада проходит, когда товар есть на втором', async () => {
  const { outcome, api } = await pushLoss(
    [line(DocumentType.LOSS, 4, offline.SIDE.TARGET)],
    { source: 40, target: 5 },
  );
  assert.equal(outcome.sent, 1);
  assert.equal(api.state.writes, 1);
  assert.equal(api.state.written[0].quantity, 4);
  assert.equal(api.state.written[0].apiName, 'loss', 'пишем в документ списания');
});

test('списание со склада-источника по-прежнему считается по первому складу', async () => {
  const { outcome, api } = await pushLoss(
    [line(DocumentType.LOSS, 4, offline.SIDE.SOURCE)],
    { source: 3, target: 40 },
  );
  assert.equal(outcome.sent, 0, 'на первом складе только 3');
  assert.equal(api.state.writes, 0);
});

test('склад вне пары: сторож не выдумывает остаток и последнее слово за сервером', async () => {
  const { outcome, api } = await pushLoss(
    [line(DocumentType.LOSS, 4, offline.SIDE.NONE)],
    { source: 0, target: 0 },
  );
  assert.equal(api.state.writes, 1, 'по третьему складу снимка нет — проверять нечем');
  assert.equal(outcome.sent, 1);
});

test('перемещение берёт со склада-источника, какую бы сторону ни несла строка', async () => {
  const api = makeApi();
  const repository = new DocumentRepository(api);
  const move = {
    type: DocumentType.MOVE,
    id: 'm1',
    name: 'Перемещение 1',
    store: { href: STORE, name: 'Склад А' },
    target: { href: TARGET, name: 'Склад Б' },
  };
  const outcome = await repository.pushPending(
    { [DocumentType.MOVE]: move },
    [{ ...line(DocumentType.MOVE, 4, offline.SIDE.TARGET) }],
    { stockOf: () => ({ source: 0, target: 40 }) },
  );
  assert.equal(outcome.sent, 0, 'на первом складе пусто, перемещать нечего');
  assert.equal(api.state.writes, 0);
});
