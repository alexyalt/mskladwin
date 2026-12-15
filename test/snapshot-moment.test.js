'use strict';

/**
 * Дата, на которую снимок берёт остатки.
 *
 * Схема инвентаризации: списание и оприходование датированы раньше перемещения (00:58 против 01:00),
 * а перемещение отправляет факт на виртуальный целевой склад. Значит книга, которую правят сканы, —
 * остаток исходного склада на 00:58: на этот момент корректировки уже учтены, а перемещение ещё нет.
 * Целевой склад, наоборот, считается на 01:00 — на этот момент перемещение там уже учтено.
 *
 * В `report/stock/all` уходит `filter=store=…;moment=ГГГГ-ММ-ДД чч:мм:сс`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { DocumentRepository, momentFilter } = require('../src/server/documents');
const { ApiError } = require('../src/server/moysklad');
const offline = require('../src/server/offline');

const API = 'https://api.moysklad.ru/api/remap/1.2/entity/';
const SOURCE = `${API}store/s1`;
const TARGET = `${API}store/t1`;
const PRODUCT = `${API}product/p1`;

/** `moments` — даты по имени сущности: `move`, `loss`, `enter`. */
function fakeApi({ moments = { move: '2024-06-15 01:00:00.000' }, documentFails = false } = {}) {
  const calls = { stock: [], document: [] };
  const api = {
    async document(type, id, fields) {
      // `fields` — за чем пришли: `undefined` значит «нужна дата документа», иначе это чтение позиций.
      calls.document.push({ type, id, fields });
      if (documentFails) throw new ApiError('нет сети', { status: 503 });
      return { id, name: 'Д1', moment: moments[type] || '', positions: { rows: [] } };
    },
    async stock(query) {
      calls.stock.push(query.filter);
      if (!query.filter.startsWith(`store=${SOURCE}`)) return { rows: [] };
      return { rows: [{ meta: { href: PRODUCT }, name: 'Товар', code: '1', article: 'А-1', stock: 5 }] };
    },
    async assortment() {
      return { rows: [] };
    },
    async uoms() {
      return { rows: [] };
    },
  };
  return { api, calls };
}

const move = {
  type: 'MOVE',
  id: 'm1',
  name: 'П1',
  moment: '2024-01-01 00:00:00',
  store: { href: SOURCE, name: 'Склад' },
  target: { href: TARGET, name: 'Цель' },
};
const loss = { type: 'LOSS', id: 'l1', name: 'С1', store: { href: SOURCE, name: 'Склад' } };
const supply = { type: 'SUPPLY', id: 'e1', name: 'О1', store: { href: SOURCE, name: 'Склад' } };

test('momentFilter: дата МойСклад → формат фильтра отчёта', () => {
  assert.equal(momentFilter('2024-06-15 09:30:00.000'), '2024-06-15 09:30:00');
  assert.equal(momentFilter('2024-06-15T09:30:00'), '2024-06-15 09:30:00');
  assert.equal(momentFilter(''), '');
  assert.equal(momentFilter(null), '');
  assert.equal(momentFilter('мусор'), '');
});

test('без корректировок остатки обоих складов берутся на дату перемещения', async () => {
  const { api, calls } = fakeApi();
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, null, null);
  assert.deepEqual(calls.stock, [
    `store=${SOURCE};moment=2024-06-15 01:00:00`,
    `store=${TARGET};moment=2024-06-15 01:00:00`,
  ]);
  assert.equal(snapshot.stockMoment, '2024-06-15 01:00:00');
  assert.equal(snapshot.stockMomentKind, 'move');
  assert.equal(snapshot.momentWarning, '');
  assert.equal(snapshot.sourceTotal, 5);
});

test('обе стороны считаются на дату перемещения — после проведения источник пуст', async () => {
  const { api, calls } = fakeApi({ moments: { move: '2024-06-15 01:00:00', loss: '2024-06-15 00:58:00' } });
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, supply, loss);
  assert.deepEqual(calls.stock, [
    `store=${SOURCE};moment=2024-06-15 01:00:00`,
    `store=${TARGET};moment=2024-06-15 01:00:00`,
  ]);
  assert.equal(snapshot.stockMoment, '2024-06-15 01:00:00');
  assert.equal(snapshot.stockMomentKind, 'move');
});

test('даты корректировок книга не сдвигают', async () => {
  // Настройки момента больше нет: и самая ранняя корректировка, и самая поздняя одинаково
  // не влияют на дату книги — она всегда на перемещении.
  const { api, calls } = fakeApi({ moments: { move: '2024-06-15 01:00:00', loss: '2024-06-14 23:40:00', enter: '2024-06-16 09:00:00' } });
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, supply, loss);
  assert.equal(calls.stock[0], `store=${SOURCE};moment=2024-06-15 01:00:00`);
  assert.equal(snapshot.stockMoment, '2024-06-15 01:00:00');
});

test('предупреждения о перепутанных датах больше нет', async () => {
  const { api } = fakeApi({ moments: { move: '2024-06-15 01:00:00', loss: '2024-06-15 02:00:00' } });
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, null, loss);
  assert.equal(snapshot.momentWarning, '', 'перестановка дат книгу не меняет — предупреждать не о чем');
  assert.equal(snapshot.stockMoment, '2024-06-15 01:00:00');
});

test('позиции документов корректировки всё равно попадают в книгу', async () => {
  // Дату они больше не задают, но товар, который есть только в списании, обязан быть в снимке:
  // иначе он не найдётся при сканировании.
  const { api, calls } = fakeApi({ moments: { move: '2024-06-15 01:00:00', loss: '2024-06-15 00:58:00' } });
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, supply, loss);
  assert.ok(calls.document.some((call) => call.id === 'l1'), 'позиции списания прочитаны');
  assert.equal(snapshot.items.length > 0, true);
});

test('у корректировки нет даты — книга на дату перемещения', async () => {
  const { api, calls } = fakeApi({ moments: { move: '2024-06-15 01:00:00', loss: '' } });
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, null, loss);
  assert.equal(calls.stock[0], `store=${SOURCE};moment=2024-06-15 01:00:00`);
  assert.equal(snapshot.stockMomentKind, 'move');
});

test('документ не перечитался — берётся известная дата перемещения', async () => {
  const { api, calls } = fakeApi({ documentFails: true });
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, null, null);
  assert.equal(calls.stock[0], `store=${SOURCE};moment=2024-01-01 00:00:00`);
  assert.equal(snapshot.stockMoment, '2024-01-01 00:00:00');
});

test('дат нет нигде — остатки на текущий момент, без moment в фильтре', async () => {
  const { api, calls } = fakeApi({ moments: {} });
  const snapshot = await new DocumentRepository(api).loadSnapshot({ ...move, moment: '' }, null, null);
  assert.equal(calls.stock[0], `store=${SOURCE}`);
  assert.equal(snapshot.stockMoment, '');
  assert.equal(snapshot.stockMomentKind, '');
});

test('дата книги и её происхождение переживают сохранение снимка на диск', () => {
  const restored = offline.normalizeSnapshot({
    moveId: 'm1',
    savedAt: 1,
    stockMoment: '2024-06-15 00:58:00',
    stockMomentKind: 'corrections',
    momentWarning: 'reversed',
  });
  assert.equal(restored.stockMoment, '2024-06-15 00:58:00');
  assert.equal(restored.stockMomentKind, 'corrections');
  assert.equal(restored.momentWarning, 'reversed');

  const old = offline.normalizeSnapshot({ moveId: 'm1', savedAt: 1 });
  assert.equal(old.stockMoment, '', 'снимок прежних версий');
  assert.equal(old.stockMomentKind, '');
  assert.equal(old.momentWarning, '');
});

// ---------------------------------------------------------------- режим `move` — поведение до 2.0.0

test('режим move: обе стороны на дату перемещения, книга включает перемещение', async () => {
  const { api, calls } = fakeApi({ moments: { move: '2024-06-15 01:00:00', loss: '2024-06-15 00:58:00' } });
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, null, loss, { momentMode: 'move' });
  assert.deepEqual(calls.stock, [
    `store=${SOURCE};moment=2024-06-15 01:00:00`,
    `store=${TARGET};moment=2024-06-15 01:00:00`,
  ]);
  assert.equal(snapshot.stockMoment, '2024-06-15 01:00:00');
  assert.equal(snapshot.stockMomentKind, 'move');
  assert.equal(snapshot.momentWarning, '', 'дату корректировок в этом режиме не читаем — и предупреждать не о чем');
  assert.deepEqual(
    calls.document.filter((call) => call.fields === undefined).map((call) => call.type),
    ['move'],
    'дата корректировок в этом режиме не читается — запрашивается только перемещение',
  );
});

test('лишний аргумент режима игнорируется: книга всё равно на дату перемещения', async () => {
  const { api, calls } = fakeApi({ moments: { move: '2024-06-15 01:00:00', loss: '2024-06-15 00:58:00' } });
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, supply, loss, { momentMode: 'corrections' });
  assert.equal(calls.stock[0], `store=${SOURCE};moment=2024-06-15 01:00:00`);
  assert.equal(snapshot.stockMomentKind, 'move');
});
