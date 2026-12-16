'use strict';

/**
 * Чтение локального снимка остатков (`data/offline.json`) для печати этикеток.
 *
 * Никаких запросов к МойСкладу: берём ровно то, что приложение уже скачало. Если
 * снимка нет — так и говорим, а не идём молча в сеть.
 */

const fs = require('node:fs');
const path = require('node:path');

const { resolveDataDir, dataFiles } = require('./paths');

/** Поля, по которым товар считается найденным точно (без поиска по названию). */
const EXACT_FIELDS = Object.freeze(['code', 'barcode', 'article', 'buhCode']);

/**
 * @param {{dataDir?: string}} [options]
 * @returns {{file: string, dataDir: string, items: object[], savedAt: number}}
 */
function loadItems(options = {}) {
  const resolved = options.dataDir ? { dataDir: path.resolve(options.dataDir) } : resolveDataDir({ isPackaged: false });
  const files = dataFiles(resolved.dataDir);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(files.offline, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`Нет локального снимка: ${files.offline}. Сначала загрузите остатки в приложении.`);
    }
    throw new Error(`Не читается снимок ${files.offline}: ${error.message}`);
  }
  const snapshot = raw && raw.snapshot ? raw.snapshot : raw || {};
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const savedAt = Number(raw && raw.lastSyncAt) || Number(snapshot.savedAt) || 0;
  return { file: files.offline, dataDir: resolved.dataDir, items, savedAt };
}

/**
 * Поиск товара: сначала точное совпадение по коду/штрихкоду/артикулу, затем по
 * названию. Возвращает массив, потому что коды бывают неуникальными.
 */
function findItems(items, query) {
  const needle = String(query == null ? '' : query).trim().toLowerCase();
  if (!needle) return [];
  const exact = items.filter((item) =>
    EXACT_FIELDS.some((field) => String(item[field] == null ? '' : item[field]).trim().toLowerCase() === needle),
  );
  if (exact.length) return exact;
  return items.filter((item) => String(item.name || '').toLowerCase().includes(needle));
}

module.exports = { loadItems, findItems, EXACT_FIELDS };
