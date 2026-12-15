'use strict';

/**
 * Сверка с БУ «по факту наличия»: маркеры БРАВО / СИГМА / ОШИБКА БРАВО,
 * файл-перечень только с кодами (без количеств) и озвучка кода товара группами.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { MARKS, presenceKind, markText, presenceMark, markFor } = require('../src/server/buh-check');
const offline = require('../src/server/offline');
const { Session } = require('../src/server/session');
const { SettingsStore } = require('../src/server/settings');
const { DocumentType } = require('../src/server/model');
const { BuhBook, parseCsv } = require('../src/server/buh');
const { buildSegments, buildSpeech } = require('../src/server/voice-hints');
const { buildPayload, segmentText } = require('../src/server/voice');

const CODES_ONLY = [
  'buh_code;buh_qty;scan_qty;ms_stock;buh_left',
  'БП-00005934;;;',
  'БП-00006393;;;',
  '00-00001235;;;',
  '',
].join('\r\n');

function tmpFile(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-mark-'));
  const file = path.join(dir, 'buh.csv');
  fs.writeFileSync(file, text);
  return file;
}

const scan = (extra) => ({ kind: 'success', error: false, code: '6408', stockLeft: 10, buhLeft: null, ...extra });

test('presenceMark: код найден — БРАВО, нет артикула — СИГМА, артикула нет в БУ — ОШИБКА БРАВО', () => {
  const codes = new Set(['БП-00001235']);
  const exists = (code) => codes.has(code);

  assert.equal(presenceMark('БП-0000 1235', exists), MARKS.match);
  assert.equal(presenceMark('БП-00001235', exists), MARKS.match);
  assert.equal(presenceMark('', exists), MARKS.noArticle);
  assert.equal(presenceMark('   ', exists), MARKS.noArticle);
  assert.equal(presenceMark('БП-00009999', exists), MARKS.orphan);
  // Сверка выключена — маркера нет.
  assert.equal(presenceMark('БП-00001235', null), '');
});

test('свои тексты маркеров: substitute за БРАВО/СИГМА/ОШИБКА БРАВО, код исхода не меняется', () => {
  const exists = (code) => code === 'БП-00001235';
  const texts = { match: 'ЕСТЬ', noArticle: 'НЕ РАЗМЕЧЕН', orphan: 'НЕТ В БУ' };

  assert.equal(presenceKind('БП-0000 1235', exists), 'match');
  assert.equal(presenceKind('', exists), 'noArticle');
  assert.equal(presenceKind('БП-00009999', exists), 'orphan');
  assert.equal(presenceKind('БП-00001235', null), '');

  assert.equal(presenceMark('БП-0000 1235', exists, texts), 'ЕСТЬ');
  assert.equal(presenceMark('', exists, texts), 'НЕ РАЗМЕЧЕН');
  assert.equal(presenceMark('БП-00009999', exists, texts), 'НЕТ В БУ');
  assert.equal(markFor('БП-00009999', { has: exists }, texts), 'НЕТ В БУ');
  // Пустая настройка — значение по умолчанию, а не пустой маркер.
  assert.equal(markText('match', { match: '  ' }), MARKS.match);
  assert.equal(markText('match', null), MARKS.match);
  assert.equal(markText('', texts), '');
});

test('markFor: битая таблица не мешает сканированию', () => {
  assert.equal(markFor('БП-00001235', null), '');
  assert.equal(
    markFor('БП-00001235', {
      has() {
        throw new Error('битый файл');
      },
    }),
    '',
  );
});

test('BuhBook: перечень только с кодами — сверка по наличию, файл не перезаписывается', () => {
  const file = tmpFile(CODES_ONLY);
  const before = fs.readFileSync(file);
  const book = new BuhBook(file);

  assert.equal(book.has('БП-0000 5934'), true);
  assert.equal(book.has('00-00001235'), true);
  assert.equal(book.has('БП-00000000'), false);
  assert.equal(book.status().quantitative, false);

  // record() в этом режиме ничего не пишет и не выдумывает остатки.
  const recorded = book.record('БП-00005934', 1, 'Основной склад');
  assert.equal(recorded.left, null);
  assert.deepEqual(recorded.stocks, []);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('BuhBook: таблица с количествами по-прежнему копит scan_qty', () => {
  const file = tmpFile(['buh_code;buh_qty;scan_qty;ms_stock;buh_left', 'БП-00006335;4;;;', ''].join('\r\n'));
  const book = new BuhBook(file);
  assert.equal(book.status().quantitative, true);
  assert.equal(book.record('БП-00006335', 2, 'Склад А').left, 2);
  assert.equal(book.record('БП-00006335', 1, 'Склад Б').left, 1);
});

test('parseCsv: строка только с кодом даёт qty 0', () => {
  const parsed = parseCsv(CODES_ONLY);
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0].code, 'БП-00005934');
  assert.equal(parsed.rows[0].qty, 0);
});

test('buildSegments: код по группам, остаток числом, маркер как есть', () => {
  const result = scan({ buhMark: 'БРАВО' });
  const segments = buildSegments(result, ['code', 'stock', 'mark']);
  assert.deepEqual(segments, [
    { mode: 'g', text: '6408' },
    { mode: 'n', text: '10' },
    { mode: 'r', text: 'БРАВО' },
  ]);
  assert.equal(buildSpeech(result, ['code', 'stock', 'mark']), '6408 10 БРАВО');
});

test('buildSegments: без маркера и без кода — только остаток', () => {
  assert.deepEqual(buildSegments(scan(), ['code', 'stock', 'mark']), [
    { mode: 'g', text: '6408' },
    { mode: 'n', text: '10' },
  ]);
  assert.deepEqual(buildSegments(scan({ code: '' }), ['code']), []);
  assert.deepEqual(buildSegments({ kind: 'error', error: true }, ['code', 'stock']), []);
});

test('buildSegments: артикул не озвучивается, из кода берутся только цифры', () => {
  const segments = buildSegments(scan({ code: 'БП-6408', article: 'БП-00001235' }), ['code']);
  assert.deepEqual(segments, [{ mode: 'g', text: '6408' }]);
});

test('buildSegments: сценарий buh удалён — остаток звучит отдельно, учет не дублируется', () => {
  const result = scan({ buhLeft: 8, buhMark: 'БРАВО' });
  assert.deepEqual(buildSegments(result, ['buh']), []);
  assert.deepEqual(buildSegments(result, ['stock', 'buh']), [{ mode: 'n', text: '10' }]);
  // Маркер сверки берёт текст из настроек и звучит как есть.
  assert.deepEqual(buildSegments(scan({ buhMark: 'ЕСТЬ' }), ['mark']), [{ mode: 'r', text: 'ЕСТЬ' }]);
});

test('buildPayload: сегменты склеиваются в одну строку протокола', () => {
  assert.equal(
    buildPayload([
      { mode: 'g', text: '6408' },
      { mode: 'n', text: '10' },
      { mode: 'r', text: 'БРАВО' },
    ]),
    // режим n — он же по умолчанию, префикс не пишется
    'g:6408|10|r:БРАВО',
  );
  assert.equal(buildPayload('10 БУХ 8'), '10 БУХ 8');
  assert.equal(buildPayload([{ mode: 'n', text: '10' }]), '10');
  assert.equal(buildPayload([]), '');
});

test('segmentText: неизвестный режим — как число, «|» из текста вычищается', () => {
  assert.equal(segmentText({ mode: 'zzz', text: '10' }), '10');
  assert.equal(segmentText({ mode: 'r', text: 'а|б' }), 'r:а б');
  assert.equal(segmentText(null), '');
});

const API = 'https://api.moysklad.ru/api/remap/1.2';

const move = {
  type: DocumentType.MOVE,
  id: 'm1',
  name: 'П1',
  store: { href: `${API}/entity/store/s1`, name: 'Основной склад' },
  target: { href: `${API}/entity/store/s2`, name: 'Первый' },
};

/** Снимок офлайна: у товара есть и код с этикетки, и артикул для сверки. */
function snapshot() {
  return offline.normalizeSnapshot({
    moveId: 'm1',
    moveName: 'П1',
    savedAt: Date.now(),
    sourceName: 'Основной склад',
    targetName: 'Первый',
    items: [
      { href: `${API}/entity/product/p1`, name: 'Товар 1', code: '6408', article: 'БП-00005934', barcode: '2000000000011', uom: 'шт', sourceQty: 10, targetQty: 0 },
      { href: `${API}/entity/product/p2`, name: 'Товар 2', code: '6409', article: 'X-1', barcode: '2000000000028', uom: 'шт', sourceQty: 5, targetQty: 0 },
      { href: `${API}/entity/product/p3`, name: 'Товар 3', code: '6410', barcode: '2000000000035', uom: 'шт', sourceQty: 5, targetQty: 0 },
    ],
    pending: [],
  });
}

async function offlineSession(dir, settingsPatch) {
  const settings = new SettingsStore(path.join(dir, 'settings.json'), null);
  settings.save({ ...settings.load(), ...settingsPatch });
  const session = new Session({
    settings,
    offlinePath: path.join(dir, 'offline.json'),
    journalPath: path.join(dir, 'journal.json'),
    resolveBuhPath: (name) => require('../src/server/buh').resolveBuhPath(dir, name),
  });
  session.open(
    { loadSnapshot: async () => snapshot(), pushPending: async () => ({ sent: 0, skipped: [], failed: [] }) },
    move,
    {},
  );
  // Книга грузится синхронизацией: переключателя офлайн-режима больше нет.
  await session.sync();
  return session;
}

test('сквозной скан: маркер сверки по наличию доходит до результата и озвучки', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-mark-int-'));
  fs.writeFileSync(path.join(dir, 'buh.csv'), CODES_ONLY);
  const session = await offlineSession(dir, { buhEnabled: true, buhFile: 'buh.csv' });

  const matched = await session.submit('2000000000011', '1', DocumentType.MOVE);
  assert.equal(matched.error, false);
  assert.equal(matched.buhMark, MARKS.match);
  assert.deepEqual(buildSegments(matched, ['code', 'mark']), [
    { mode: 'g', text: '6408' },
    { mode: 'r', text: 'БРАВО' },
  ]);

  // Товар есть, артикула нет — СИГМА.
  const noArticle = await session.submit('2000000000035', '1', DocumentType.MOVE);
  assert.equal(noArticle.buhMark, MARKS.noArticle);

  // Артикул есть, но его нет в БУ — ОШИБКА БРАВО.
  const orphan = await session.submit('2000000000028', '1', DocumentType.MOVE);
  assert.equal(orphan.buhMark, MARKS.orphan);
});
