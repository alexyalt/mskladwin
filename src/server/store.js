'use strict';

/**
 * Хранилище данных portable-версии: обычные JSON-файлы в папке `data/` рядом
 * с EXE. Никакого реестра и системных папок.
 *
 * Запись атомарная (временный файл + rename), чтобы обрыв питания не оставил
 * половину JSON. Файлы небольшие, поэтому синхронный ввод-вывод здесь уместен:
 * он проще и не даёт гонок между параллельными запросами к серверу.
 */

const fs = require('node:fs');
const path = require('node:path');

class JsonFile {
  constructor(filePath) {
    this.filePath = filePath;
    this.tmpPath = `${filePath}.tmp`;
  }

  /** Читает файл; при любой проблеме возвращает `fallback` и не падает. */
  read(fallback) {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (!raw.trim()) return fallback;
      return JSON.parse(raw);
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        console.error(`[store] не удалось прочитать ${this.filePath}: ${error.message}`);
      }
      return fallback;
    }
  }

  write(value) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.tmpPath, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(this.tmpPath, this.filePath);
  }

  remove() {
    try {
      fs.rmSync(this.filePath, { force: true });
    } catch (error) {
      console.error(`[store] не удалось удалить ${this.filePath}: ${error.message}`);
    }
  }
}

/** Каталог данных: <база>/data. Создаётся при первом обращении. */
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = { JsonFile, ensureDir };
