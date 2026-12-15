'use strict';

/**
 * Локальная проверка остатка перед записью (раньше жила в `hybrid.js`).
 *
 * Смысл модуля один: не писать списание на товар, которого нет. Поэтому проверяется не только
 * цифра, но и отказ — по устаревшему снимку и по незнакомому товару проверка молчит, а не
 * блокирует выгрузку.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { localStockProvider, TUNING } = require('../src/server/localstock');
const offline = require('../src/server/offline');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const PRODUCT = `${API}/entity/product/p1`;

const snapshot = (overrides = {}) =>
  offline.normalizeSnapshot({
    moveId: 'm1',
    moveName: 'П1',
    savedAt: 1000,
    sourceHref: `${API}/entity/store/s1`,
    sourceName: 'Основной склад',
    targetName: 'Первый',
    items: [{ href: PRODUCT, name: 'Товар', code: '1', uom: 'шт', sourceQty: 7, targetQty: 3 }],
    pending: [],
    ...overrides,
  });

test('остаток берётся из снимка по обоим складам', () => {
  const provider = localStockProvider(snapshot(), 1000);
  assert.deepEqual(provider(null, PRODUCT), { source: 7, target: 3 });
});

test('склад книги и его имя видны вызывающему: по ним проверяется документ', () => {
  const provider = localStockProvider(snapshot(), 1000);
  assert.equal(provider.sourceHref, `${API}/entity/store/s1`);
  assert.equal(provider.sourceName, 'Основной склад');
});

test('товара нет в снимке — проверка не выносит решения', () => {
  const provider = localStockProvider(snapshot(), 1000);
  assert.equal(provider(null, `${API}/entity/product/other`), null);
});

test('устаревший снимок — проверки нет, выгрузка идёт как есть', () => {
  assert.equal(localStockProvider(snapshot(), 1000 + TUNING.STOCK_TRUST_MS + 1), null);
});

test('снимок без даты сохранения не используется', () => {
  assert.equal(localStockProvider(snapshot({ savedAt: 0 }), 1000), null);
});

test('на выгрузке окно доверия шире, чем при сканировании', () => {
  assert.ok(TUNING.SYNC_STOCK_TRUST_MS > TUNING.STOCK_TRUST_MS);
  const old = 1000 + TUNING.STOCK_TRUST_MS + 60 * 1000;
  assert.equal(localStockProvider(snapshot(), old), null, 'для скана снимок уже старый');
  assert.notEqual(
    localStockProvider(snapshot(), old, TUNING.SYNC_STOCK_TRUST_MS),
    null,
    'для выгрузки — ещё годен',
  );
});
