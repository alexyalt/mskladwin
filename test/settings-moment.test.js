'use strict';

/**
 * Момент снимка как настройка.
 *
 * По умолчанию книга берётся на дату списания и оприходования: правки уже учтены, перемещение ещё нет.
 * Режим `move` возвращает поведение до 2.0.0 — обе стороны на дату перемещения, после проведения которого
 * исходный склад в снимке пуст. Настройка должна пережить запись на диск и дойти до `loadSnapshot`:
 * забыть её в одном из двух мест легко, а последствие — отказ в списании при живом товаре.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { Session } = require('../src/server/session');
const { SettingsStore, sanitizeMomentMode, DEFAULTS } = require('../src/server/settings');
const offline = require('../src/server/offline');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const STORE = `${API}/entity/store/00000000-0000-4000-8000-000000000001`;
const TARGET = `${API}/entity/store/00000000-0000-4000-8000-000000000002`;

const move = {
  type: 'MOVE',
  id: 'm1',
  name: 'П1',
  store: { href: STORE, name: 'Основной склад' },
  target: { href: TARGET, name: 'Первый' },
};

/** Временный каталог: настройки и снимок живут на диске, а не в памяти процесса. */
function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-moment-'));
  return {
    dir,
    settingsPath: path.join(dir, 'settings.json'),
    settings: new SettingsStore(path.join(dir, 'settings.json'), null),
    offlinePath: path.join(dir, 'offline.json'),
    journalPath: path.join(dir, 'journal.json'),
  };
}

/** Репозиторий-заглушка: запоминает, с каким режимом его попросили снять остатки. */
function fakeRepository() {
  const calls = { options: [] };
  return {
    calls,
    async loadSnapshot(_move, _supply, _loss, options) {
      calls.options.push(options || {});
      return offline.normalizeSnapshot({ moveId: 'm1', savedAt: Date.now(), items: [], pending: [] });
    },
  };
}

test('sanitizeMomentMode: известные режимы и всё остальное', () => {
  assert.equal(sanitizeMomentMode('move'), 'move');
  assert.equal(sanitizeMomentMode('corrections'), 'corrections');
  assert.equal(sanitizeMomentMode(''), 'corrections');
  assert.equal(sanitizeMomentMode(undefined), 'corrections');
  assert.equal(sanitizeMomentMode('MOVE'), 'corrections', 'регистр не угадываем — только точное значение');
  assert.equal(sanitizeMomentMode(null), 'corrections');
  assert.equal(DEFAULTS.stockMomentMode, 'corrections', 'по умолчанию работает книга корректировок');
});

test('режим переживает запись на диск и отдаётся в интерфейс', () => {
  const { settings, settingsPath } = tempStore();
  const saved = settings.load();
  assert.equal(saved.stockMomentMode, 'corrections', 'у нового профиля — умолчание');
  assert.equal(settings.publicView().stockMomentMode, 'corrections');

  saved.stockMomentMode = 'move';
  settings.save(saved);
  assert.equal(settings.load().stockMomentMode, 'move');
  assert.equal(settings.publicView().stockMomentMode, 'move');

  // Мусор в файле не должен ломать снимок: читаем как умолчание.
  const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  raw.stockMomentMode = 'чепуха';
  fs.writeFileSync(settingsPath, JSON.stringify(raw));
  assert.equal(settings.load().stockMomentMode, 'corrections');
});

test('настройка доходит до снимка: включение офлайна передаёт режим в loadSnapshot', async () => {
  const { settings, offlinePath, journalPath } = tempStore();
  const saved = settings.load();
  saved.stockMomentMode = 'move';
  settings.save(saved);

  const session = new Session({ settings, offlinePath, journalPath, hybridIntervalMs: 60 * 60 * 1000 });
  const repository = fakeRepository();
  session.open(repository, move, settings.load());

  assert.deepEqual(session.momentOptions(), { momentMode: 'move' });
  await session.enableOffline();
  assert.deepEqual(repository.calls.options, [{ momentMode: 'move' }], 'режим ушёл в снимок');
});

test('по умолчанию в снимок уходит книга на дату корректировок', async () => {
  const { settings, offlinePath, journalPath } = tempStore();
  const session = new Session({ settings, offlinePath, journalPath, hybridIntervalMs: 60 * 60 * 1000 });
  const repository = fakeRepository();
  session.open(repository, move, settings.load());

  assert.deepEqual(session.momentOptions(), { momentMode: 'corrections' });
  await session.enableOffline();
  assert.deepEqual(repository.calls.options, [{ momentMode: 'corrections' }]);
});

test('смена режима применяется к следующему снимку, а не переснимает текущий', async () => {
  const { settings, offlinePath, journalPath } = tempStore();
  const session = new Session({ settings, offlinePath, journalPath, hybridIntervalMs: 60 * 60 * 1000 });
  const repository = fakeRepository();
  session.open(repository, move, settings.load());
  await session.enableOffline();

  const saved = settings.load();
  saved.stockMomentMode = 'move';
  settings.save(saved);

  assert.equal(repository.calls.options.length, 1, 'старый снимок не перезапрашивался');
  await session.enableOffline();
  assert.deepEqual(repository.calls.options[1], { momentMode: 'move' }, 'новый снимок посчитан по-новому');
});
