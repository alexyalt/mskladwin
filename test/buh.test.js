'use strict';

/**
 * Сверка с бухучётом: формат CSV, нормализация кода, накопление scan_qty / ms_stock /
 * buh_left и интеграция с офлайн-сканированием в Session.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const buh = require('../src/server/buh');
const offline = require('../src/server/offline');
const { Session } = require('../src/server/session');
const { SettingsStore } = require('../src/server/settings');
const { DocumentType } = require('../src/server/model');

const SAMPLE = [
  'buh_code;buh_qty;scan_qty;ms_stock;buh_left',
  'БП-00005934;1;;;',
  'БП-00006393;1;;;',
  'БП-00006335;4;;;',
  'БП-00006223;30;;;\t',
  '00-00001235;5;;;',
  '',
].join('\r\n');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-buh-'));
}

test('normalizeCode убирает пробелы (в т.ч. неразрывные) и приводит к верхнему регистру', () => {
  assert.equal(buh.normalizeCode('БП-0000 1235'), 'БП-00001235');
  assert.equal(buh.normalizeCode(' бп-0000\u00a01235 '), 'БП-00001235');
  assert.equal(buh.normalizeCode('00-0000 1235'), '00-00001235');
  assert.equal(buh.normalizeCode(null), '');
});

test('parseCsv читает пример из задачи, пустой buh_left = buh_qty - scan_qty', () => {
  const parsed = buh.parseCsv(SAMPLE);
  assert.equal(parsed.header, true);
  assert.equal(parsed.delimiter, ';');
  assert.equal(parsed.eol, '\r\n');
  assert.equal(parsed.rows.length, 5);
  const row = parsed.rows.find((r) => r.code === 'БП-00006223');
  assert.equal(row.qty, 30);
  assert.equal(row.scanned, 0);
  assert.equal(row.left, 30);
});

test('BuhBook.record копит scan_qty, склады без повторов через | и пересчитывает buh_left', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'buh.csv');
  fs.writeFileSync(file, SAMPLE);
  const book = new buh.BuhBook(file);

  assert.equal(book.record('БП-0000 6335', 1, 'Основной склад').left, 3);
  assert.equal(book.record('БП-00006335', 2, 'Второй').left, 1);
  const third = book.record('бп-0000 6335', 1, 'Основной склад');
  assert.equal(third.left, 0);
  assert.deepEqual(third.stocks, ['Основной склад', 'Второй']);
  assert.equal(book.record('НЕТ-ТАКОГО', 1, 'x'), null);

  const lines = fs.readFileSync(file, 'utf8').split('\r\n');
  assert.equal(lines[0], buh.HEADER);
  assert.ok(lines.includes('БП-00006335;4;4;Основной склад|Второй;0'), lines.join('\n'));
  assert.ok(lines.includes('БП-00005934;1;;;1'));

  // Перечитывание с диска: значения сохраняются накопительно.
  const again = new buh.BuhBook(file);
  assert.equal(again.record('БП-00006335', 1, 'Третий').left, -1);
  assert.equal(again.find('00-0000 1235').qty, 5);
});

test('CSV в Windows-1251 читается и записывается обратно в той же кодировке', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'buh1251.csv');
  fs.writeFileSync(file, buh.encodeText('buh_code;buh_qty;scan_qty;ms_stock;buh_left\nБП-00000001;2;;;\n', 'cp1251'));
  const book = new buh.BuhBook(file);
  const res = book.record('БП-0000 0001', 1, 'Склад');
  assert.equal(res.left, 1);
  const raw = fs.readFileSync(file);
  assert.equal(buh.decodeBuffer(raw).encoding, 'cp1251');
  assert.ok(buh.decodeBuffer(raw).text.includes('БП-00000001;2;1;Склад;1'));
});

test('нет файла — status с ошибкой, record ничего не ломает', () => {
  const book = new buh.BuhBook(path.join(tmpDir(), 'nope.csv'));
  assert.equal(book.status().exists, false);
  assert.match(book.status().error, /не найден/);
  assert.equal(book.record('БП-1', 1, 'x'), null);
});

// ---------------------------------------------------------------- интеграция с сессией

const API = 'https://api.moysklad.ru/api/remap/1.2';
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
      { href: `${API}/entity/product/p1`, name: 'Товар 1', code: '00001', article: 'БП-0000 6335', barcode: '2000000000011', uom: 'шт', sourceQty: 10, targetQty: 0 },
      { href: `${API}/entity/product/p2`, name: 'Товар 2', code: '00002', article: 'X-1', barcode: '2000000000028', uom: 'шт', sourceQty: 5, targetQty: 0 },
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
    resolveBuhPath: (name) => buh.resolveBuhPath(dir, name),
  });
  const repository = {
    loadSnapshot: async () => snapshot(),
    pushPending: async () => ({ sent: 0, skipped: [], failed: [] }),
  };
  session.open(repository, move, { offlineMode: false });
  await session.setOffline(true);
  return session;
}

test('офлайн-скан пишет в CSV и отдаёт «БУХ {buh_left}» и остаток склада', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'buh.csv'), SAMPLE);
  const session = await offlineSession(dir, { buhEnabled: true, buhFile: 'buh.csv' });

  const first = await session.submit('2000000000011', '1', DocumentType.MOVE);
  assert.equal(first.error, false);
  assert.equal(first.line, '[9 шт] - (1 шт) - {1 шт}');
  assert.equal(first.buhLine, 'БУХ 3');
  assert.equal(first.buhLeft, 3);
  assert.equal(first.stockLeft, 9);

  // Ввод артикула с пробелом тоже находит товар.
  const second = await session.submit('БП-0000 6335', '3', DocumentType.MOVE);
  assert.equal(second.buhLine, 'БУХ 0');

  const text = fs.readFileSync(path.join(dir, 'buh.csv'), 'utf8');
  assert.match(text, /БП-00006335;4;4;Основной склад;0/);

  // Товара нет в CSV — строки БУХ нет.
  const other = await session.submit('00002', '1', DocumentType.MOVE);
  assert.equal(other.buhLine, '');
  assert.equal(other.buhLeft, null);

  // Снятие скана с очереди возвращает количество в CSV.
  const entry = session.entries.find((e) => e.code === '00001' && e.quantity === 3);
  await session.remove(entry.seq);
  assert.match(fs.readFileSync(path.join(dir, 'buh.csv'), 'utf8'), /БП-00006335;4;1;Основной склад;3/);

  assert.equal(session.state().buh.enabled, true);
  assert.equal(session.state().buh.exists, true);
});

test('сверка выключена — CSV не трогается, buhLine пустая', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'buh.csv'), SAMPLE);
  const session = await offlineSession(dir, { buhEnabled: false, buhFile: 'buh.csv' });
  const result = await session.submit('2000000000011', '1', DocumentType.MOVE);
  assert.equal(result.error, false);
  assert.equal(result.buhLine, '');
  assert.equal(fs.readFileSync(path.join(dir, 'buh.csv'), 'utf8'), SAMPLE);
});
