'use strict';

/**
 * Где лежат данные portable-версии.
 *
 * Порядок выбора (первый подходящий):
 * 1. `MSKLAD_DATA_DIR` — явное переопределение (тесты, запуск из консоли);
 * 2. `PORTABLE_EXECUTABLE_DIR` — переменная, которую выставляет portable-лаунчер
 *    electron-builder: папка, где лежит сам `msklad-x.y.z-portable.exe`. Данные пишутся
 *    в `<эта папка>/data/` — приложение можно унести на флешке вместе с данными;
 * 3. папка рядом с исполняемым файлом (распакованная сборка `--dir`);
 * 4. корень проекта (разработка: `npm start` / `npm run server`).
 *
 * Если рядом с EXE писать нельзя (EXE лежит в Program Files или на read-only носителе),
 * используется `%APPDATA%\msklad-portable\data` — единственный допустимый запасной вариант.
 * Реестр не используется ни в каком случае.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_FOLDER = 'msklad-portable';

function canWrite(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

function fallbackDir(env) {
  const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, APP_FOLDER, 'data');
}

/**
 * @param {{env?: object, execPath?: string, isPackaged?: boolean, projectRoot?: string}} options
 * @returns {{dataDir: string, portable: boolean, fallback: boolean, base: string}}
 */
function resolveDataDir(options = {}) {
  const env = options.env || process.env;
  const execPath = options.execPath || process.execPath;
  const projectRoot = options.projectRoot || path.resolve(__dirname, '..', '..');

  let base;
  let portable = false;
  if (env.MSKLAD_DATA_DIR) {
    const dir = path.resolve(env.MSKLAD_DATA_DIR);
    if (canWrite(dir)) return { dataDir: dir, portable: false, fallback: false, base: dir };
  }
  if (env.PORTABLE_EXECUTABLE_DIR) {
    base = env.PORTABLE_EXECUTABLE_DIR;
    portable = true;
  } else if (options.isPackaged) {
    base = path.dirname(execPath);
  } else {
    base = projectRoot;
  }

  const preferred = path.join(base, 'data');
  if (canWrite(preferred)) return { dataDir: preferred, portable, fallback: false, base };

  const spare = fallbackDir(env);
  fs.mkdirSync(spare, { recursive: true });
  return { dataDir: spare, portable, fallback: true, base };
}

/** Файлы внутри каталога данных. */
function dataFiles(dataDir) {
  return {
    settings: path.join(dataDir, 'settings.json'),
    offline: path.join(dataDir, 'offline.json'),
    journal: path.join(dataDir, 'journal.json'),
    logs: path.join(dataDir, 'logs'),
    electron: path.join(dataDir, 'electron'),
  };
}

module.exports = { resolveDataDir, dataFiles, APP_FOLDER };
