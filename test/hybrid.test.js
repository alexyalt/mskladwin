'use strict';

/**
 * Гибридный режим: локальный снимок как основа, сеть — в фоне.
 *
 * Проверяем ровно то, ради чего режим сделан:
 * - скан не ходит в сеть и не ждёт выгрузки;
 * - фон выгружает очередь порциями и обновляет базу снимка;
 * - расхождение с сервером (кто-то ещё двигал товар) поднимает предупреждение,
 *   а собственные движения расхождением не считаются;
 * - выключение возвращает онлайн и доотправляет остаток очереди.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { Session } = require('../src/server/session');
const { SettingsStore } = require('../src/server/settings');
const offline = require('../src/server/offline');
const hybrid = require('../src/server/hybrid');
const { DocumentType, DOC } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const STORE = `${API}/entity/store/00000000-0000-4000-8000-000000000001`;
const TARGET = `${API}/entity/store/00000000-0000-4000-8000-000000000002`;
const productHref = (n) => `${API}/entity/product/00000000-0000-4000-8000-00000000000${n}`;

const move = {
  type: DocumentType.MOVE,
  id: 'm1',
  name: 'П1',
  store: { href: STORE, name: 'Основной склад' },
  target: { href: TARGET, name: 'Первый' },
};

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
    stockMoment: '2024-01-15 12:30:00',
    sourceName: 'Основной склад',
    targetName: 'Первый',
    items,
    pending: [],
  });
}

/**
 * Заглушка репозитория: запоминает вызовы, чтобы видеть, ходил ли скан в сеть.
 * `stock` — то, что «лежит на сервере»: карта href → {source, target}.
 */
function makeRepository(options = {}) {
  const calls = { pushPending: [], hybridStock: [], loadSnapshot: 0, addItem: 0 };
  // «Сервер»: по умолчанию остаток совпадает со снимком — расхождение появляется только там,
  // где его явно создали в тесте.
  const stock = new Map(
    snapshot(options.count || 5).items.map((item) => [
      item.href,
      { source: item.sourceQty, target: item.targetQty },
    ]),
  );
  for (const [href, value] of options.stock || []) stock.set(href, value);
  const repository = {
    calls,
    stock,
    async loadSnapshot() {
      calls.loadSnapshot += 1;
      return snapshot(options.count || 5);
    },
    async pushPending(docs, pending, hooks = {}) {
      calls.pushPending.push(pending.length);
      const onSent = hooks.onSent || (() => {});
      const failed = [];
      let sent = 0;
      for (const line of pending) {
        if (options.refuse && options.refuse(line)) {
          // Настоящий `pushPending` на отказе выходит из цикла по типу документа, а не идёт дальше:
          // непроверенные строки остаются в очереди нетронутыми. Заглушка повторяет именно это.
          failed.push({ line, reason: 'Недостаточно товаров' });
          break;
        }
        sent += 1;
        // МойСклад применяет документ сразу: на складе-источнике убыло, на целевом прибыло.
        // Без этого фоновая сверка видела бы расхождение на каждой нашей же позиции.
        const now = stock.get(line.productHref) || { source: 0, target: 0 };
        stock.set(line.productHref, {
          source: now.source - line.quantity,
          target: now.target + line.quantity,
        });
        onSent(line);
      }
      return { sent, skipped: [], failed, unconfirmed: [] };
    },
    async hybridStock(metaType, productHrefValue, stores) {
      calls.hybridStock.push(productHrefValue);
      const value = stock.get(productHrefValue) || { source: 0, target: 0 };
      return new Map([
        [stores[0], value.source],
        [stores[1], value.target],
      ]);
    },
    async addItem() {
      calls.addItem += 1;
      throw new Error('в гибриде одиночная загрузка не должна вызываться');
    },
  };
  return repository;
}

async function makeSession(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-hybrid-'));
  const settings = new SettingsStore(path.join(dir, 'settings.json'), null);
  const session = new Session({
    settings,
    offlinePath: path.join(dir, 'offline.json'),
    journalPath: path.join(dir, 'journal.json'),
    hybridIntervalMs: 60 * 60 * 1000, // сам цикл дёргаем руками
  });
  const repository = makeRepository(options);
  session.open(repository, move, { offlineMode: false });
  await session.setMode('hybrid');
  for (let i = 1; i <= (options.scans || 0); i += 1) {
    const result = await session.submit(`0000${i}`, '2', DocumentType.MOVE);
    assert.equal(result.error, false, `скан ${i}: ${result.message}`);
  }
  return { session, repository, settings };
}

// ---------------------------------------------------------------- чистая часть

test('watchHrefs: очередь и все недавние сканы, без повторов', () => {
  const snap = snapshot(0);
  snap.pending = [{ type: DocumentType.MOVE, productHref: productHref(1), quantity: 1 }];
  const entries = [
    { seq: 3, productHref: productHref(1), offline: true, docType: DocumentType.MOVE },
    { seq: 2, productHref: productHref(2), offline: true, docType: DocumentType.MOVE },
    // Уже подтверждённая строка: наше движение запечено в базу, поэтому серверный остаток
    // обязан с ней совпадать — и расхождение по ней тоже надо показать.
    { seq: 1, productHref: productHref(3), offline: false, docType: DocumentType.MOVE },
  ];
  assert.deepEqual(hybrid.watchHrefs(snap, entries), [productHref(1), productHref(2), productHref(3)]);
});

test('pickRefresh: курсор ходит по кругу и покрывает весь список', () => {
  const hrefs = [productHref(1), productHref(2), productHref(3)];
  const first = hybrid.pickRefresh(hrefs, 0, 2);
  assert.deepEqual(first.hrefs, [productHref(1), productHref(2)]);
  const second = hybrid.pickRefresh(hrefs, first.cursor, 2);
  assert.deepEqual(second.hrefs, [productHref(3), productHref(1)]);
  assert.deepEqual(hybrid.pickRefresh([], 5, 2), { hrefs: [], cursor: 0 });
});

test('diffStock: свои неотправленные строки расхождением не считаются', () => {
  const snap = snapshot(2);
  // Пользователь отсканировал 5 шт: в базе всё ещё 100, в очереди −5.
  snap.pending = [{ type: DocumentType.MOVE, productHref: productHref(1), quantity: 5 }];
  const fresh = new Map([
    [productHref(1), { source: 100, target: 0 }],
    [productHref(2), { source: 100, target: 0 }],
  ]);
  const { changes } = hybrid.diffStock(snap, fresh);
  assert.deepEqual(changes, [], 'остаток не менялся — расхождений нет');
  assert.equal(offline.sourceQty(snap, productHref(1)), 95, 'живой остаток учитывает очередь');
});

test('diffStock: чужая правка попадает в расхождения с направлением', () => {
  const snap = snapshot(2);
  const fresh = new Map([
    [productHref(1), { source: 97, target: 0 }],
    [productHref(2), { source: 100, target: 3 }],
  ]);
  const { changes, items } = hybrid.diffStock(snap, fresh);
  assert.equal(changes.length, 2);

  const source = changes.find((change) => change.side === 'source');
  assert.equal(source.after, 97);
  assert.equal(source.delta, -3);
  assert.equal(hybrid.isRisk(source), true, 'товара стало меньше — это риск');

  const target = changes.find((change) => change.side === 'target');
  assert.equal(target.side, 'target');
  assert.equal(target.delta, 3);
  assert.equal(hybrid.isRisk(target), false);

  // База подтянулась: следующий скан считает уже от новых цифр.
  const updated = hybrid.applyStock(snap, fresh).snapshot;
  assert.equal(offline.sourceQty(updated, productHref(1)), 97);
  assert.equal(offline.targetQty(updated, productHref(2)), 3);
  assert.equal(items.length, 2);
});

test('changeText: в предупреждении есть товар, склад и было/стало', () => {
  const text = hybrid.changeText(
    { name: 'Товар 1', code: '00001', side: 'source', before: 100, after: 97, delta: -3 },
    'Основной склад',
  );
  assert.match(text, /Товар 1/);
  assert.match(text, /00001/);
  assert.match(text, /Основной склад/);
  assert.match(text, /было 100/);
  assert.match(text, /стало 97/);
  assert.match(text, /−3/);
});

test('localStockProvider: свежий снимок отдаёт базу, старый — отказ (идём на сервер)', () => {
  const snap = snapshot(1);
  const fresh = hybrid.localStockProvider(snap, Date.now());
  assert.deepEqual(fresh(move, productHref(1)), { source: 100, target: 0 });
  assert.equal(fresh(move, productHref(9)), null, 'неизвестный товар — запрос на сервер');

  const stale = hybrid.localStockProvider(snap, Date.now() + hybrid.TUNING.STOCK_TRUST_MS + 1);
  assert.equal(stale, null);
});

// ---------------------------------------------------------------- сессия

test('гибрид: включается по снимку, остатки грузятся один раз', async () => {
  const { session, repository } = await makeSession({ scans: 0 });
  const state = session.state();
  assert.equal(state.mode, 'hybrid');
  assert.equal(state.hybrid, true);
  assert.equal(state.offline, true, 'для остального кода гибрид — это локальный режим');
  assert.equal(state.hasSnapshot, true);
  assert.equal(repository.calls.loadSnapshot, 1);
});

test('гибрид: скан считается локально и в сеть не уходит', async () => {
  const { session, repository } = await makeSession({ scans: 2 });
  assert.equal(repository.calls.addItem, 0, 'одиночной загрузки быть не должно');
  assert.equal(repository.calls.pushPending.length, 0, 'выгрузка отложена');

  const state = session.state();
  assert.equal(state.pendingCount, 2);
  assert.equal(offline.sourceQty(session.snapshot, productHref(1)), 98);
});

test('гибрид: фон выгружает очередь порциями и запекает её в базу', async () => {
  const { session, repository } = await makeSession({ scans: 5 });
  await session.hybridTick();

  assert.equal(repository.calls.pushPending.length, 1);
  assert.equal(repository.calls.pushPending[0], hybrid.TUNING.CHUNK, 'за цикл уходит только порция');
  assert.equal(session.state().pendingCount, 5 - hybrid.TUNING.CHUNK);
  assert.equal(session.state().alerts.length, 0, 'своя же выгрузка расхождением не считается');

  await session.hybridTick();
  assert.equal(session.state().pendingCount, Math.max(0, 5 - hybrid.TUNING.CHUNK * 2));

  // Живой остаток не скачет от того, что строки уехали: отправленное осело в базе.
  assert.equal(offline.sourceQty(session.snapshot, productHref(1)), 98);
});

test('гибрид: расхождение с сервером даёт предупреждение со звуком', async () => {
  const { session, repository } = await makeSession({ scans: 1 });
  // Первый цикл выгружает очередь и сверяется: пока никто ничего не двигал — тишина.
  await session.hybridTick();
  assert.equal(session.state().alerts.length, 0, 'своя выгрузка расхождением не считается');

  // Пока мы работали, со склада унесли 10 шт мимо нас.
  repository.stock.set(productHref(1), { source: 88, target: 2 });

  await session.hybridTick();
  const state = session.state();
  assert.equal(state.alerts.length, 1);
  const alert = state.alerts[0];
  assert.equal(alert.kind, 'drift');
  assert.equal(alert.level, 'warn', 'остаток уменьшился — предупреждение');
  assert.equal(alert.sound, true);
  assert.match(alert.title, /Расхождение остатков: 1/);
  assert.match(alert.lines[0], /было 98, стало 88/);
  assert.match(alert.lines[0], /−10/);

  // База подтянулась к серверу: следующий цикл уже без расхождений.
  assert.equal(offline.sourceQty(session.snapshot, productHref(1)), 88);
  await session.hybridTick();
  assert.equal(session.state().alerts.length, 1, 'повторного предупреждения нет');
});

test('гибрид: ровный остаток не поднимает шума', async () => {
  const { session, repository } = await makeSession({ scans: 2 });
  for (let i = 1; i <= 5; i += 1) repository.stock.set(productHref(i), { source: 100, target: 0 });
  await session.hybridTick();
  assert.equal(session.state().alerts.length, 0);
});

test('гибрид: отказ сервера виден на экране и не теряет строку', async () => {
  const { session } = await makeSession({ scans: 2, refuse: (line) => line.productHref === productHref(1) });
  await session.hybridTick();
  const alerts = session.state().alerts;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'push');
  assert.equal(alerts[0].level, 'error');
  assert.equal(session.state().pendingCount, 2, 'отказанная строка осталась в очереди');
});

test('гибрид: выключение возвращает онлайн и доотправляет остаток', async () => {
  const { session, repository } = await makeSession({ scans: 3 });
  await session.setMode('online');

  const state = session.state();
  assert.equal(state.mode, 'online');
  assert.equal(state.hybrid, false);
  assert.equal(state.offline, false);
  assert.equal(state.pendingCount, 0);
  assert.equal(repository.calls.pushPending.length, 1);
  assert.equal(repository.calls.pushPending[0], 3, 'выключение доотправляет всю очередь');
});

test('гибрид: переживает перезапуск и продолжает выгрузку', async () => {
  const { session, repository, settings } = await makeSession({ scans: 2 });
  await session.setMode('offline');
  assert.equal(settings.load().hybridMode, false);

  // Ставим флаг обратно, как будто программу закрыли в гибриде.
  settings.setHybridMode(true);
  const again = new Session({
    settings,
    offlinePath: session.offlineStore.file.filePath,
    journalPath: session.journal.file.filePath,
    hybridIntervalMs: 60 * 60 * 1000,
  });
  again.open(repository, move, settings.load());
  const state = again.state();
  assert.equal(state.mode, 'hybrid');
  assert.equal(state.hasSnapshot, true, 'остатки заново не качались');
  assert.equal(state.pendingCount, 2, 'очередь на месте');
  await again.stop();
});

test('гибрид: предупреждения копятся с лимитом и сбрасываются', async () => {
  const { session, repository } = await makeSession({ scans: 1 });
  for (let i = 0; i < 60; i += 1) {
    repository.stock.set(productHref(1), { source: 200 + i, target: 0 });
    await session.hybridTick();
  }
  assert.ok(session.state().alerts.length <= hybrid.TUNING.MAX_ALERTS);
  assert.ok(session.state().alertSeq > 0, 'счётчик предупреждений растёт для звука в интерфейсе');

  session.clearAlerts();
  assert.deepEqual(session.state().alerts, []);
});

test('режим offline: тот же снимок, но без фона', async () => {
  const { session, repository } = await makeSession({ scans: 1 });
  await session.setMode('offline');
  assert.equal(session.state().mode, 'offline');
  assert.equal(session.state().offline, true);
  assert.equal(session.state().pendingCount, 1, 'без выключения очередь не уходит');
  assert.equal(repository.calls.pushPending.length, 0);
  await session.stop();
});

test('описание режимов не разошлось с документами', () => {
  assert.equal(DOC[DocumentType.MOVE].title, 'Перемещение');
  assert.equal(hybrid.docTitle(DocumentType.MOVE), 'Перемещение');
});
