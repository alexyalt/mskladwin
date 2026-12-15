'use strict';

/**
 * Снимок остатков при запуске.
 *
 * Переключателя «Офлайн» в 2.2.0 нет, и раньше единственным местом, где книга читалась, оставалась
 * синхронизация: человек открывал рабочее место, сканировал — и получал «товара нет в локальной копии»,
 * хотя сеть была. Теперь `start` читает остатки сам, а сеть при запуске не обязательна.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Session } = require('../src/server/session');
const { SettingsStore } = require('../src/server/settings');
const { ApiError } = require('../src/server/moysklad');

const API = 'https://api.moysklad.ru/api/remap/1.2/entity/';
const SOURCE = `${API}store/s1`;
const TARGET = `${API}store/t1`;
const PRODUCT = `${API}product/p1`;

/** Клиент МойСклада: один документ перемещения и один товар на складе-источнике. */
function fakeClient({ stockFails = false } = {}) {
  const calls = { stock: [] };
  const doc = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'П1',
    moment: '2026-12-15 01:00:00.000',
    sourceStore: { meta: { href: SOURCE }, name: 'Основной склад' },
    targetStore: { meta: { href: TARGET }, name: 'Первый' },
    positions: { rows: [] },
  };
  return {
    calls,
    async documents() {
      return { rows: [{ id: doc.id }] };
    },
    async document(type, id, fields) {
      if (fields === 'positions' || fields === 'positions.assortment') return doc;
      return { ...doc, id };
    },
    async store() {
      return { name: 'Склад' };
    },
    async stock(query) {
      calls.stock.push(query.filter);
      if (stockFails) throw new ApiError('Нет связи с сервером МойСклад', { status: 0 });
      if (!query.filter.startsWith(`store=${SOURCE}`)) return { rows: [] };
      return {
        rows: [{ meta: { href: PRODUCT }, name: 'Гвоздь 3×70', code: '00001', article: 'A1', stock: 12 }],
      };
    },
    async assortment() {
      return { rows: [] };
    },
    async uoms() {
      return { rows: [] };
    },
  };
}

function harness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-start-'));
  const settings = new SettingsStore(path.join(dir, 'settings.json'), null);
  const session = new Session({
    settings,
    offlinePath: path.join(dir, 'offline.json'),
    journalPath: path.join(dir, 'journal.json'),
    clientFactory: () => fakeClient(options),
  });
  return { dir, session, settings };
}

test('старт сам снимает снимок остатков — до первой синхронизации', async () => {
  const { dir, session } = harness();
  await session.start({ login: 'u@example.com', password: 'p', moveInput: 'П1' });

  const state = session.state();
  assert.equal(state.started, true);
  assert.equal(state.hasSnapshot, true, 'после старта книга должна быть уже прочитана');

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'offline.json'), 'utf8'));
  const snapshot = saved.snapshot;
  assert.equal(snapshot.moveId, '11111111-1111-4111-8111-111111111111');
  assert.ok(snapshot.savedAt > 0, 'без времени снимок считается пустым');
  assert.equal(snapshot.items.length, 1);
  assert.equal(snapshot.items[0].name, 'Гвоздь 3×70');
  assert.equal(snapshot.items[0].sourceQty, 12);

  // Остатки берутся на дату перемещения, а не «на сейчас».
  assert.equal(snapshot.stockMoment, '2026-12-15 01:00:00');
  assert.match(snapshot.items[0].href, /product\/p1$/);
});

test('остатки не прочитались — рабочее место всё равно открывается', async () => {
  const { session } = harness({ stockFails: true });
  const outcome = await session.start({ login: 'u@example.com', password: 'p', moveInput: 'П1' });

  assert.equal(session.state().started, true, 'сеть не должна мешать открыть рабочее место');
  assert.equal(session.state().hasSnapshot, false);
  assert.equal(outcome.warnings.length, 1);
  assert.match(outcome.warnings[0], /Остатки не обновлены/);

  // Отказ объяснён на экране, а не проглочен.
  const state = session.state();
  assert.equal(state.result.error, true);
  assert.equal(state.result.message, 'Остатки не загружены');
});
