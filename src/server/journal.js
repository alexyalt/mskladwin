'use strict';

/**
 * Журнал последних операций: переживает перезапуск приложения.
 *
 * Одна строка на сканирование — товар может встретиться несколько раз, и
 * суммировать его в общую строку нельзя, иначе не видно, что именно и в каком
 * документе было отсканировано. `seq` — сквозной номер записи.
 *
 * Свежие записи первыми; сколько их хранить — настройка `journalLimit` (по умолчанию 200), при
 * переполнении вытесняется самая старая. Очищается только явно, кнопкой «Очистить журнал».
 */

const { JsonFile } = require('./store');
const { DOC, LIMITS } = require('./model');

/** Лимит из настроек, приведённый к допустимому диапазону: в файле мог остаться мусор. */
function limitOf(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return LIMITS.JOURNAL_LIMIT;
  return Math.max(LIMITS.JOURNAL_MIN, Math.min(LIMITS.JOURNAL_MAX, Math.trunc(number)));
}

class Journal {
  constructor(filePath) {
    this.file = new JsonFile(filePath);
  }

  /**
   * @param {number} [limit] сколько последних операций отдать (из настроек)
   * @returns {{entries: Array, nextSeq: number}}
   */
  load(limit) {
    const raw = this.file.read({}) || {};
    const entries = Array.isArray(raw.entries)
      ? raw.entries
          .filter((entry) => entry && DOC[entry.docType] && typeof entry.seq === 'number')
          .map((entry) => ({
            seq: entry.seq,
            code: String(entry.code || ''),
            name: String(entry.name || ''),
            productHref: String(entry.productHref || ''),
            quantity: Number(entry.quantity) || 0,
            docType: entry.docType,
            uom: String(entry.uom || ''),
            offline: entry.offline === true,
          }))
          .sort((a, b) => b.seq - a.seq)
          .slice(0, limitOf(limit))
      : [];
    const nextSeq = Number(raw.nextSeq) > 0 ? Number(raw.nextSeq) : 1;
    return { entries, nextSeq };
  }

  save(entries, nextSeq, limit) {
    this.file.write({
      entries: (entries || []).slice(0, limitOf(limit)),
      nextSeq,
    });
  }

  clear() {
    this.file.write({ entries: [], nextSeq: 1 });
  }
}

module.exports = { Journal, limitOf };
