'use strict';

/**
 * Настройки приложения: доступ к МойСклад, документы, сервер печати, режимы.
 *
 * Хранятся в `data/settings.json` рядом с EXE. Пароль пишется в зашифрованном
 * виде, если доступен `safeStorage` Electron (на Windows это DPAPI, привязанный
 * к учётной записи). Если шифрование недоступно — пишется открытым текстом с
 * пометкой `passwordEncrypted: false`, чтобы поведение было предсказуемым, а не
 * молчаливым.
 */

const { JsonFile } = require('./store');

const DEFAULTS = Object.freeze({
  login: '',
  password: '',
  moveInput: '',
  supplyInput: '',
  lossInput: '',
  printServer: '',
  internalBarcodesOnly: false,
  offlineMode: false,
  // Сверка с бухгалтерским учётом по CSV. Имя файла — относительно каталога данных.
  buhEnabled: false,
  buhFile: '',
  // Голосовые подсказки: набор включённых сценариев из VOICE_SCENARIOS.
  voiceScenarios: [],
  voicePython: '',
  voiceModel: '',
  voiceSpeaker: '',
});

/** Сценарии озвучки. Порядок задаёт порядок пунктов в меню настроек. */
const VOICE_SCENARIOS = Object.freeze(['code', 'stock', 'buh', 'mark']);

/** Строковые поля, которые переносятся из файла настроек как есть. */
const STRING_FIELDS = Object.freeze([
  'login',
  'moveInput',
  'supplyInput',
  'lossInput',
  'printServer',
  'buhFile',
  'voicePython',
  'voiceModel',
  'voiceSpeaker',
]);

/** Оставляет только известные сценарии, без дублей: мусор в настройках не должен ломать озвучку. */
function sanitizeScenarios(value) {
  if (!Array.isArray(value)) return [];
  const result = [];
  for (const item of value) {
    const name = String(item == null ? '' : item).trim();
    if (VOICE_SCENARIOS.includes(name) && !result.includes(name)) result.push(name);
  }
  return result;
}

class SettingsStore {
  /**
   * @param {string} filePath путь к settings.json
   * @param {{encrypt: Function, decrypt: Function}|null} cipher шифрование пароля
   */
  constructor(filePath, cipher = null) {
    this.file = new JsonFile(filePath);
    this.cipher = cipher;
  }

  load() {
    const raw = this.file.read({}) || {};
    const settings = { ...DEFAULTS };
    for (const key of STRING_FIELDS) {
      if (typeof raw[key] === 'string') settings[key] = raw[key];
    }
    settings.internalBarcodesOnly = raw.internalBarcodesOnly === true;
    settings.offlineMode = raw.offlineMode === true;
    settings.buhEnabled = raw.buhEnabled === true;
    settings.voiceScenarios = sanitizeScenarios(raw.voiceScenarios);
    settings.password = this._decodePassword(raw);
    return settings;
  }

  save(settings) {
    const payload = { ...settings };
    const password = String(settings.password || '');
    let encoded = password;
    let encrypted = false;
    if (this.cipher && password) {
      try {
        encoded = this.cipher.encrypt(password);
        encrypted = true;
      } catch (error) {
        console.error(`[settings] шифрование пароля недоступно: ${error.message}`);
        encoded = password;
      }
    }
    this.file.write({
      login: payload.login || '',
      password: encoded,
      passwordEncrypted: encrypted,
      moveInput: payload.moveInput || '',
      supplyInput: payload.supplyInput || '',
      lossInput: payload.lossInput || '',
      printServer: payload.printServer || '',
      internalBarcodesOnly: payload.internalBarcodesOnly === true,
      offlineMode: payload.offlineMode === true,
      buhEnabled: payload.buhEnabled === true,
      buhFile: payload.buhFile || '',
      voiceScenarios: sanitizeScenarios(payload.voiceScenarios),
      voicePython: payload.voicePython || '',
      voiceModel: payload.voiceModel || '',
      voiceSpeaker: payload.voiceSpeaker || '',
    });
  }

  /** Меняется с двух экранов — пишем один флаг, не трогая остальные поля. */
  setOfflineMode(enabled) {
    const settings = this.load();
    settings.offlineMode = enabled === true;
    this.save(settings);
  }

  /** Настройки без пароля — для отдачи в браузер. */
  publicView() {
    const settings = this.load();
    return {
      login: settings.login,
      hasPassword: Boolean(settings.password),
      moveInput: settings.moveInput,
      supplyInput: settings.supplyInput,
      lossInput: settings.lossInput,
      printServer: settings.printServer,
      internalBarcodesOnly: settings.internalBarcodesOnly,
      offlineMode: settings.offlineMode,
      buhEnabled: settings.buhEnabled,
      buhFile: settings.buhFile,
      voiceScenarios: settings.voiceScenarios.slice(),
      voicePython: settings.voicePython,
      voiceModel: settings.voiceModel,
      voiceSpeaker: settings.voiceSpeaker,
    };
  }

  _decodePassword(raw) {
    const stored = typeof raw.password === 'string' ? raw.password : '';
    if (!stored) return '';
    if (raw.passwordEncrypted !== true) return stored;
    if (!this.cipher) return '';
    try {
      return this.cipher.decrypt(stored);
    } catch (error) {
      console.error(`[settings] не удалось расшифровать пароль: ${error.message}`);
      return '';
    }
  }
}

module.exports = { SettingsStore, DEFAULTS, VOICE_SCENARIOS, sanitizeScenarios };
