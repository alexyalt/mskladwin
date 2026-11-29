'use strict';

/**
 * Голосовые подсказки: связка «результат скана → фраза → Voice».
 *
 * Модуль намеренно тонкий и заменяемый целиком:
 * - `buildSpeech(result, scenarios)` — чистая функция, только текст фразы;
 * - `VoiceHints` — держит Voice (python-воркер Silero) и настройки, решает пути
 *   к python и модели относительно папки EXE, прогревает воркер при включении.
 *
 * Сессия о голосе не знает: HTTP-слой кладёт в ответ `/api/scan` готовую фразу (`speech`),
 * а интерфейс после звука успешного скана просит её озвучить (`/api/voice/say`), поэтому
 * голос всегда звучит ПОСЛЕ сигнала, а не наперегонки с ним.
 *
 * Голоса (settings.voiceSpeakers): у каждого сценария свой спикер Silero, поэтому первая
 * фраза может звучать мужским голосом, а остальные — женским. Пусто — голос воркера.
 *
 * Сценарии (settings.voiceScenarios): включённые произносятся в порядке номеров
 * (settings.voiceOrder, меньше — раньше), при равных номерах — в порядке списка:
 * - `code`  — «Код товара»: код МойСклад (он напечатан на этикетке) по группам цифр:
 *   `6408` → «шестьдесят четыре ноль восемь». Артикул БП не озвучивается — префикс
 *   одинаков у всех позиций и на каждом скане съедал бы время;
 * - `stock` — «Озвучка остатка»: `{остаток на исходном складе}`;
 * - `mark`  — «Сверка с БУ по наличию»: текст маркера из настроек (`markTexts`),
 *   по умолчанию `БРАВО` / `СИГМА` / `ОШИБКА БРАВО` (см. `buh-check.js`).
 *
 * Отдельного сценария «БУХ» больше нет: остаток по учёту дублировал остаток склада
 * и путал порядок — количество в таблице учёта осталось на экране, но не в голосе.
 *
 * Режим чтения цифр задаётся сегментом и исполняется воркером: `n` — числом,
 * `d` — по цифрам, `g` — по группам, `r` — как есть.
 */

const fs = require('node:fs');
const path = require('node:path');

const { Voice, clampRate, clampSpeaker } = require('./voice');
const { formatQuantity } = require('./format');

/** Сколько символов названия товара произносить по умолчанию. */
const DEFAULT_NAME_LENGTH = 30;
/** Верхняя граница названия: длиннее всё равно не дослушают. */
const NAME_MAX_LENGTH = 80;

/** Число для произнесения: воркер сам переводит цифры в слова, минус проговариваем явно. */
function spokenNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  const text = formatQuantity(Math.abs(number));
  return number < 0 ? `минус ${text}` : text;
}

/**
 * Сегменты фразы для успешного скана: режим чтения цифр + текст (+ скорость).
 * @param {object} result `session.result` со `code`, `name`, `stockLeft`, `buhLeft`, `buhMark`
 * @param {string[]} scenarios включённые сценарии
 * @param {{nameLength?: number, rates?: object, order?: object, speakers?: object}} [options]
 *   длина названия, скорость, номер порядка и голос по сценариям
 * @returns {Array<{mode: string, text: string, rate?: number, speaker?: string}>}
 */
function buildSegments(result, scenarios, options = {}) {
  if (!result || result.kind !== 'success' || result.error) return [];
  const list = orderedScenarios(Array.isArray(scenarios) ? scenarios : [], options && options.order);
  const rates = options && options.rates && typeof options.rates === 'object' ? options.rates : {};
  const speakers = options && options.speakers && typeof options.speakers === 'object' ? options.speakers : {};
  const nameLength = nameLengthOf(options && options.nameLength);
  const segments = [];
  // Подсказку настраивают под свой порядок работы: сначала номера из настроек,
  // при равных — порядок списка, а без номеров — просто порядок списка.
  for (const scenario of list) {
    const segment = segmentFor(scenario, result, nameLength);
    if (!segment) continue;
    const rate = clampRate(rates[scenario]);
    // Голос — как скорость: своя пометка на сегмент, пусто — голос воркера.
    const speaker = clampSpeaker(speakers[scenario]);
    if (rate && Math.abs(rate - 1) > 0.001) segment.rate = rate;
    if (speaker) segment.speaker = speaker;
    segments.push(segment);
  }
  return segments;
}

/**
 * Порядок произнесения: номера из настроек, при равных — как в списке.
 * Без номеров (`order` пуст) список берётся как есть — старые настройки звучат по-прежнему.
 */
function orderedScenarios(list, order) {
  const map = order && typeof order === 'object' ? order : null;
  if (!map || Object.keys(map).length === 0) return list.slice();
  const position = (name) => {
    const value = Number(map[name]);
    return Number.isFinite(value) && value > 0 ? value : Number.MAX_SAFE_INTEGER;
  };
  return list
    .map((name, index) => ({ name, index, at: position(name) }))
    .sort((left, right) => left.at - right.at || left.index - right.index)
    .map((item) => item.name);
}

/** Один сценарий → один сегмент (или ничего, если данных нет). */
function segmentFor(scenario, result, nameLength) {
  // Код товара МойСклад — тот, что напечатан на этикетке; читается по группам цифр.
  if (scenario === 'code') {
    const digits = String(result.code == null ? '' : result.code).replace(/[^0-9]/g, '');
    return digits ? { mode: 'g', text: digits } : null;
  }
  // Название — только первые N символов: полное название на слух не воспринимается.
  if (scenario === 'name') {
    const text = namePart(result.name, nameLength);
    return text ? { mode: 'r', text } : null;
  }
  if (scenario === 'stock') {
    // Нет данных об остатке — молчим: «0» в наушнике означает «пусто на складе», а не «неизвестно».
    if (result.stockLeft === null || result.stockLeft === undefined) return null;
    const stock = spokenNumber(result.stockLeft);
    return stock ? { mode: 'n', text: stock } : null;
  }
  // Маркер сверки по наличию: текст из настроек, по умолчанию БРАВО / СИГМА / ОШИБКА БРАВО.
  if (scenario === 'mark') {
    return result.buhMark ? { mode: 'r', text: String(result.buhMark) } : null;
  }
  return null;
}

/** Длина названия из настроек: 0 — не произносить, иначе 1…80 символов. */
function nameLengthOf(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_NAME_LENGTH;
  return Math.max(0, Math.min(NAME_MAX_LENGTH, Math.trunc(number)));
}

/** Первые N символов названия; слово посреди не рвём, если можно отрезать по пробелу. */
function namePart(name, length) {
  const text = String(name == null ? '' : name)
    .replace(/\s+/g, ' ')
    .trim();
  const limit = nameLengthOf(length);
  if (!text || !limit) return '';
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const rest = text.slice(limit);
  // Если обрез пришёлся на середину слова — отступаем к последнему пробелу.
  if (/^[^\s]/.test(rest)) {
    const space = cut.lastIndexOf(' ');
    if (space > 0) return cut.slice(0, space).trim();
  }
  return cut.trim();
}

/** Тот же набор, но текстом — для экрана и для отладочных тестов. */
function buildSpeech(result, scenarios, options = {}) {
  return buildSegments(result, scenarios, options)
    .map((segment) => segment.text)
    .join(' ');
}

/** Ищет python рядом с моделью: portable-python, venv или системный `python`. */
function findPython(baseDir, exists) {
  const candidates = [
    path.join(baseDir, 'sileroTTS', 'python', 'python.exe'),
    path.join(baseDir, 'sileroTTS', 'python.exe'),
    path.join(baseDir, 'sileroTTS', 'venv', 'Scripts', 'python.exe'),
    path.join(baseDir, 'sileroTTS', '.venv', 'Scripts', 'python.exe'),
  ];
  return candidates.find((file) => exists(file)) || 'python';
}

/** Путь из настроек: абсолютный — как есть, относительный — от папки EXE. */
function resolveFrom(baseDir, value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (path.isAbsolute(raw)) return raw;
  // «python» без пути — это команда из PATH, а не файл рядом с EXE.
  if (!/[\\/]/.test(raw) && !/\.(exe|pt)$/i.test(raw)) return raw;
  return path.resolve(baseDir, raw);
}

/** Скрипт воркера: внутри asar python его не прочитает, поэтому берём распакованную копию. */
function defaultScriptPath() {
  return path.join(__dirname, '..', 'tts', 'tts_worker.py').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

class VoiceHints {
  /**
   * @param {object} options
   * @param {string} options.baseDir папка EXE (там лежит `sileroTTS`)
   * @param {Voice} [options.voice]
   * @param {Function} [options.exists]
   */
  constructor(options = {}) {
    this.baseDir = options.baseDir || process.cwd();
    this.exists = options.exists || ((file) => fs.existsSync(file));
    this.voice = options.voice || new Voice({ scriptPath: options.scriptPath || defaultScriptPath(), exists: this.exists });
    this.scenarios = [];
    this.phraseOptions = { nameLength: DEFAULT_NAME_LENGTH, rates: {}, order: {}, speakers: {} };
    this.config = { python: '', model: '', speaker: '' };
    this.signature = '';
  }

  /** Конфигурация воркера по настройкам. */
  configFor(settings) {
    const model =
      resolveFrom(this.baseDir, settings.voiceModel) || path.join(this.baseDir, 'sileroTTS', 'model', 'v5_ru.pt');
    const python = resolveFrom(this.baseDir, settings.voicePython) || findPython(this.baseDir, this.exists);
    return { python, model, speaker: String(settings.voiceSpeaker || '').trim() };
  }

  /**
   * Применяет настройки: при выключении — останавливает воркер, при включении или смене
   * python/модели/голоса — перезапускает и сразу прогревает (первая загрузка модели долгая).
   */
  apply(settings) {
    this.scenarios = Array.isArray(settings.voiceScenarios) ? settings.voiceScenarios.slice() : [];
    // Длина названия и скорости не требуют перезапуска воркера: они уходят в протокол
    // вместе с каждой фразой, поэтому применяются сразу же.
    this.phraseOptions = {
      nameLength: settings.voiceNameLength,
      rates: settings.voiceRates && typeof settings.voiceRates === 'object' ? { ...settings.voiceRates } : {},
      order: settings.voiceOrder && typeof settings.voiceOrder === 'object' ? { ...settings.voiceOrder } : {},
      speakers: settings.voiceSpeakers && typeof settings.voiceSpeakers === 'object' ? { ...settings.voiceSpeakers } : {},
    };
    const enabled = this.scenarios.length > 0;
    const config = this.configFor(settings);
    const signature = enabled ? JSON.stringify(config) : '';
    // Та же конфигурация и воркер исправен — ничего не делаем; после ошибки (не было модели)
    // повторное сохранение настроек пробует запустить заново.
    if (signature === this.signature && !this.voice.disabled) return this.status();
    this.signature = signature;
    this.config = config;
    this.voice.stop();
    this.voice.reset();
    if (enabled) this.voice.warmup(config);
    return this.status();
  }

  get enabled() {
    return this.scenarios.length > 0;
  }

  /** Фраза для результата скана с учётом включённых сценариев. */
  speechFor(result) {
    return this.enabled ? buildSpeech(result, this.scenarios, this.phraseOptions) : '';
  }

  /** Сегменты фразы: режим чтения цифр + текст (см. `buildSegments`). */
  segmentsFor(result) {
    return this.enabled ? buildSegments(result, this.scenarios, this.phraseOptions) : [];
  }

  /** @param {string|Array<{mode: string, text: string}>} input */
  say(input) {
    if (!this.enabled) return false;
    return this.voice.speak(input, this.config);
  }

  /** Оборвать текущую реплику: пришёл новый код, старую фразу не договариваем. */
  cancel() {
    return this.voice.cancel();
  }

  status() {
    return { enabled: this.enabled, scenarios: this.scenarios.slice(), ...this.voice.status(), model: this.config.model };
  }

  stop() {
    this.voice.stop();
  }
}

module.exports = {
  VoiceHints,
  buildSpeech,
  buildSegments,
  orderedScenarios,
  namePart,
  nameLengthOf,
  DEFAULT_NAME_LENGTH,
  spokenNumber,
  findPython,
  resolveFrom,
  defaultScriptPath,
};
