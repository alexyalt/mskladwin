'use strict';

/**
 * Журнал дня: один файл на дату, рядом с программой.
 *
 * Зачем отдельный модуль, а не `createLogger`: тому нужен один растущий `app.log` для разбора
 * падений, а здесь — понятная человеку история за день. Кладовщик приходит с «вчера не
 * выгрузилось» и должен открыть вчерашний файл, а не листать мегабайты.
 *
 * Правила ровно те, что нужны на практике:
 * - имя `20261215.log` — по дате, к которой относится запись;
 * - файл растёт до `maxBytes` (1 МБ), дальше — `20261215(1).log`, `(2)` и так далее;
 * - хранится не больше `keepDays` дат; при запуске удаляется самая старая дата целиком,
 *   вместе со всеми её частями `(1)`, `(2)`.
 *
 * Файловый журнал не должен ронять приложение: любая ошибка записи гасится молча, как и в
 * `createLogger`. Если диск заполнен, работать всё равно надо.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_KEEP_DAYS = 5;
/** Строка длиннее этого всё равно не влезет в 1 МБ осмысленно — режем запись, а не файл. */
const MAX_LINE = 4000;

/** `20261215` для 15 декабря 2026 — по местному времени машины, а не по UTC. */
function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

/** `2026-12-15 18:31:05` — по нему в журнале видно порядок событий. */
function stamp(ms) {
  const d = new Date(ms);
  return (
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ` +
    `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
  );
}

const NAME_RE = /^(\d{8})(?:\((\d+)\))?\.log$/;

class DailyLog {
  /**
   * @param {{dir: string, now?: () => number, maxBytes?: number, keepDays?: number}} options
   */
  constructor(options = {}) {
    this.dir = options.dir;
    this.now = options.now || (() => Date.now());
    this.maxBytes = options.maxBytes || DEFAULT_MAX_BYTES;
    this.keepDays = options.keepDays || DEFAULT_KEEP_DAYS;
    this.key = '';
    this.part = 0;
    this.size = 0;
    this.ready = false;
  }

  /** Текущий файл. До первого `write` — тот, в который пойдёт следующая строка. */
  file() {
    this._ensure();
    return this._path(this.key, this.part);
  }

  _path(key, part) {
    const suffix = part > 0 ? `(${part})` : '';
    return path.join(this.dir, `${key}${suffix}.log`);
  }

  _sizeOf(file) {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  }

  /**
   * Смена суток: новый файл с первой части. Старые даты чистим здесь же, а не на каждом write —
   * раз в день достаточно, а `readdirSync` на каждой строке был бы заметен при сканировании.
   */
  _ensure() {
    const key = dayKey(this.now());
    if (this.ready && key === this.key) return;
    this.ready = true;
    this.key = key;
    this.size = 0;
    // Продолжаем последнюю существующую часть сегодняшнего дня: приложение могли перезапустить.
    let part = 0;
    while (this._sizeOf(this._path(key, part)) > 0) {
      const size = this._sizeOf(this._path(key, part));
      if (size < this.maxBytes) {
        this.part = part;
        this.size = size;
        this._prune();
        return;
      }
      part += 1;
    }
    this.part = part;
    this.size = 0;
    this._prune();
  }

  _prune() {
    let names;
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    const byDay = new Map();
    for (const name of names) {
      const match = NAME_RE.exec(name);
      if (!match) continue;
      const day = match[1];
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(name);
    }
    // Сегодняшнюю дату не трогаем, даже если лимит меньше: без файла писать некуда.
    const days = [...byDay.keys()].sort();
    const keep = Math.max(1, this.keepDays);
    const drop = days.slice(0, Math.max(0, days.length - keep));
    for (const day of drop) {
      if (day === this.key) continue;
      for (const name of byDay.get(day)) {
        try {
          fs.rmSync(path.join(this.dir, name), { force: true });
        } catch {
          // удалить не вышло — не повод падать
        }
      }
    }
  }

  /**
   * Дописать строку. Возвращает путь файла, куда легла запись, — тестам и диагностике.
   */
  write(text) {
    const line = `${stamp(this.now())} ${String(text == null ? '' : text).slice(0, MAX_LINE)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this._ensure();
      // Части перебираем до первой, в которую строка влезает целиком.
      while (this.size > 0 && this.size + bytes > this.maxBytes) {
        this.part += 1;
        this.size = this._sizeOf(this._path(this.key, this.part));
      }
      const file = this._path(this.key, this.part);
      fs.appendFileSync(file, line, 'utf8');
      this.size += bytes;
      return file;
    } catch {
      // журнал не должен ронять приложение
      return '';
    }
  }

  /** Явная уборка: нужна, когда журнал создают при запуске и хотят почистить до первой записи. */
  prune() {
    this._ensure();
    return this;
  }
}

function createDailyLog(options) {
  return new DailyLog(options);
}

module.exports = { createDailyLog, DailyLog, dayKey, stamp, DEFAULT_MAX_BYTES, DEFAULT_KEEP_DAYS, MAX_LINE };
