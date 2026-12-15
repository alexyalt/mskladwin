'use strict';

/**
 * Синхронизация офлайн-очереди: контракт, на который опирается интерфейс.
 *
 * Браузер во время синхронизации опрашивает `/api/state` и показывает, сколько
 * позиций ещё не ушло. Значит состояние должно быть честным прямо в процессе:
 * счётчик уменьшается по мере выгрузки, `syncing` выставлен, а неудачные строки
 * остаются в очереди. Если это сломается, интерфейс снова начнёт показывать
 * застывшую цифру до конца операции.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { Session } = require('../src/server/session');
const { SettingsStore } = require('../src/server/settings');
const offline = require('../src/server/offline');
const { DocumentType } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const productHref = (n) => `${API}/entity/product/00000000-0000-4000-8000-00000000000${n}`;

/** Снимок остатков с `count` товарами — как после включения офлайна. */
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

/**
 * Заглушка репозитория: `pushPending` отправляет строки по очереди и умеет
 * зависнуть после первой — так видно состояние ровно посреди операции.
 */
function makeRepository(options = {}) {
  const failCodes = new Set(options.failCodes || []);
  const paused = { used: false };
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  let reachedGate;
  const atGate = new Promise((resolve) => {
    reachedGate = resolve;
  });

  const repository = {
    async loadSnapshot() {
      return snapshot(options.count || 5);
    },
    async pushPending(docs, pending, hooks = {}) {
      const onSent = hooks.onSent || (() => {});
      let sent = 0;
      const failed = [];
      for (const line of pending) {
        if (failCodes.has(line.code)) {
          failed.push({ line, reason: 'Недостаточно товара' });
          continue;
        }
        sent += 1;
        onSent(line);
        if (options.pauseAfterFirst && !paused.used) {
          paused.used = true;
          reachedGate();
          await gate;
        }
      }
      return { sent, skipped: [], failed };
    },
    async addItem() {
      throw new Error('addItem в офлайне не вызывается');
    },
    async removeQuantity() {
      throw new Error('removeQuantity в офлайне не вызывается');
    },
  };

  return { repository, releaseGate, atGate };
}

/** Готовая сессия в офлайне с заполненной очередью. */
async function makeSession(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-sync-'));
  const settings = new SettingsStore(path.join(dir, 'settings.json'), null);
  const session = new Session({
    settings,
    offlinePath: path.join(dir, 'offline.json'),
    journalPath: path.join(dir, 'journal.json'),
  });
  const { repository, releaseGate, atGate } = makeRepository(options);
  session.open(repository, move, {});
  session.started = true;
  // Снимок приходит синхронизацией с пустой очередью: отдельного включения офлайна нет.
  await session.sync();

  const count = options.count || 5;
  for (let i = 1; i <= count; i += 1) {
    const result = await session.submit(`0000${i}`, '2', DocumentType.MOVE);
    assert.equal(result.error, false, `скан ${i} должен пройти: ${result.message}`);
  }
  return { session, releaseGate, atGate };
}

test('операция синхронизации длится дольше одного скана, state() доступен посреди неё', async () => {
  const { session, releaseGate, atGate } = await makeSession({ count: 5, pauseAfterFirst: true });
  assert.equal(session.state().pendingCount, 5);

  const running = session.sync();
  await atGate;

  // Первая строка уже выгружена, остальные ещё в очереди.
  const mid = session.state();
  assert.equal(mid.syncing, true, 'во время синхронизации syncing должен быть включён');
  assert.equal(mid.pendingCount, 4, 'счётчик обязан уменьшаться по ходу, а не в конце');

  releaseGate();
  const result = await running;

  assert.equal(result.error, false);
  const after = session.state();
  assert.equal(after.pendingCount, 0, 'после успешной синхронизации очередь пуста');
  assert.equal(after.syncing, false);
});

test('неудачная строка остаётся в очереди и помечена в журнале', async () => {
  const { session } = await makeSession({ count: 5, failCodes: ['00003'] });

  const result = await session.sync();
  assert.equal(result.error, true, 'частичный отказ — это ошибка с текстом для пользователя');
  assert.match(result.message, /Не принято сервером/);

  const after = session.state();
  assert.equal(after.pendingCount, 1, 'невыгруженная позиция не должна исчезнуть из счётчика');
  const failed = after.journal.filter((entry) => entry.failed);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].code, '00003');
});

test('при неудаче снимок не теряет остальные строки: повторная синхронизация доносит их', async () => {
  const { session } = await makeSession({ count: 3, failCodes: ['00002'] });
  await session.sync();
  assert.equal(session.state().pendingCount, 1);

  // Сервер «починили»: теперь проходит всё.
  const repaired = makeRepository({ count: 3 });
  session.repository = repaired.repository;
  const result = await session.sync();

  assert.equal(result.error, false);
  assert.equal(session.state().pendingCount, 0);
});
