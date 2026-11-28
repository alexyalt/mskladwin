'use strict';

/**
 * Сборка приложения из модулей: каталог данных → настройки → сессия → HTTP-сервер.
 * Используется и Electron-оболочкой (`src/main/main.js`), и консольным режимом
 * (`src/server/standalone.js`), чтобы оба пути вели себя одинаково.
 */

const fs = require('node:fs');
const path = require('node:path');

const { resolveDataDir, dataFiles } = require('./paths');
const { SettingsStore } = require('./settings');
const { Session } = require('./session');
const { createApp } = require('./app');

/** Простой файловый лог в `data/logs/app.log` (последние ~1 МБ). */
function createLogger(logsDir) {
  fs.mkdirSync(logsDir, { recursive: true });
  const file = path.join(logsDir, 'app.log');
  try {
    if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, path.join(logsDir, 'app.old.log'));
  } catch {
    // файла ещё нет
  }
  const write = (level, args) => {
    const line = `${new Date().toISOString()} ${level} ${args
      .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')}\n`;
    try {
      fs.appendFileSync(file, line, 'utf8');
    } catch {
      // лог не должен ронять приложение
    }
  };
  return { file, info: (...a) => write('INFO', a), error: (...a) => write('ERROR', a) };
}

/** Перенаправляет console.* в лог, не убирая вывод в консоль. */
function hookConsole(logger) {
  const original = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...a) => {
    logger.info(...a);
    original.log(...a);
  };
  console.warn = (...a) => {
    logger.info(...a);
    original.warn(...a);
  };
  console.error = (...a) => {
    logger.error(...a);
    original.error(...a);
  };
}

/**
 * @param {object} options
 * @param {string} options.version
 * @param {boolean} [options.isPackaged]
 * @param {{encrypt: Function, decrypt: Function}|null} [options.cipher]
 * @param {object} [options.env]
 * @param {string} [options.dataDir] явный каталог (тесты)
 */
function bootstrap(options) {
  const resolved = options.dataDir
    ? { dataDir: options.dataDir, portable: false, fallback: false }
    : resolveDataDir({ env: options.env, isPackaged: options.isPackaged });
  const files = dataFiles(resolved.dataDir);
  fs.mkdirSync(resolved.dataDir, { recursive: true });
  const logger = createLogger(files.logs);
  if (options.hookConsole !== false) hookConsole(logger);

  const settings = new SettingsStore(files.settings, options.cipher || null);
  const session = new Session({
    settings,
    offlinePath: files.offline,
    journalPath: files.journal,
    clientFactory: options.clientFactory,
  });
  const app = createApp({
    session,
    settings,
    clientFactory: options.clientFactory,
    printImpl: options.printImpl,
    key: options.key,
    info: {
      version: options.version,
      dataDir: resolved.dataDir,
      portable: resolved.portable,
      fallbackDataDir: resolved.fallback,
      passwordEncrypted: Boolean(options.cipher),
    },
  });
  console.log(
    `[bootstrap] msklad-portable ${options.version}, данные: ${resolved.dataDir}` +
      (resolved.fallback ? ' (рядом с EXE писать нельзя — запасной каталог)' : ''),
  );
  return { app, session, settings, files, logger, ...resolved };
}

module.exports = { bootstrap, createLogger };
