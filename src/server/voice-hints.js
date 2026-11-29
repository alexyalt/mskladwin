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
 * Сценарии (settings.voiceScenarios), произносятся в этом же порядке:
 * - `code`  — «Код товара»: код МойСклад (он напечатан на этикетке) по группам цифр:
 *   `6408` → «шестьдесят четыре ноль восемь». Артикул БП не озвучивается — префикс
 *   одинаков у всех позиций и на каждом скане съедал бы время;
 * - `stock` — «Озвучка остатка»: `{остаток на исходном складе}`;
 * - `buh`   — «Озвучка БУХ»: `{остаток} БУХ {buh_left}`, только если код найден
 *   в CSV сверки (если buh_left = 0 — «10 БУХ 0»). Если кода нет — остаётся `stock`;
 * - `mark`  — «Сверка с БУ по наличию»: `БРАВО` / `СИГМА` / `ОШИБКА БРАВО`
 *   (см. `buh-check.js`), озвучивается как есть.
 *
 * Режим чтения цифр задаётся сегментом и исполняется воркером: `n` — числом,
 * `d` — по цифрам, `g` — по группам, `r` — как есть.
 */

const fs = require('node:fs');
const path = require('node:path');

const { Voice } = require('./voice');
const { formatQuantity } = require('./format');

/** Число для произнесения: воркер сам переводит цифры в слова, минус проговариваем явно. */
function spokenNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  const text = formatQuantity(Math.abs(number));
  return number < 0 ? `минус ${text}` : text;
}

/**
 * Сегменты фразы для успешного скана: режим чтения цифр + текст.
 * @param {object} result `session.result` со `code`, `stockLeft`, `buhLeft`, `buhMark`
 * @param {string[]} scenarios включённые сценарии (`code`, `stock`, `buh`, `mark`)
 * @returns {Array<{mode: string, text: string}>}
 */
function buildSegments(result, scenarios) {
  if (!result || result.kind !== 'success' || result.error) return [];
  const list = Array.isArray(scenarios) ? scenarios : [];
  const segments = [];
  const stock = spokenNumber(result.stockLeft);
  const hasBuh =
    result.buhLeft !== null && result.buhLeft !== undefined && Number.isFinite(Number(result.buhLeft));

  // Код товара МойСклад — тот, что напечатан на этикетке; читается по группам.
  if (list.includes('code')) {
    const digits = String(result.code == null ? '' : result.code).replace(/[^0-9]/g, '');
    if (digits) segments.push({ mode: 'g', text: digits });
  }
  // «10 БУХ 8» — количество по учёту; если его в таблице нет, остаётся просто остаток.
  if (list.includes('buh') && hasBuh && stock) {
    segments.push({ mode: 'n', text: `${stock} БУХ ${spokenNumber(result.buhLeft)}` });
  } else if (list.includes('stock') && stock) {
    segments.push({ mode: 'n', text: stock });
  }
  // Маркер сверки по наличию: БРАВО / СИГМА / ОШИБКА БРАВО.
  if (list.includes('mark') && result.buhMark) {
    segments.push({ mode: 'r', text: String(result.buhMark) });
  }
  return segments;
}

/** Тот же набор, но текстом — для экрана и для отладочных тестов. */
function buildSpeech(result, scenarios) {
  return buildSegments(result, scenarios)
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
    return this.enabled ? buildSpeech(result, this.scenarios) : '';
  }

  /** Сегменты фразы: режим чтения цифр + текст (см. `buildSegments`). */
  segmentsFor(result) {
    return this.enabled ? buildSegments(result, this.scenarios) : [];
  }

  /** @param {string|Array<{mode: string, text: string}>} input */
  say(input) {
    if (!this.enabled) return false;
    return this.voice.speak(input, this.config);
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
  spokenNumber,
  findPython,
  resolveFrom,
  defaultScriptPath,
};
