'use strict';

/**
 * Гибридный режим: когда расхождение считается настоящим.
 *
 * Главная проверка — отчёт МойСклада, запрошенный *на дату документа*, не видит наших же
 * выгрузок (они всегда позже этой даты). Раньше сверка шла именно таким запросом, и каждая
 * отсканированная позиция выглядела расхождением: «было 98, стало 100» на каждой операции.
 *
 * Теперь сверка спрашивает остаток на текущий момент, а собственные движения, которых отчёт
 * ещё не увидел, отсекаются допусками (`hybrid.slackOf`): предупреждение поднимается только
 * по чужой правке. Заглушка ниже повторяет это поведение сервера: `moment` отдаёт замороженную
 * картину, без `moment` — текущую.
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
const { DocumentType } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const STORE = `${API}/entity/store/00000000-0000-4000-8000-000000000001`;
const TARGET = `${API}/entity/store/00000000-0000-4000-8000-000000000002`;
const productHref = (n) => `${API}/entity/product/00000000-0000-4000-8000-00000000000${n}`;
const MOMENT = '2024-01-15 12:30:00';

const move = {
  type: DocumentType.MOVE,
  id: 'm1',
  name: 'П1',
  store: { href: STORE, name: 'Основной склад' },
  target: { href: TARGET, name: 'Первый' },
};

function snapshot(count, momentKind = '') {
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
    stockMoment: MOMENT,
    stockMomentKind: momentKind,
    sourceName: 'Основной склад',
    targetName: 'Первый',
    items,
    pending: [],
  });
}

/** Заглушка репозитория, которая ведёт себя как МойСклад: `moment` — снимок прошлого. */
function makeRepository(count, momentKind = '') {
  const calls = { moments: [], pushed: [] };
  const current = new Map();
  const atMoment = new Map();
  for (const item of snapshot(count, momentKind).items) {
    current.set(item.href, { source: item.sourceQty, target: item.targetQty });
    atMoment.set(item.href, { source: item.sourceQty, target: item.targetQty });
  }
  const repository = {
    calls,
    current,
    atMoment,
    /** Чужая правка: сейчас на складе другое количество, «на дату документа» — прежнее. */
    thirdParty(href, source, target) {
      current.set(href, { source, target });
    },
    async loadSnapshot() {
      return snapshot(count, momentKind);
    },
    async pushPending(docs, pending, hooks = {}) {
      const onSent = hooks.onSent || (() => {});
      const failed = [];
      let sent = 0;
      for (const line of pending) {
        const now = current.get(line.productHref) || { source: 0, target: 0 };
        if (line.type !== DocumentType.SUPPLY && now.source < line.quantity) {
          failed.push({ line, reason: 'Недостаточно товаров' });
          break;
        }
        calls.pushed.push(line.productHref);
        current.set(line.productHref, {
          source: now.source + offline.sourceEffect(line),
          target: now.target + offline.targetEffect(line),
        });
        sent += 1;
        onSent(line);
      }
      return { sent, skipped: [], failed, unconfirmed: [] };
    },
    async hybridStock(metaType, href, stores, moment) {
      calls.moments.push(moment || '');
      const value = (moment ? atMoment : current).get(href) || { source: 0, target: 0 };
      return new Map([
        [stores[0], value.source],
        [stores[1], value.target],
      ]);
    },
    async addItem() {
      throw new Error('в гибриде одиночная загрузка не должна вызываться');
    },
  };
  return repository;
}

async function makeSession(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-drift-'));
  const settings = new SettingsStore(path.join(dir, 'settings.json'), null);
  const session = new Session({
    settings,
    offlinePath: path.join(dir, 'offline.json'),
    journalPath: path.join(dir, 'journal.json'),
    hybridIntervalMs: 60 * 60 * 1000,
  });
  const repository = makeRepository(options.count || 5, options.momentKind || '');
  session.open(repository, move, { offlineMode: false });
  await session.setMode('hybrid');
  for (let i = 1; i <= (options.scans || 0); i += 1) {
    const result = await session.submit(`0000${i}`, '2', DocumentType.MOVE);
    assert.equal(result.error, false, `скан ${i}: ${result.message}`);
  }
  return { session, repository };
}

// ---------------------------------------------------------------- цикл целиком

test('каждая своя выгрузка не поднимает расхождений, даже если отчёт на дату документа её не видит', async () => {
  const { session, repository } = await makeSession({ scans: 3 });
  for (let tick = 1; tick <= 3; tick += 1) {
    await session.hybridTick();
    assert.deepEqual(
      session.state().alerts,
      [],
      `цикл ${tick}: своя же выгрузка расхождением не считается`,
    );
  }
  assert.equal(session.state().pendingCount, 0, 'очередь уехала целиком');
  assert.deepEqual(
    repository.calls.moments.filter((moment) => moment !== ''),
    [],
    'сверка не привязывается к дате документа',
  );
});

test('чужая правка после прогрева — предупреждение со звуком', async () => {
  const { session, repository } = await makeSession({ scans: 1 });
  await session.hybridTick();
  assert.equal(session.state().alerts.length, 0, 'первый цикл — калибровка, без шума');

  repository.thirdParty(productHref(1), 88, 2);
  await session.hybridTick();

  const alerts = session.state().alerts;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'drift');
  assert.equal(alerts[0].level, 'warn');
  assert.equal(alerts[0].sound, true);
  assert.match(alerts[0].lines[0], /было 98, стало 88/);
  assert.match(alerts[0].lines[0], /−10/);
});

test('чужой приход показывается, но без звука', async () => {
  const { session, repository } = await makeSession({ scans: 1 });
  await session.hybridTick();

  // Сверяются позиции из работы (очередь + недавние сканы), а не весь склад.
  repository.thirdParty(productHref(1), 130, 2);
  await session.hybridTick();

  const alerts = session.state().alerts;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].level, 'info', 'остаток вырос — это не потеря');
  assert.equal(alerts[0].sound, false, 'по каждой чужой поставке не пищим');
  assert.match(alerts[0].title, /Остатки изменились: 1/);
  assert.match(alerts[0].lines[0], /было 98, стало 130/);
});

test('повторных предупреждений по одной правке нет: база подтянулась', async () => {
  const { session, repository } = await makeSession({ scans: 1 });
  await session.hybridTick();
  repository.thirdParty(productHref(1), 88, 2);
  await session.hybridTick();
  assert.equal(session.state().alerts.length, 1);
  assert.equal(offline.sourceQty(session.snapshot, productHref(1)), 88);

  await session.hybridTick();
  assert.equal(session.state().alerts.length, 1, 'второго предупреждения нет');
});

// ---------------------------------------------------------------- допуски (чистая часть)

function pendingSnapshot(line) {
  const snap = snapshot(2);
  return offline.withPending(snap, line);
}

test('slackOf: своя свежая выгрузка попадает в допуск, старая — нет', () => {
  const snap = snapshot(2);
  const now = 1_000_000;
  const fresh = hybrid.slackOf(
    snap,
    [{ href: productHref(1), source: -5, target: 5, at: now - 1000 }],
    now,
  );
  assert.equal(fresh.get(productHref(1)).source.posted, -5);
  assert.equal(fresh.get(productHref(1)).target.posted, 5);

  const stale = hybrid.slackOf(
    snap,
    [{ href: productHref(1), source: -5, target: 5, at: now - hybrid.TUNING.OWN_GRACE_MS - 1 }],
    now,
  );
  assert.equal(stale.has(productHref(1)), false, 'поздняя строка уже не оправдание');
});

test('slackOf: строка с неизвестным исходом доставки тоже в допуске', () => {
  const snap = pendingSnapshot({
    type: DocumentType.MOVE,
    productHref: productHref(1),
    code: '00001',
    name: 'Товар 1',
    quantity: 5,
    uom: 'шт',
    delivery: { before: 100, expect: 95 },
  });
  const slack = hybrid.slackOf(snap, [], 1_000_000);
  assert.equal(slack.get(productHref(1)).source.unknown, -5);
  assert.equal(slack.get(productHref(1)).target.unknown, 5);
});

test('diffStock: допуск гасит своё движение, но не чужое', () => {
  const snap = snapshot(2);
  const now = 1_000_000;
  // База уже с нашим −5 (bake), сервер его ещё не увидел и показывает 100.
  const baked = offline.baked(snap, {
    type: DocumentType.MOVE,
    productHref: productHref(1),
    quantity: 5,
  });
  assert.equal(offline.sourceQty(baked, productHref(1)), 95);

  const slack = hybrid.slackOf(
    baked,
    [{ href: productHref(1), source: -5, target: 5, at: now }],
    now,
  );
  const ours = hybrid.applyStock(baked, new Map([[productHref(1), { source: 100, target: 0 }]]), {
    slack,
  });
  assert.deepEqual(ours.changes, [], 'наша же выгрузка — не расхождение');
  assert.equal(offline.sourceQty(ours.snapshot, productHref(1)), 95, 'база не откатилась');

  const theirs = hybrid.applyStock(baked, new Map([[productHref(1), { source: 88, target: 0 }]]), {
    slack,
  });
  assert.equal(theirs.changes.length, 1, 'чужая правка видна');
  assert.equal(theirs.changes[0].delta, -7);
});

test('diffStock: строка с неизвестным исходом не даёт расхождения ни в одну сторону', () => {
  const snap = pendingSnapshot({
    type: DocumentType.MOVE,
    productHref: productHref(1),
    code: '00001',
    name: 'Товар 1',
    quantity: 5,
    uom: 'шт',
    delivery: { before: 100, expect: 95 },
  });
  const slack = hybrid.slackOf(snap, [], 1_000_000);
  // Сервер строку уже применил: 100 − 5.
  const applied = hybrid.applyStock(snap, new Map([[productHref(1), { source: 95, target: 5 }]]), {
    slack,
  });
  assert.deepEqual(applied.changes, [], 'неизвестный исход — не повод для предупреждения');
  assert.equal(offline.sourceQty(applied.snapshot, productHref(1)), 95, 'остаток не задвоился');
});

// ---------------------------------------------------------------- база на дату корректировок

test('с книгой на дату корректировок сверка идёт на ту же дату, и перемещение не выглядит потерей', async () => {
  const { session, repository } = await makeSession({ scans: 1, momentKind: 'corrections' });
  await session.hybridTick(); // первый цикл — калибровка

  // Проведённое перемещение сняло товар с исходного склада: «сейчас» меньше, чем на 00:58.
  repository.current.set(productHref(2), { source: 98, target: 2 });
  await session.hybridTick();

  assert.ok(repository.calls.moments.length > 0, 'сверка прошла');
  assert.deepEqual(
    repository.calls.moments.filter((moment) => moment !== MOMENT),
    [],
    'отчёт спрашивается на дату книги, а не «на сейчас»',
  );
  assert.deepEqual(session.state().alerts, [], 'перемещённый товар — не потеря');
});

test('чужая правка на дате книги по-прежнему поднимает расхождение', async () => {
  const { session, repository } = await makeSession({ scans: 1, momentKind: 'corrections' });
  await session.hybridTick(); // первый цикл — калибровка

  // Кто-то списал 5 шт в том же документе: и на 00:58, и сейчас остаток меньше нашего.
  repository.atMoment.set(productHref(1), { source: 95, target: 0 });
  repository.current.set(productHref(1), { source: 95, target: 0 });

  await session.hybridTick();

  const alerts = session.state().alerts;
  assert.equal(alerts.length, 1, 'потеря замечена');
  assert.match(alerts[0].lines[0], /95/);
});
