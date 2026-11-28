'use strict';

/**
 * Журнал последних операций: переживает перезапуск приложения.
 *
 * Одна строка на сканирование — товар может встретиться несколько раз, и
 * суммировать его в общую строку нельзя, иначе не видно, что именно и в каком
 * документе было отсканировано. `seq` — сквозной номер записи.
 *
 * Свежие записи первыми, лимит 200, при переполнении вытесняется самая старая.
 * Очищается только явно, кнопкой «Очистить журнал».
 */

const { JsonFile } = require('./store');
const { DOC, LIMITS } = require('./model');

class Journal {
  constructor(filePath) {
    this.file = new JsonFile(filePath);
  }

  /** @returns {{entries: Array, nextSeq: number}} */
  load() {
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
          .slice(0, LIMITS.JOURNAL_LIMIT)
      : [];
    const nextSeq = Number(raw.nextSeq) > 0 ? Number(raw.nextSeq) : 1;
    return { entries, nextSeq };
  }

  save(entries, nextSeq) {
    this.file.write({
      entries: (entries || []).slice(0, LIMITS.JOURNAL_LIMIT),
      nextSeq,
    });
  }

  clear() {
    this.file.write({ entries: [], nextSeq: 1 });
  }
}

module.exports = { Journal };
