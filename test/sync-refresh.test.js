'use strict';

/**
 * Синхронизация перед работой в вебе должна обновлять книгу — всегда.
 *
 * Так работают на практике: перед тем как открыть веб, жмут синхронизацию, чтобы подтянуть остатки.
 * Значит нажатие синхронизации обязано оставить свежую книгу, даже если часть строк очереди не ушла
 * (товара нет в документе, отказ по одной строке). Иначе человек считает, что остатки свежие, и
 * работает по вчерашним — а расхождение всплывёт уже в вебе.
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
const PRODUCT = `${API}/entity/product/00000000-0000-4000-8000-000000000001`;

const move = {
  type: DocumentType.MOVE,
  id: 'm1',
  name: 'П1',
  store: { href: `${API}/entity/store/s1`, name: 'Основной склад' },
  target: { href: `${API}/entity/store/s2`, name: 'Первый' },
};

/** Снимок с одной неотправленной строкой и остатком `qty`. */
function snapshotWithPending(qty) {
  return offline.normalizeSnapshot({
    moveId: 'm1',
    moveName: 'П1',
    savedAt: Date.now() - 60 * 60 * 1000,
    sourceName: 'Основной склад',
    targetName: 'Первый',
    stockMoment: '2026-12-15 08:00:00',
    items: [
      {
        href: PRODUCT,
        name: 'Товар 1',
        code: '00001',
        article: 'A1',
        barcode: '2000000000001',
        uom: 'шт',
        sourceQty: qty,
        targetQty: 0,
      },
    ],
    pending: [
      {
        type: DocumentType.MOVE,
        productHref: PRODUCT,
        code: '00001',
        name: 'Товар 1',
        quantity: 1,
        at: Date.now(),
      },
    ],
  });
}

function setup({ leftover }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-sync-fresh-'));
  const settings = new SettingsStore(path.join(dir, 'settings.json'), null);
  const calls = { snapshots: 0 };
  const session = new Session({
    settings,
    offlinePath: path.join(dir, 'offline.json'),
    journalPath: path.join(dir, 'journal.json'),
    hybridIntervalMs: 60 * 60 * 1000,
  });
  const repository = {
    async loadSnapshot() {
      calls.snapshots += 1;
      // Свежие остатки: на сервере уже 7, а в старом снимке было 100.
      return offline.normalizeSnapshot({
        moveId: 'm1',
        moveName: 'П1',
        savedAt: Date.now(),
        stockMoment: '2026-12-15 12:00:00',
        sourceName: 'Основной склад',
        targetName: 'Первый',
        items: [
          {
            href: PRODUCT,
            name: 'Товар 1',
            code: '00001',
            article: 'A1',
            barcode: '2000000000001',
            uom: 'шт',
            sourceQty: 7,
            targetQty: 0,
          },
        ],
        pending: [],
      });
    },
    async pushPending(_docs, pending, hooks = {}) {
      if (leftover) {
        // Строка не ушла: остаётся в очереди, как при отказе по позиции.
        return {
          sent: 0,
          skipped: [],
          failed: [{ line: pending[0], code: '00001', reason: 'товара нет в документе' }],
          unconfirmed: [],
          stopped: '',
        };
      }
      // Строка ушла: сессия сама снимает её с очереди через `onSent`.
      for (const line of pending) (hooks.onSent || (() => {}))(line);
      return { sent: pending.length, skipped: [], failed: [], unconfirmed: [], stopped: '' };
    },
  };
  session.open(repository, move, { offlineMode: true });
  session.started = true;
  session.snapshot = snapshotWithPending(100);
  session.offlineStore.save(session.snapshot);
  return { session, calls };
}

test('синхронизация обновляет книгу, когда очередь ушла целиком', async () => {
  const { session, calls } = setup({ leftover: false });
  await session.sync();
  assert.equal(calls.snapshots, 1);
  const live = offline.effective(session.snapshot);
  assert.equal(live.items[0].sourceQty, 7, 'в книге свежий остаток с сервера');
});

test('синхронизация обновляет книгу и тогда, когда часть строк осталась в очереди', async () => {
  const { session, calls } = setup({ leftover: true });
  const result = await session.sync();

  assert.equal(calls.snapshots, 1, 'остатки перечитаны, хотя строка не ушла');
  assert.equal(result.error, true, 'о неотправленной строке по-прежнему сообщаем');
  assert.match(result.message, /00001/, 'видно, какая строка не ушла');

  // В снимке — серверный остаток 7; неотправленная строка ещё висит в очереди и вычитается из него.
  assert.equal(session.snapshot.items[0].sourceQty, 7, 'база снимка — свежая');
  assert.equal(session.snapshot.pending.length, 1, 'строка осталась в очереди');
  const live = offline.effective(session.snapshot);
  assert.equal(live.items[0].sourceQty, 6, 'остаток с учётом неотправленной строки');
});

test('в сообщении видно, что остатки всё-таки загружены', async () => {
  const { session } = setup({ leftover: true });
  const result = await session.sync();
  assert.match(result.message, /Остатки (загружены|обновлены)/, 'человек должен понять, что книга свежая');
});

test('неудачное чтение остатков не теряет сведения об очереди', async () => {
  const { session } = setup({ leftover: true });
  session.repository.loadSnapshot = async () => {
    throw new Error('нет сети');
  };
  const result = await session.sync();
  assert.equal(result.error, true);
  assert.match(result.message, /нет сети/, 'причина видна');
  assert.match(`${result.message}\n${result.detail}`, /00001|Не отправлено|остал/i, 'и что делать со строкой — тоже');
});

test('журнал не отмечается отправленным, пока строка висит в очереди', async () => {
  const { session } = setup({ leftover: true });
  session.recordScan({
    productCode: '00001',
    productName: 'Товар 1',
    productHref: PRODUCT,
    quantity: 1,
    docType: DocumentType.MOVE,
    uom: 'шт',
  });
  assert.equal(session.entries[0].offline, true);

  await session.sync();

  // Строка не ушла — журнал обязан продолжать показывать её как неотправленную, иначе интерфейс
  // перестанет подсвечивать то, что реально висит в очереди.
  assert.equal(session.entries[0].offline, true);
});

test('когда очередь ушла целиком, журнал отмечается отправленным', async () => {
  const { session } = setup({ leftover: false });
  session.recordScan({
    productCode: '00001',
    productName: 'Товар 1',
    productHref: PRODUCT,
    quantity: 1,
    docType: DocumentType.MOVE,
    uom: 'шт',
  });
  await session.sync();
  assert.equal(session.entries[0].offline, false);
});
