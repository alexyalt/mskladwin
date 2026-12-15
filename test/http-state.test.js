'use strict';

/**
 * HTTP-контракт для опроса состояния.
 *
 * Экран во время синхронизации опрашивает `/api/state`, чтобы счётчик
 * неотправленных позиций уменьшался на глазах. Значит сервер обязан отвечать
 * на этот запрос, пока POST /api/sync ещё выполняется: если запросы встают в
 * очередь друг за другом, опрос бесполезен и цифра снова замирает.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { bootstrap } = require('../src/server/bootstrap');
const offline = require('../src/server/offline');
const { DocumentType } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const productHref = (n) => `${API}/entity/product/00000000-0000-4000-8000-00000000000${n}`;

function snapshot(count) {
  const items = [];
  for (let i = 1; i <= count; i += 1) {
    items.push({
      href: productHref(i),
      name: `Товар ${i}`,
      code: `0000${i}`,
      article: `A${i}`,
      barcode: `200000000000${i}`,
      uom: 'шт',
      sourceQty: 100,
      targetQty: 0,
    });
  }
  return offline.normalizeSnapshot({
    moveId: 'm1',
    moveName: 'П1',
    savedAt: Date.now(),
    sourceName: 'Основной склад',
    targetName: 'Первый',
    items,
    pending: [],
  });
}

const move = {
  type: DocumentType.MOVE,
  id: 'm1',
  name: 'П1',
  store: { href: `${API}/entity/store/s1`, name: 'Основной склад' },
  target: { href: `${API}/entity/store/s2`, name: 'Первый' },
};

test('GET /api/state отвечает, пока POST /api/sync ещё выполняется', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-http-'));
  const { app, session, settings } = bootstrap({
    version: 'test',
    dataDir: dir,
    isPackaged: false,
    hookConsole: false,
  });
  t.after(() => app.close());

  // Заглушка репозитория: вторая строка выгружается и синхронизация ждёт.
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  let reachedGate;
  const atGate = new Promise((resolve) => {
    reachedGate = resolve;
  });
  let paused = false;

  session.open(
    {
      async loadSnapshot() {
        return snapshot(5);
      },
      async pushPending(docs, pending, hooks = {}) {
        const onSent = hooks.onSent || (() => {});
        let sent = 0;
        for (const line of pending) {
          sent += 1;
          onSent(line);
          if (!paused) {
            paused = true;
            reachedGate();
            await gate;
          }
        }
        return { sent, skipped: [], failed: [] };
      },
    },
    move,
    {},
  );
  session.started = true;

  const { entry } = await app.listen(0);
  const key = new URL(entry).searchParams.get('key');
  const base = entry.split('?')[0];
  const call = (method, route, body) =>
    fetch(base + route.replace(/^\//, ''), {
      method,
      headers: { 'X-Msklad-Key': key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then((response) => response.json());

  // Книга остатков приходит синхронизацией с пустой очередью: отдельной команды «включить офлайн» нет.
  await call('POST', '/api/sync', {});
  for (let i = 1; i <= 5; i += 1) {
    await call('POST', '/api/scan', { code: `0000${i}`, quantity: '2', docType: DocumentType.MOVE });
  }
  assert.equal((await call('GET', '/api/state')).pendingCount, 5);

  const syncRequest = call('POST', '/api/sync', {});
  await atGate;

  const during = await call('GET', '/api/state');
  assert.equal(during.syncing, true, 'синхронизация должна быть видна снаружи');
  assert.equal(during.pendingCount, 4, 'опрос во время синхронизации обязан отдавать свежий счётчик');

  releaseGate();
  await syncRequest;

  const after = await call('GET', '/api/state');
  assert.equal(after.pendingCount, 0);
  assert.equal(after.syncing, false);
  assert.equal(after.offline, true, 'работа по снимку не должна выключаться сама');
  assert.equal(after.live.length > 0, true, 'живой лог синхронизации должен остаться на экране');
});
