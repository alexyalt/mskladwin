'use strict';

/**
 * HTTP-контракт окна «Остатки склада» (офлайн-подбор товара по названию).
 *
 * Интерфейс зовёт `POST /api/offline/stock {side}` и ждёт `{ title, rows }`, где строка —
 * `{ code, name, quantity, quantityText, uom }`. В 1.2.2 маршрута на сервере не было,
 * как и разметки окна: подбор по названию не работал вовсе.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { bootstrap } = require('../src/server/bootstrap');
const offline = require('../src/server/offline');
const { DocumentType } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const productHref = (n) => `${API}/entity/product/00000000-0000-4000-8000-00000000000${n}`;

const move = {
  type: DocumentType.MOVE,
  id: 'm1',
  name: 'П1',
  store: { href: `${API}/entity/store/s1`, name: 'Основной склад' },
  target: { href: `${API}/entity/store/s2`, name: 'Первый' },
};

function snapshot() {
  return offline.normalizeSnapshot({
    moveId: 'm1',
    moveName: 'П1',
    savedAt: Date.now(),
    sourceName: 'Основной склад',
    targetName: 'Первый',
    items: [
      { href: productHref(1), name: 'Яблоко красное', code: '00001', article: 'A1', uom: 'шт', sourceQty: 10, targetQty: 0 },
      { href: productHref(2), name: 'арбуз', code: '00002', article: 'A2', uom: 'кг', sourceQty: 3, targetQty: 5 },
      { href: productHref(3), name: 'Банан', code: '00003', article: 'A3', uom: 'шт', sourceQty: 0, targetQty: 2 },
    ],
    pending: [],
  });
}

function harness(t, { withSnapshot = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-stock-'));
  const boot = bootstrap({ version: 'test', dataDir: dir, isPackaged: false, hookConsole: false });
  t.after(() => boot.app.close());
  if (withSnapshot) {
    boot.session.open(
      {
        async loadSnapshot() {
          return snapshot();
        },
        async pushPending() {
          return { sent: 0, skipped: [], failed: [] };
        },
      },
      move,
      {},
    );
    boot.session.started = true;
  }
  return boot;
}

async function client(t, options) {
  const boot = harness(t, options);
  const { entry } = await boot.app.listen(0);
  const key = new URL(entry).searchParams.get('key');
  const base = entry.split('?')[0];
  const call = (method, route, body) =>
    fetch(base + route.replace(/^\//, ''), {
      method,
      headers: { 'X-Msklad-Key': key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { boot, call };
}

test('POST /api/offline/stock отдаёт остатки исходного склада с учётом очереди', async (t) => {
  const { boot, call } = await client(t);
  // Книга остатков приходит синхронизацией: отдельной команды включения офлайна больше нет.
  const loaded = await call('POST', '/api/sync', {});
  assert.equal(loaded.status, 200);

  // Одна позиция уже ушла в очередь: остаток должен уменьшиться, ноль — скрыться.
  await call('POST', '/api/scan', { code: '00001', quantity: '4', docType: DocumentType.MOVE });

  const response = await call('POST', '/api/offline/stock', { side: 'source' });
  assert.equal(response.status, 200);
  const data = await response.json();

  assert.equal(data.side, 'source');
  assert.equal(data.title, 'Основной склад');
  assert.deepEqual(
    data.rows.map((row) => row.code),
    ['00002', '00001'],
    'строки сортируются по наименованию, нулевые остатки не показываются',
  );
  assert.equal(data.rows[1].quantity, 6, 'очередь офлайн-операций уменьшает остаток');
  assert.equal(data.rows[1].name, 'Яблоко красное');
  assert.equal(data.rows[1].uom, 'шт');
  assert.equal(data.rows[1].quantityText, '6');
});

test('POST /api/offline/stock отдаёт остатки целевого склада', async (t) => {
  const { call } = await client(t);
  await call('POST', '/api/sync', {});

  const response = await call('POST', '/api/offline/stock', { side: 'target' });
  const data = await response.json();
  assert.equal(data.side, 'target');
  assert.equal(data.title, 'Первый');
  assert.deepEqual(data.rows.map((row) => row.code), ['00002', '00003'], 'арбуз раньше Банана по алфавиту');
});

test('без локальной копии остатков маршрут отвечает 400 с понятным текстом', async (t) => {
  const { call } = await client(t, { withSnapshot: false });
  const response = await call('POST', '/api/offline/stock', { side: 'source' });
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.match(data.error, /[Оо]статки|[Сс]инхронизац/);
});
