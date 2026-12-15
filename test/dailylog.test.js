'use strict';

/**
 * Журнал дня на диске.
 *
 * Требования простые, но все три проверяются отдельно, потому что ошибка в любом из них ломает
 * разбор у пользователя, а не в тесте: имя файла по дате, потолок 1 МБ с файлами `(1)`, `(2)`,
 * и не больше пяти дат — лишние удаляются при запуске вместе со всеми частями.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDailyLog, dayKey } = require('../src/server/dailylog');

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-log-'));
const at = (y, m, d, h = 9, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime();

test('имя файла — дата дня, по местному времени', () => {
  assert.equal(dayKey(at(2026, 12, 15)), '20261215');
  assert.equal(dayKey(at(2027, 1, 3)), '20270103');
});

test('первая запись создаёт файл дня и начинается со штампа времени', () => {
  const folder = dir();
  const log = createDailyLog({ dir: folder, now: () => at(2026, 12, 15, 18, 31, 5) });
  log.write('скан: 00001 Товар × 1');
  const text = fs.readFileSync(path.join(folder, '20261215.log'), 'utf8');
  assert.match(text, /^2026-12-15 18:31:05 скан: 00001 Товар × 1$/m);
});

test('на следующий день — отдельный файл, вчерашний не трогается', () => {
  const folder = dir();
  let now = at(2026, 12, 15, 23, 59, 0);
  const log = createDailyLog({ dir: folder, now: () => now });
  log.write('вчера');
  now = at(2026, 12, 16, 0, 1, 0);
  log.write('сегодня');

  assert.deepEqual(fs.readdirSync(folder).sort(), ['20261215.log', '20261216.log']);
  assert.match(fs.readFileSync(path.join(folder, '20261215.log'), 'utf8'), /вчера/);
  assert.match(fs.readFileSync(path.join(folder, '20261216.log'), 'utf8'), /сегодня/);
  assert.doesNotMatch(fs.readFileSync(path.join(folder, '20261216.log'), 'utf8'), /вчера/);
});

test('за 1 МБ файл не растёт — появляются части (1), (2)', () => {
  const folder = dir();
  const log = createDailyLog({ dir: folder, now: () => at(2026, 12, 15), maxBytes: 300 });
  // Строка ~60 байт: пяти не влезет в 300, значит частей будет несколько.
  for (let i = 0; i < 12; i += 1) log.write(`строка ${i} xxxxxxxxxxxxxxxxxxxxxxxxxxx`);

  const names = fs.readdirSync(folder).sort();
  assert.deepEqual(names, ['20261215(1).log', '20261215(2).log', '20261215.log']);
  for (const name of names) {
    const size = fs.statSync(path.join(folder, name)).size;
    assert.ok(size <= 300, `${name} весит ${size} байт — больше потолка`);
  }
  // Ни одна запись не потерялась и порядок сохранён. Читаем по номеру части:
  // основной файл — это часть 0, дальше (1), (2). По алфавиту порядок был бы другим.
  const ordered = ['20261215.log', '20261215(1).log', '20261215(2).log'];
  const all = ordered
    .filter((name) => names.includes(name))
    .map((name) => fs.readFileSync(path.join(folder, name), 'utf8'))
    .join('')
    .match(/строка \d+/g);
  assert.deepEqual(all, Array.from({ length: 12 }, (_, i) => `строка ${i}`));
});

test('при запуске удаляется самая старая дата — вместе со всеми её частями', () => {
  const folder = dir();
  // Шесть дней подряд; у самого старого дня есть части (1) и (2).
  for (const day of [10, 11, 12, 13, 14, 15]) {
    fs.writeFileSync(path.join(folder, `202612${day}.log`), 'x');
  }
  fs.writeFileSync(path.join(folder, '20261210(1).log'), 'x');
  fs.writeFileSync(path.join(folder, '20261210(2).log'), 'x');

  const log = createDailyLog({ dir: folder, now: () => at(2026, 12, 15) });
  log.prune();

  assert.deepEqual(fs.readdirSync(folder).sort(), [
    '20261211.log',
    '20261212.log',
    '20261213.log',
    '20261214.log',
    '20261215.log',
  ]);
});

test('пять дат — это ровно пять, при четырёх ничего не удаляется', () => {
  const folder = dir();
  for (const day of [11, 12, 13, 14]) fs.writeFileSync(path.join(folder, `202612${day}.log`), 'x');
  createDailyLog({ dir: folder, now: () => at(2026, 12, 15) }).prune();
  assert.equal(fs.readdirSync(folder).length, 4);
});

test('сегодняшний файл не удаляется, даже если лимит дней меньше единицы', () => {
  const folder = dir();
  fs.writeFileSync(path.join(folder, '20261215.log'), 'x');
  createDailyLog({ dir: folder, now: () => at(2026, 12, 15), keepDays: 0 }).write('ещё строка');
  assert.equal(fs.existsSync(path.join(folder, '20261215.log')), true);
});

test('после перезапуска журнал дописывается, а не начинается заново', () => {
  const folder = dir();
  const first = createDailyLog({ dir: folder, now: () => at(2026, 12, 15, 9, 0, 0) });
  first.write('до перезапуска');
  const second = createDailyLog({ dir: folder, now: () => at(2026, 12, 15, 10, 0, 0) });
  second.write('после перезапуска');

  const text = fs.readFileSync(path.join(folder, '20261215.log'), 'utf8');
  assert.match(text, /до перезапуска/);
  assert.match(text, /после перезапуска/);
});

test('недоступный каталог не роняет приложение', () => {
  // Родитель журнала — обычный файл: mkdirSync падает сразу с ENOTDIR, без ожидания.
  const folder = dir();
  const blocker = path.join(folder, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const log = createDailyLog({ dir: path.join(blocker, 'logs'), now: () => at(2026, 12, 15) });
  assert.equal(log.write('строка'), '', 'запись не удалась — вернули пустой путь, но не исключение');
});

test('очень длинная строка не ломает файл', () => {
  const folder = dir();
  const log = createDailyLog({ dir: folder, now: () => at(2026, 12, 15), maxBytes: 500 });
  log.write('я'.repeat(10000));
  const files = fs.readdirSync(folder);
  assert.equal(files.length, 1, 'одна строка — один файл, даже если она длиннее потолка');
  assert.ok(fs.readFileSync(path.join(folder, files[0]), 'utf8').length < 5000, 'строка обрезана');
});
