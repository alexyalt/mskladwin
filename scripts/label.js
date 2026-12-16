'use strict';

/**
 * Печать этикеток 58×40 мм из локального снимка остатков — без сервера.
 *
 * Данные берутся из `data/offline.json` (тот же файл, что читает приложение),
 * разметка строится на месте, на принтер уходит через драйвер Windows.
 * Ни одного сетевого запроса: ни в МойСклад, ни в сервер печати.
 *
 * Примеры:
 *   electron scripts/label.js --code 00158 --printer "Xprinter XP-365B"
 *   electron scripts/label.js --code 00158 --qty 12 --count 3
 *   electron scripts/label.js --code 00158 --pdf etiketka.pdf
 *   node     scripts/label.js --code 00158 --svg etiketka.svg
 *   electron scripts/label.js --list
 *
 * Что чем: `--svg` работает и на обычном node (проверка макета), `--pdf`, `--png`
 * и печать требуют Electron — они поднимают скрытое окно Chromium.
 */

const fs = require('node:fs');
const path = require('node:path');

const { buildLabel } = require('../src/server/label-spec');
const { renderHtml } = require('../src/server/label-html');
const { renderSvg } = require('../src/server/label-svg');
const { loadItems, findItems } = require('../src/server/label-data');

const USAGE = `Печать этикеток из локального снимка (без сервера).

  --code КОД        найти товар по коду, штрихкоду или артикулу
  --name ТЕКСТ      найти товар по части названия
  --qty N           количество на этикетке (по умолчанию пусто)
  --count N         сколько этикеток напечатать (по умолчанию 1)
  --date ДД.ММ.ГГГГ дата на этикетке (по умолчанию сегодня)
  --printer ИМЯ     принтер; без него — принтер по умолчанию
  --pdf ФАЙЛ        сохранить PDF вместо печати
  --png ФАЙЛ        сохранить PNG вместо печати (--dpi, по умолчанию 300)
  --svg ФАЙЛ        сохранить SVG; работает без Electron
  --list            показать принтеры и выйти
  --data КАТАЛОГ    каталог данных (по умолчанию data/ рядом с проектом)
  --dry-run         показать, что будет напечатано, и выйти
`;

/**
 * Аргументы берём только после имени скрипта: Electron подставляет перед ним свои
 * ключи (`--no-sandbox`, `--disable-gpu` и прочее), и разбор их не касается.
 */
function cliArgs(argv) {
  const start = argv.findIndex((arg) => /\.(c|m)?js$/.test(arg));
  return start >= 0 ? argv.slice(start + 1) : argv;
}

function parseArgs(argv) {
  const options = { count: 1 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) throw new Error(`У параметра ${arg} нет значения`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--code': options.code = next(); break;
      case '--name': options.name = next(); break;
      case '--qty': options.qty = next(); break;
      case '--count': options.count = Number(next()); break;
      case '--date': options.date = next(); break;
      case '--printer': options.printer = next(); break;
      case '--pdf': options.pdf = next(); break;
      case '--png': options.png = next(); break;
      case '--svg': options.svg = next(); break;
      case '--dpi': options.dpi = Number(next()); break;
      case '--data': options.dataDir = next(); break;
      case '--list': options.list = true; break;
      case '--dry-run': options.dryRun = true; break;
      case '--help': case '-h': options.help = true; break;
      default: throw new Error(`Неизвестный параметр: ${arg}`);
    }
  }
  return options;
}

/** Electron есть только в main-процессе; под обычным node его API не загрузится. */
function loadElectron() {
  try {
    const electron = require('electron');
    if (electron && typeof electron === 'object' && electron.app && electron.BrowserWindow) return electron;
  } catch {
    // обычный node — это не ошибка, просто часть режимов недоступна
  }
  return null;
}

function parseDate(text) {
  if (!text) return new Date();
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(String(text).trim());
  if (!match) throw new Error(`Дата должна быть в виде ДД.ММ.ГГГГ, получено «${text}»`);
  return new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
}

async function main() {
  const options = parseArgs(cliArgs(process.argv.slice(2)));
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const electron = loadElectron();
  const needsElectron = !options.svg && !options.dryRun;

  if (options.list) {
    if (!electron) throw new Error('Список принтеров доступен только под Electron: electron scripts/label.js --list');
    const { app, BrowserWindow, webContents } = electron;
    await app.whenReady();
    const { listPrinters } = require('../src/server/label-print');
    const window = new BrowserWindow({ show: false });
    const printers = await listPrinters(window.webContents);
    window.destroy();
    if (!printers.length) process.stdout.write('Принтеров не найдено\n');
    for (const printer of printers) {
      process.stdout.write(`${printer.isDefault ? '*' : ' '} ${printer.name}\n`);
    }
    app.quit();
    return 0;
  }

  if (!options.code && !options.name) throw new Error('Укажите --code или --name (или --list)');

  const snapshot = loadItems({ dataDir: options.dataDir });
  const found = findItems(snapshot.items, options.code || options.name);
  if (!found.length) throw new Error(`В снимке нет товара «${options.code || options.name}» (${snapshot.file})`);
  if (found.length > 1) {
    const list = found.slice(0, 10).map((item) => `  ${item.code || '—'}  ${item.name}`).join('\n');
    throw new Error(`Подходит несколько товаров, уточните код:\n${list}`);
  }

  const item = found[0];
  const label = buildLabel(item, { qty: options.qty, date: parseDate(options.date) });

  process.stdout.write(`${item.name}\n`);
  process.stdout.write(`  код: ${item.code || '—'}   артикул: ${item.article || '—'}   штрихкод: ${label.barcode ? label.barcode.value : '—'}\n`);
  for (const warning of label.warnings) process.stdout.write(`  внимание: ${warning}\n`);

  if (options.dryRun) return 0;

  if (options.svg) {
    fs.writeFileSync(path.resolve(options.svg), renderSvg(label), 'utf8');
    process.stdout.write(`SVG: ${path.resolve(options.svg)}\n`);
    return 0;
  }

  if (!electron) {
    throw new Error('Печать, PDF и PNG требуют Electron: electron scripts/label.js ... (SVG работает и на node)');
  }
  if (needsElectron) await electron.app.whenReady();

  const html = renderHtml(label, { title: item.name });
  const printer = require('../src/server/label-print');
  const size = { widthMm: label.page.widthMm, heightMm: label.page.heightMm };

  if (options.pdf) {
    const buffer = await printer.renderPdf(electron, html, size);
    fs.writeFileSync(path.resolve(options.pdf), buffer);
    process.stdout.write(`PDF: ${path.resolve(options.pdf)}\n`);
  } else if (options.png) {
    const buffer = await printer.renderPng(electron, html, { ...size, dpi: options.dpi });
    fs.writeFileSync(path.resolve(options.png), buffer);
    process.stdout.write(`PNG: ${path.resolve(options.png)}\n`);
  } else {
    const result = await printer.printLabel(electron, html, {
      ...size,
      deviceName: options.printer,
      copies: options.count,
    });
    if (!result.ok) throw new Error(`Принтер не принял задание: ${result.reason || 'без причины'}`);
    process.stdout.write(`Напечатано: ${options.count} шт.\n`);
  }

  electron.app.quit();
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`${error.message}\n`);
    // app.quit() завершает процесс кодом 0, поэтому ошибку отдаём явно — иначе
    // скрипт в батнике «успешен», хотя этикетка не напечатана.
    const electron = loadElectron();
    if (electron) electron.app.exit(1);
    else process.exit(1);
  });
