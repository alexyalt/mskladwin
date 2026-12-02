'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const offline = require('../src/server/offline');

function snapshot() {
  return offline.normalizeSnapshot({
    moveId: 'm1',
    moveName: 'П1',
    savedAt: 1,
    sourceName: 'Основной',
    targetName: 'Первый',
    items: [
      { href: 'p1', name: 'Яблоко красное', code: '00001', article: 'A1', uom: 'шт', sourceQty: 10, targetQty: 0 },
      { href: 'p2', name: 'арбуз', code: '00002', article: 'A2', uom: 'кг', sourceQty: 3, targetQty: 5 },
      { href: 'p3', name: 'Банан', code: '00003', article: 'A3', uom: 'шт', sourceQty: 0, targetQty: 2 },
      { href: 'p4', name: 'Груша', code: '00004', article: 'A4', uom: 'шт', sourceQty: 4, targetQty: 0 },
    ],
    pending: [],
  });
}

const line = (type, href, quantity) => ({
  type,
  productHref: href,
  code: 'x',
  name: 'x',
  quantity,
  uom: 'шт',
});

test('stockRows: источник показывает живой остаток с учётом очереди и скрывает нули', () => {
  const snap = snapshot();
  const rows = offline.stockRows(snap, 'source');
  const names = rows.map((row) => row.name);
  assert.deepEqual(names, ['арбуз', 'Груша', 'Яблоко красное']);
  assert.equal(rows.find((row) => row.code === '00001').quantity, 10);
});

test('stockRows: списание в очереди уменьшает остаток источника', () => {
  const snap = offline.normalizeSnapshot({
    ...snapshot(),
    pending: [line('LOSS', 'p1', 4)],
  });
  const row = offline.stockRows(snap, 'source').find((r) => r.code === '00001');
  assert.equal(row.quantity, 6);
});

test('stockRows: перемещение из очереди уменьшает источник и увеличивает цель', () => {
  const snap = offline.normalizeSnapshot({
    ...snapshot(),
    pending: [line('MOVE', 'p2', 2)],
  });
  const source = offline.stockRows(snap, 'source').find((r) => r.code === '00002');
  const target = offline.stockRows(snap, 'target').find((r) => r.code === '00002');
  assert.equal(source.quantity, 1);
  assert.equal(target.quantity, 7);
});

test('stockRows: позиция, полностью списанная в очереди, исчезает из списка', () => {
  const snap = offline.normalizeSnapshot({
    ...snapshot(),
    pending: [line('LOSS', 'p4', 4)],
  });
  assert.equal(offline.stockRows(snap, 'source').some((r) => r.code === '00004'), false);
});

test('stockRows: строки содержат код, наименование, количество и единицу измерения', () => {
  const row = offline.stockRows(snapshot(), 'source').find((r) => r.code === '00001');
  assert.equal(row.name, 'Яблоко красное');
  assert.equal(row.uom, 'шт');
  assert.equal(row.quantityText, '10');
});

test('stockRows: сортировка по наименованию без учёта регистра', () => {
  const names = offline.stockRows(snapshot(), 'target').map((r) => r.name);
  assert.deepEqual(names, ['арбуз', 'Банан']);
});
