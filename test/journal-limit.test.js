'use strict';

/**
 * Максимум операций журнала — настройка, а не константа в коде.
 *
 * Число задаётся на экране настроек (`journalLimit` в `settings.json`) и одно на оба режима:
 * в офлайне журнал — ещё и список того, что ждёт синхронизации, поэтому отдельного лимита там нет.
 * Проверяем три вещи: значение чистятся из формы, переживает перезапуск и реально ограничивает
 * и память, и файл — иначе счётчик в интерфейсе и `journal.json` разъедутся.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { bootstrap } = require('../src/server/bootstrap');
const { Session } = require('../src/server/session');
const { Journal } = require('../src/server/journal');
const {
  SettingsStore,
  DEFAULTS,
  sanitizeJournalLimit,
  DEFAULT_JOURNAL_LIMIT,
  JOURNAL_LIMIT_MIN,
  JOURNAL_LIMIT_MAX,
} = require('../src/server/settings');
const { DocumentType, LIMITS } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';

/** Сессия на временных файлах с нужным лимитом журнала. */
function makeSession(limit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-journal-'));
  const settingsPath = path.join(dir, 'settings.json');
  const settings = new SettingsStore(settingsPath, null);
  const current = settings.load();
  if (limit !== undefined) current.journalLimit = limit;
  settings.save(current);
  const session = new Session({
    settings,
    offlinePath: path.join(dir, 'offline.json'),
    journalPath: path.join(dir, 'journal.json'),
  });
  return { session, settings, dir };
}

/** Один скан — ровно то, что делает `submit` после успешного ответа МойСклад или офлайн-снимка. */
function scan(session, n) {
  session.recordScan({
    productCode: `0000${n}`,
    productName: `Товар ${n}`,
    productHref: `${API}/entity/product/00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
    quantity: 1,
    docType: DocumentType.MOVE,
    uom: 'шт',
  });
}

test('лимит журнала по умолчанию и границы настройки', () => {
  assert.equal(DEFAULTS.journalLimit, DEFAULT_JOURNAL_LIMIT);
  assert.equal(DEFAULT_JOURNAL_LIMIT, LIMITS.JOURNAL_LIMIT);
  assert.equal(JOURNAL_LIMIT_MIN, 20);
  assert.equal(JOURNAL_LIMIT_MAX, 5000);

  // Мусор и пустое поле не должны давать «журнал без записей» — только значение по умолчанию.
  assert.equal(sanitizeJournalLimit(undefined), DEFAULT_JOURNAL_LIMIT);
  assert.equal(sanitizeJournalLimit(''), DEFAULT_JOURNAL_LIMIT);
  assert.equal(sanitizeJournalLimit('abc'), DEFAULT_JOURNAL_LIMIT);
  assert.equal(sanitizeJournalLimit(0), DEFAULT_JOURNAL_LIMIT);
  assert.equal(sanitizeJournalLimit(-5), DEFAULT_JOURNAL_LIMIT);

  assert.equal(sanitizeJournalLimit(1), JOURNAL_LIMIT_MIN);
  assert.equal(sanitizeJournalLimit(999999), JOURNAL_LIMIT_MAX);
  assert.equal(sanitizeJournalLimit(12.7), JOURNAL_LIMIT_MIN);
  assert.equal(sanitizeJournalLimit('350'), 350);
});

test('лимит журнала переживает перезапуск и не восстанавливается из мусора', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-journal-settings-'));
  const file = path.join(dir, 'settings.json');

  const settings = new SettingsStore(file, null);
  const current = settings.load();
  current.journalLimit = 750;
  settings.save(current);
  assert.equal(new SettingsStore(file, null).load().journalLimit, 750);

  // Файл правят руками — журнал не должен обвалиться до нуля строк.
  const broken = JSON.parse(fs.readFileSync(file, 'utf8'));
  broken.journalLimit = 'много';
  fs.writeFileSync(file, JSON.stringify(broken), 'utf8');
  assert.equal(new SettingsStore(file, null).load().journalLimit, DEFAULT_JOURNAL_LIMIT);
});

test('журнал в онлайне держит не больше операций, чем задано в настройках', () => {
  const { session, dir } = makeSession(20);
  assert.equal(session.journalLimit(), 20);

  for (let i = 1; i <= 30; i += 1) scan(session, i);

  assert.equal(session.state().journal.length, 20);
  // Свежие первыми: последний скан — во главе списка, самые старые вытеснены.
  assert.equal(session.state().journal[0].code, '000030');
  assert.equal(session.state().journal[19].code, '000011');

  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8'));
  assert.equal(stored.entries.length, 20);
  assert.equal(stored.entries[0].code, '000030');
});

test('в офлайне лимит тот же: журнал там ещё и очередь на синхронизацию', () => {
  const { session, dir } = makeSession(20);
  session.offline = true;

  for (let i = 1; i <= 25; i += 1) scan(session, i);

  const journal = session.state().journal;
  assert.equal(journal.length, 20);
  assert.ok(
    journal.every((entry) => entry.offline === true),
    'в офлайне все записи журнала помечены как неотправленные',
  );
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8'));
  assert.equal(stored.entries.length, 20);
});

test('уменьшение лимита подрезает журнал сразу, без перезапуска', () => {
  const { session, settings, dir } = makeSession(60);
  for (let i = 1; i <= 60; i += 1) scan(session, i);
  assert.equal(session.state().journal.length, 60);

  const current = settings.load();
  current.journalLimit = 20;
  settings.save(current);
  session.applyJournalLimit();

  assert.equal(session.journalLimit(), 20);
  assert.equal(session.state().journal.length, 20);
  assert.equal(session.state().journal[0].code, '000060');
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8'));
  assert.equal(stored.entries.length, 20);

  // Увеличение ничего не восстанавливает: вытесненные строки уже удалены, но лимит применяется.
  const raised = settings.load();
  raised.journalLimit = 100;
  settings.save(raised);
  session.applyJournalLimit();
  assert.equal(session.journalLimit(), 100);
  assert.equal(session.state().journal.length, 20);

  for (let i = 61; i <= 80; i += 1) scan(session, i);
  assert.equal(session.state().journal.length, 40);
});

test('лимит журнала меняется через API и применяется к уже накопленным записям', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-journal-http-'));
  const { app, session } = bootstrap({ version: 'test', dataDir: dir, isPackaged: false, hookConsole: false });
  t.after(() => app.close());
  const { entry } = await app.listen(0);
  const key = new URL(entry).searchParams.get('key');
  const base = entry.split('?')[0];
  const call = (method, route, body) =>
    fetch(base + route.replace(/^\//, ''), {
      method,
      headers: { 'X-Msklad-Key': key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then((response) => response.json());

  assert.equal((await call('GET', '/api/state')).settings.journalLimit, DEFAULT_JOURNAL_LIMIT);

  for (let i = 1; i <= 30; i += 1) scan(session, i);
  assert.equal(session.state().journal.length, 30);

  // Значение из формы сохраняется и применяется сразу: журнал подрезается до нового лимита.
  const saved = await call('POST', '/api/settings', { journalLimit: 20 });
  assert.equal(saved.journalLimit, 20);
  assert.equal(session.state().journal.length, 20);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).journalLimit,
    20,
  );

  // Мусор и выход за границы не ломают журнал: работают умолчание и границы.
  assert.equal((await call('POST', '/api/settings', { journalLimit: 'много' })).journalLimit, DEFAULT_JOURNAL_LIMIT);
  assert.equal((await call('POST', '/api/settings', { journalLimit: 99999 })).journalLimit, JOURNAL_LIMIT_MAX);
  assert.equal((await call('GET', '/api/state')).settings.journalLimit, JOURNAL_LIMIT_MAX);
});

test('файл журнала режется по лимиту из настроек, а не по константе', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-journal-file-'));
  const file = path.join(dir, 'journal.json');
  const journal = new Journal(file);

  const entries = [];
  for (let i = 1; i <= 300; i += 1) {
    entries.push({
      seq: i,
      code: `0000${i}`,
      name: `Товар ${i}`,
      productHref: `${API}/entity/product/${i}`,
      quantity: 1,
      docType: DocumentType.MOVE,
      uom: 'шт',
      offline: false,
    });
  }

  journal.save(entries.slice().reverse(), 301, 40);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 40);
  assert.equal(journal.load(40).entries.length, 40);

  // Лимит больше прежнего — файл принимает больше строк, а чтение без настройки даёт значение по умолчанию.
  journal.save(entries.slice().reverse(), 301, 5000);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 300);
  assert.equal(journal.load(5000).entries.length, 300);
  assert.equal(journal.load().entries.length, DEFAULT_JOURNAL_LIMIT);
  // Мусор в настройке не открывает журнал целиком: нижняя граница тоже работает при чтении.
  assert.equal(journal.load(3).entries.length, JOURNAL_LIMIT_MIN);
});
