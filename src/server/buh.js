'use strict';

/**
 * Сверка с данными бухгалтерского учёта по CSV-таблице.
 *
 * Таблица готовится бухгалтерией и лежит рядом с данными приложения. Формат:
 *
 *     buh_code;buh_qty;scan_qty;ms_stock;buh_left
 *     БП-00005934;1;;;
 *
 * - `buh_code`  — бухгалтерский код, он же артикул товара в МойСклад, но БЕЗ пробелов;
 * - `buh_qty`   — количество по бухгалтерскому учёту;
 * - `scan_qty`  — сколько уже отсканировано (накопительно, ведёт приложение);
 * - `ms_stock`  — названия складов, где позицию сканировали, через `|` (накопительно);
 * - `buh_left`  — сколько осталось с учётом отсканированного: `buh_qty - scan_qty`.
 *
 * Ключевое отличие от артикула МойСклад: в учёте код пишется слитно
 * (`БП-00001235`), а в карточке товара — с пробелом (`БП-0000 1235`). Поэтому
 * сравнение идёт по нормализованному коду: все пробельные символы удалены,
 * регистр приведён к верхнему. Отдельно ведётся нормализация, а не «умное»
 * сопоставление: коды вида `00-00001235` должны совпадать сами с собой, и любая
 * эвристика тут только навредила бы.
 *
 * Модуль ничего не знает про сессию и МойСклад — только про файл и код. Это
 * позволяет покрыть его тестами без сети и без Electron.
 */

const fs = require('node:fs');
const path = require('node:path');

const { formatQuantity, toNumber } = require('./format');

const COLUMNS = Object.freeze(['buh_code', 'buh_qty', 'scan_qty', 'ms_stock', 'buh_left']);
const HEADER = COLUMNS.join(';');
const STOCK_SEPARATOR = '|';
const DELIMITERS = Object.freeze([';', '\t', ',']);
/** Больше строк в файле учёта не бывает; защита от случайно выбранного бинарника. */
const MAX_ROWS = 200000;
const MAX_BYTES = 32 * 1024 * 1024;

/**
 * Код для сверки: без пробелов (включая неразрывные) и в верхнем регистре.
 * `БП-0000 1235` → `БП-00001235`.
 */
function normalizeCode(value) {
  return String(value == null ? '' : value)
    .replace(/[\s\u00a0\u202f\u200b]+/g, '')
    .toUpperCase();
}

/** Абсолютный путь к таблице учёта: имя трактуется относительно каталога данных. */
function resolveBuhPath(dataDir, name) {
  const raw = String(name == null ? '' : name).trim();
  if (!raw) return '';
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(String(dataDir || '.'), raw);
}

function detectDelimiter(line) {
  for (const delimiter of DELIMITERS) {
    if (line.includes(delimiter)) return delimiter;
  }
  return ';';
}

function splitStocks(text) {
  const seen = [];
  for (const part of String(text == null ? '' : text).split(STOCK_SEPARATOR)) {
    const name = part.trim();
    if (name && !seen.includes(name)) seen.push(name);
  }
  return seen;
}

/**
 * Разбирает текст таблицы. Возвращает строки в исходном порядке, разделитель,
 * перевод строки и BOM — всё это нужно, чтобы записать файл обратно в том же
 * виде, в каком его сделала бухгалтерия (Excel на Windows пишет CRLF и BOM).
 */
function parseCsv(text) {
  let source = String(text == null ? '' : text);
  let bom = '';
  if (source.charCodeAt(0) === 0xfeff) {
    bom = '\ufeff';
    source = source.slice(1);
  }
  if (source.length > MAX_BYTES) source = source.slice(0, MAX_BYTES);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const delimiter = detectDelimiter(lines.find((line) => line.trim()) || '');

  const rows = [];
  let header = false;
  let index = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (!header && normalizeCode(line.split(delimiter)[0]) === 'BUH_CODE') {
      header = true;
      continue;
    }
    if (rows.length >= MAX_ROWS) break;
    const cells = line.split(delimiter);
    const code = String(cells[0] == null ? '' : cells[0]).trim();
    if (!code) continue;
    const qtyRaw = toNumber(cells[1]);
    const qty = Number.isFinite(qtyRaw) ? qtyRaw : 0;
    const scannedRaw = toNumber(cells[2]);
    const scanned = Number.isFinite(scannedRaw) ? scannedRaw : 0;
    const leftRaw = String(cells[4] == null ? '' : cells[4]).trim();
    const leftValue = leftRaw === '' ? NaN : toNumber(leftRaw);
    rows.push({
      index: index++,
      code,
      key: normalizeCode(code),
      qty,
      scanned,
      stocks: splitStocks(cells[3]),
      left: Number.isFinite(leftValue) ? leftValue : qty - scanned,
      extra: cells.slice(COLUMNS.length),
    });
  }
  return { bom, eol, delimiter, header, rows };
}

/** Обратная сборка текста таблицы. Пустые `scan_qty`/`ms_stock` пишутся пустыми. */
function formatCsv(state) {
  const { bom = '', eol = '\n', delimiter = ';', header = true, rows = [] } = state || {};
  const lines = [];
  if (header) lines.push(COLUMNS.join(delimiter));
  for (const row of rows) {
    const cells = [
      row.code,
      formatQuantity(row.qty),
      row.scanned ? formatQuantity(row.scanned) : '',
      row.stocks && row.stocks.length ? row.stocks.join(STOCK_SEPARATOR) : '',
      formatQuantity(row.left),
    ];
    for (const value of row.extra || []) cells.push(value);
    lines.push(cells.join(delimiter));
  }
  return bom + lines.join(eol) + (lines.length ? eol : '');
}

/** Запись через временный файл: обрыв питания не оставит половину таблицы. */
function writeAtomic(filePath, data) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, filePath);
}

/**
 * Таблицы из 1С часто сохраняются в Windows-1251. Читаем как UTF-8, а если байты им не
 * являются — как cp1251; записываем обратно в той же кодировке, чтобы файл открывался
 * у бухгалтерии так же, как до сверки.
 */
let cp1251Reverse = null;
function cp1251Map() {
  if (cp1251Reverse) return cp1251Reverse;
  const decoder = new TextDecoder('windows-1251');
  cp1251Reverse = new Map();
  for (let byte = 0x80; byte <= 0xff; byte += 1) {
    const char = decoder.decode(Uint8Array.of(byte));
    if (!cp1251Reverse.has(char)) cp1251Reverse.set(char, byte);
  }
  return cp1251Reverse;
}

function decodeBuffer(data) {
  if (typeof data === 'string') return { text: data, encoding: 'utf8' };
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buffer), encoding: 'utf8' };
  } catch {
    return { text: new TextDecoder('windows-1251').decode(buffer), encoding: 'cp1251' };
  }
}

function encodeText(text, encoding) {
  if (encoding !== 'cp1251') return Buffer.from(text, 'utf8');
  const map = cp1251Map();
  const bytes = [];
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code < 0x80) bytes.push(code);
    else bytes.push(map.has(char) ? map.get(char) : 0x3f);
  }
  return Buffer.from(bytes);
}

/**
 * Таблица учёта в памяти плюс её правка на диске.
 *
 * Файл перечитывается только при смене mtime: бухгалтерия может поправить
 * таблицу, пока приложение открыто, и это должно подхватываться само.
 * Ошибки чтения и записи не выбрасываются наружу — сканирование из-за
 * недоступной таблицы падать не должно, но причина остаётся в `status()`.
 */
class BuhBook {
  /**
   * @param {string} filePath путь к CSV
   * @param {{readFile?: Function, writeFile?: Function, stat?: Function}} [deps]
   */
  constructor(filePath, deps = {}) {
    this.filePath = filePath || '';
    this._readFile = deps.readFile || ((file) => fs.readFileSync(file));
    this._writeFile = deps.writeFile || writeAtomic;
    this._stat = deps.stat || ((file) => fs.statSync(file));
    this.state = this._empty();
  }

  _empty() {
    return {
      bom: '',
      eol: '\n',
      delimiter: ';',
      header: true,
      rows: [],
      index: new Map(),
      mtimeMs: -1,
      exists: false,
      error: '',
      encoding: 'utf8',
      // Есть ли в таблице количества. Файл только с перечнем кодов — сверка
      // «по факту наличия»: его нельзя переписывать, иначе в него добавятся
      // пустые scan_qty/buh_left и бухгалтерия получит другой файл.
      quantitative: false,
    };
  }

  _apply(parsed) {
    const index = new Map();
    for (const row of parsed.rows) {
      // Дубликаты кода в таблице не поддерживаем: сверка идёт по одной строке,
      // иначе непонятно, в какую из них писать отсканированное.
      if (!index.has(row.key)) index.set(row.key, row);
    }
    return {
      bom: parsed.bom,
      eol: parsed.eol,
      delimiter: parsed.delimiter,
      header: parsed.header,
      rows: parsed.rows,
      index,
      mtimeMs: this.state.mtimeMs,
      exists: true,
      error: '',
      encoding: parsed.encoding || 'utf8',
      quantitative: parsed.rows.some((row) => row.qty !== 0),
    };
  }

  /** Перечитывает файл, если он изменился (или если `force`). */
  reload(force = false) {
    if (!this.filePath) {
      this.state = { ...this._empty(), error: 'файл не задан' };
      return this.state;
    }
    let mtimeMs = 0;
    try {
      mtimeMs = Number(this._stat(this.filePath).mtimeMs) || 0;
    } catch (error) {
      if (!force && this.state.exists === false && this.state.error) return this.state;
      this.state = { ...this._empty(), error: `файл не найден: ${path.basename(this.filePath)}` };
      return this.state;
    }
    if (!force && this.state.exists && mtimeMs === this.state.mtimeMs) return this.state;

    try {
      const decoded = decodeBuffer(this._readFile(this.filePath));
      const parsed = { ...parseCsv(decoded.text), encoding: decoded.encoding };
      this.state = this._apply(parsed);
      this.state.mtimeMs = mtimeMs;
      return this.state;
    } catch (error) {
      this.state = { ...this._empty(), error: `не удалось прочитать: ${error.message}` };
      return this.state;
    }
  }

  /** Короткий отчёт для экрана настроек. */
  status(force = false) {
    this.reload(force);
    return {
      path: this.filePath,
      file: this.filePath ? path.basename(this.filePath) : '',
      exists: this.state.exists === true,
      rows: this.state.rows.length,
      quantitative: this.state.quantitative === true,
      error: this.state.error || '',
    };
  }

  /** Строка таблицы по коду (артикул без пробелов). */
  find(code) {
    const key = normalizeCode(code);
    if (!key) return null;
    this.reload();
    return this.state.index.get(key) || null;
  }

  /** Есть ли код в таблице. Сверка «по факту наличия» ничего не пишет в файл. */
  has(code) {
    return Boolean(this.find(code));
  }

  /**
   * Отмечает отсканированное количество: `scan_qty += quantity`,
   * склад добавляется один раз, `buh_left` пересчитывается.
   * @returns {{code: string, qty: number, scanned: number, left: number, stocks: string[], error: string}|null}
   *   `null`, если кода нет в таблице — тогда ничего не озвучиваем и не пишем.
   */
  record(rawCode, quantity, storeName = '') {
    const row = this.find(rawCode);
    if (!row) return null;
    if (!this.state.quantitative) {
      // Таблица — перечень кодов без количеств: писать в неё нечего и некуда.
      return { code: row.code, qty: row.qty, scanned: null, left: null, stocks: [], error: this.state.error || '' };
    }
    const amount = toNumber(quantity);
    if (Number.isFinite(amount) && amount !== 0) row.scanned += amount;
    const store = String(storeName == null ? '' : storeName).trim();
    if (store && !row.stocks.includes(store)) row.stocks.push(store);
    row.left = row.qty - row.scanned;
    this.save();
    return {
      code: row.code,
      qty: row.qty,
      scanned: row.scanned,
      left: row.left,
      stocks: row.stocks.slice(),
      error: this.state.error || '',
    };
  }

  save() {
    if (!this.filePath) return false;
    try {
      this._writeFile(this.filePath, encodeText(formatCsv(this.state), this.state.encoding));
    } catch (error) {
      this.state.error = `не удалось записать: ${error.message}`;
      console.error(`[buh] ${this.state.error}`);
      return false;
    }
    try {
      this.state.mtimeMs = Number(this._stat(this.filePath).mtimeMs) || this.state.mtimeMs;
    } catch {
      // mtime не обновился — перечитаем на следующем обращении, это не ошибка
    }
    return true;
  }
}

module.exports = {
  COLUMNS,
  HEADER,
  STOCK_SEPARATOR,
  MAX_ROWS,
  normalizeCode,
  resolveBuhPath,
  parseCsv,
  formatCsv,
  decodeBuffer,
  encodeText,
  BuhBook,
};
