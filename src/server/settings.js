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
const { LIMITS } = require('./model');
const { VOICE_SCENARIOS, VOICE_SPEAKERS, DEFAULT_ORDER, ORDER_STEP, ORDER_MIN, ORDER_MAX } = require('./voice-scenarios');
// Тексты маркеров по умолчанию — из сверки, чтобы подсказка и настройки не разошлись.
const { MARKS: MARK_TEXTS } = require('./buh-check');

/** Длина названия товара по умолчанию и её границы. */
const DEFAULT_NAME_LENGTH = 30;
const NAME_LENGTH_MAX = 80;
/** Границы скорости речи: 0.5 — вдвое медленнее, 2.0 — вдвое быстрее. */
const RATE_MIN = 0.5;
const RATE_MAX = 2.0;
/** Длина своего текста маркера: дальше не прочитать ни на экране, ни на бегу. */
const MARK_TEXT_MAX = 60;
/**
 * Максимум операций журнала: по умолчанию 200, границы — из `LIMITS`. Настройка одна на оба режима:
 * в офлайне журнал показывает ещё и то, что ждёт синхронизации, отдельного лимита там не нужно.
 */
const DEFAULT_JOURNAL_LIMIT = LIMITS.JOURNAL_LIMIT;
const JOURNAL_LIMIT_MIN = LIMITS.JOURNAL_MIN;
const JOURNAL_LIMIT_MAX = LIMITS.JOURNAL_MAX;

/** Тексты маркеров сверки по умолчанию (`MARKS`), в настройках их можно заменить своими. */

const DEFAULTS = Object.freeze({
  login: '',
  password: '',
  moveInput: '',
  supplyInput: '',
  lossInput: '',
  printServer: '',
  internalBarcodesOnly: false,
  offlineMode: false,
  /**
   * Гибридный режим. Живёт отдельно от `offlineMode`, потому что это не выбор
   * «работать без связи», а способ работы: локальный снимок + фоновая сеть.
   * Признак нужен, чтобы после перезапуска программа вернулась в тот же режим.
   */
  hybridMode: false,
  /**
   * На какой момент брать остатки в снимок.
   * `corrections` — по дате списания и оприходования: в схеме это 00:58, правки уже учтены, а перемещение
   * 01:00 ещё нет, поэтому факт, уехавший на целевой склад, из книги не вычитается.
   * `move` — по дате перемещения, как было до 2.0.0: книга включает перемещение и после его проведения
   * исходный склад в снимке пуст.
   */
  stockMomentMode: 'corrections',
  // Сколько последних операций хранит журнал; лимит тот же в офлайне — там журнал это очередь на отправку.
  journalLimit: DEFAULT_JOURNAL_LIMIT,
  // Сверка с бухгалтерским учётом по CSV. Имя файла — относительно каталога данных.
  buhEnabled: false,
  buhFile: '',
  // Голосовые подсказки: набор включённых сценариев из VOICE_SCENARIOS.
  voiceScenarios: [],
  // Сколько символов названия товара произносить (0 — не произносить вовсе).
  voiceNameLength: DEFAULT_NAME_LENGTH,
  // Скорость речи по сценариям: {code: 1.2}. Нет ключа — обычная скорость.
  voiceRates: {},
  // Порядок озвучки: номер на сценарий, меньше — раньше. Пусто — порядок списка сценариев.
  voiceOrder: {},
  // Голос на сценарий: {name: 'aidar'}. Пусто — голос воркера (voiceSpeaker).
  voiceSpeakers: {},
  // Свои тексты маркеров сверки вместо БРАВО / СИГМА / ОШИБКА БРАВО.
  markTexts: { ...MARK_TEXTS },
  voicePython: '',
  voiceModel: '',
  voiceSpeaker: '',
});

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

/** Длина названия: 0…80 символов, дробное и мусор — к целому в границах. */
function sanitizeNameLength(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_NAME_LENGTH;
  return Math.max(0, Math.min(NAME_LENGTH_MAX, Math.trunc(number)));
}

/** Лимит журнала: целое в пределах 20…5000. Мусор, ноль и пустое поле — значение по умолчанию. */
function sanitizeJournalLimit(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_JOURNAL_LIMIT;
  return Math.max(JOURNAL_LIMIT_MIN, Math.min(JOURNAL_LIMIT_MAX, Math.trunc(number)));
}

/**
 * Момент снимка. Значение по умолчанию — `corrections`: только оно даёт книгу, которую можно править
 * сканами после проведения перемещения. Неизвестное значение не ломает снимок, а означает умолчание.
 */
function sanitizeMomentMode(value) {
  return value === 'move' ? 'move' : 'corrections';
}

/** Скорости по сценариям: только известные ключи и только 0.5…2.0. */
function sanitizeRates(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const name of VOICE_SCENARIOS) {
    const number = Number(value[name]);
    if (!Number.isFinite(number) || number <= 0) continue;
    const rate = Math.round(Math.min(RATE_MAX, Math.max(RATE_MIN, number)) * 100) / 100;
    // 1.0 — это отсутствие настройки, не захламляем файл.
    if (Math.abs(rate - 1) > 0.001) result[name] = rate;
  }
  return result;
}

/**
 * Порядок озвучки: {code: 10, mark: 5}. Только известные сценарии и целые ORDER_MIN…ORDER_MAX;
 * мусор выбрасываем — сборка фразы всё равно переживёт пропущенный ключ.
 */
function sanitizeOrder(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const order = {};
  for (const name of VOICE_SCENARIOS) {
    const number = Number(value[name]);
    if (!Number.isFinite(number)) continue;
    order[name] = Math.max(ORDER_MIN, Math.min(ORDER_MAX, Math.trunc(number)));
  }
  return order;
}

/**
 * Голоса по сценариям: только известные спикеры Silero, только известные сценарии.
 * Пустое имя — «как в воркере», такой ключ не храним, чтобы файл не пух.
 */
function sanitizeSpeakers(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const speakers = {};
  for (const name of VOICE_SCENARIOS) {
    const speaker = String(value[name] == null ? '' : value[name]).trim();
    if (VOICE_SPEAKERS.includes(speaker) && speaker) speakers[name] = speaker;
  }
  return speakers;
}

/**
 * Порядок по умолчанию: номера 10/20/30/40, но включённые сценарии нумеруются по своей
 * позиции в списке — так настройки без `voiceOrder` звучат ровно как раньше, до появления номеров.
 */
function orderFromScenarios(scenarios) {
  const order = { ...DEFAULT_ORDER };
  (Array.isArray(scenarios) ? scenarios : []).forEach((name, index) => {
    if (VOICE_SCENARIOS.includes(name)) order[name] = (index + 1) * ORDER_STEP;
  });
  return order;
}

/** Тексты маркеров: пустое поле — значение по умолчанию, длиннее MARK_TEXT_MAX — обрезаем. */
function sanitizeMarkTexts(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const texts = {};
  for (const name of Object.keys(MARK_TEXTS)) {
    const raw = String(source[name] == null ? '' : source[name])
      .replace(/\s+/g, ' ')
      .trim();
    texts[name] = raw ? raw.slice(0, MARK_TEXT_MAX) : MARK_TEXTS[name];
  }
  return texts;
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
    settings.hybridMode = raw.hybridMode === true;
    settings.stockMomentMode = sanitizeMomentMode(raw.stockMomentMode);
    settings.journalLimit = sanitizeJournalLimit(raw.journalLimit);
    settings.buhEnabled = raw.buhEnabled === true;
    settings.voiceScenarios = sanitizeScenarios(raw.voiceScenarios);
    settings.voiceNameLength = sanitizeNameLength(raw.voiceNameLength);
    settings.voiceRates = sanitizeRates(raw.voiceRates);
    settings.voiceOrder = sanitizeOrder(raw.voiceOrder);
    if (Object.keys(settings.voiceOrder).length === 0) settings.voiceOrder = orderFromScenarios(settings.voiceScenarios);
    settings.voiceSpeakers = sanitizeSpeakers(raw.voiceSpeakers);
    settings.markTexts = sanitizeMarkTexts(raw.markTexts);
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
      // Гибрид — отдельный флаг: это способ работы (снимок + сеть в фоне), а не «работать без связи».
      hybridMode: payload.hybridMode === true,
      stockMomentMode: sanitizeMomentMode(payload.stockMomentMode),
      journalLimit: sanitizeJournalLimit(payload.journalLimit),
      buhEnabled: payload.buhEnabled === true,
      buhFile: payload.buhFile || '',
      voiceScenarios: sanitizeScenarios(payload.voiceScenarios),
      voiceNameLength: sanitizeNameLength(payload.voiceNameLength),
      voiceRates: sanitizeRates(payload.voiceRates),
      voiceOrder: sanitizeOrder(payload.voiceOrder),
      voiceSpeakers: sanitizeSpeakers(payload.voiceSpeakers),
      markTexts: sanitizeMarkTexts(payload.markTexts),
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

  /**
   * Гибридный режим переживает перезапуск: снимок остатков уже лежит на диске,
   * поэтому после старта работа продолжается с того же места.
   */
  setHybridMode(enabled) {
    const settings = this.load();
    if (settings.hybridMode === (enabled === true)) return;
    settings.hybridMode = enabled === true;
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
      hybridMode: settings.hybridMode,
      stockMomentMode: settings.stockMomentMode,
      journalLimit: settings.journalLimit,
      buhEnabled: settings.buhEnabled,
      buhFile: settings.buhFile,
      voiceScenarios: settings.voiceScenarios.slice(),
      voiceNameLength: settings.voiceNameLength,
      voiceRates: { ...settings.voiceRates },
      voiceOrder: { ...settings.voiceOrder },
      voiceSpeakers: { ...settings.voiceSpeakers },
      markTexts: { ...settings.markTexts },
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

module.exports = {
  SettingsStore,
  DEFAULTS,
  VOICE_SCENARIOS,
  sanitizeScenarios,
  sanitizeNameLength,
  sanitizeJournalLimit,
  sanitizeMomentMode,
  DEFAULT_JOURNAL_LIMIT,
  JOURNAL_LIMIT_MIN,
  JOURNAL_LIMIT_MAX,
  sanitizeRates,
  sanitizeOrder,
  sanitizeSpeakers,
  orderFromScenarios,
  sanitizeMarkTexts,
  MARK_TEXTS,
  MARK_TEXT_MAX,
  DEFAULT_NAME_LENGTH,
  NAME_LENGTH_MAX,
  RATE_MIN,
  RATE_MAX,
};
