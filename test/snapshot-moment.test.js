'use strict';

/**
 * Офлайн-снимок берёт остатки на дату документа перемещения (`moment`), а не на
 * текущий момент: в `report/stock/all` уходит `filter=store=…;moment=ГГГГ-ММ-ДД чч:мм:сс`.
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

function fakeApi({ moment = '2024-06-15 09:30:00.000', documentFails = false } = {}) {
  const calls = { stock: [], document: [] };
  const api = {
    async document(type, id) {
      calls.document.push({ type, id });
      if (documentFails) throw new ApiError('нет сети', { status: 503 });
      return { id, name: 'П1', moment };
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

test('momentFilter: дата МойСклад → формат фильтра отчёта', () => {
  assert.equal(momentFilter('2024-06-15 09:30:00.000'), '2024-06-15 09:30:00');
  assert.equal(momentFilter('2024-06-15T09:30:00'), '2024-06-15 09:30:00');
  assert.equal(momentFilter(''), '');
  assert.equal(momentFilter(null), '');
  assert.equal(momentFilter('мусор'), '');
});

test('остатки обоих складов запрашиваются на дату перемещения', async () => {
  const { api, calls } = fakeApi();
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, null, null);
  assert.deepEqual(calls.stock, [
    `store=${SOURCE};moment=2024-06-15 09:30:00`,
    `store=${TARGET};moment=2024-06-15 09:30:00`,
  ]);
  assert.deepEqual(calls.document, [{ type: 'move', id: 'm1' }]);
  assert.equal(snapshot.stockMoment, '2024-06-15 09:30:00');
  assert.equal(snapshot.sourceTotal, 5);
});

test('если документ не перечитался — берётся известная дата перемещения', async () => {
  const { api, calls } = fakeApi({ documentFails: true });
  const snapshot = await new DocumentRepository(api).loadSnapshot(move, null, null);
  assert.equal(calls.stock[0], `store=${SOURCE};moment=2024-01-01 00:00:00`);
  assert.equal(snapshot.stockMoment, '2024-01-01 00:00:00');
});

test('без даты у документа — остатки на текущий момент (без moment в фильтре)', async () => {
  const { api, calls } = fakeApi({ moment: '', documentFails: false });
  const snapshot = await new DocumentRepository(api).loadSnapshot({ ...move, moment: '' }, null, null);
  assert.equal(calls.stock[0], `store=${SOURCE}`);
  assert.equal(snapshot.stockMoment, '');
});

test('stockMoment переживает сохранение снимка на диск', () => {
  const restored = offline.normalizeSnapshot({ moveId: 'm1', savedAt: 1, stockMoment: '2024-06-15 09:30:00' });
  assert.equal(restored.stockMoment, '2024-06-15 09:30:00');
  assert.equal(offline.normalizeSnapshot({ moveId: 'm1', savedAt: 1 }).stockMoment, '');
});
