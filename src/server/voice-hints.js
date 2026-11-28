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
 * Сценарии (settings.voiceScenarios):
 * - `stock` — «Озвучка остатка»: `{остаток на исходном складе}`;
 * - `buh`   — «Озвучка БУХ»: `{остаток на исходном складе} БУХ {buh_left}`, только если код
 *   найден в CSV сверки (если buh_left = 0 — «10 БУХ 0»). Если код не найден — ничего
 *   (или просто остаток, когда включён и сценарий `stock`).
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
 * Фраза для успешного скана или '' (ничего не говорить).
 * @param {object} result `session.result` со `stockLeft` и `buhLeft`
 * @param {string[]} scenarios включённые сценарии
 */
function buildSpeech(result, scenarios) {
  if (!result || result.kind !== 'success' || result.error) return '';
  const list = Array.isArray(scenarios) ? scenarios : [];
  const stock = spokenNumber(result.stockLeft);
  const hasBuh = result.buhLeft !== null && result.buhLeft !== undefined && Number.isFinite(Number(result.buhLeft));
  if (list.includes('buh') && hasBuh && stock) return `${stock} БУХ ${spokenNumber(result.buhLeft)}`;
  if (list.includes('stock') && stock) return stock;
  return '';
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

  say(text) {
    if (!this.enabled) return false;
    return this.voice.speak(text, this.config);
  }

  status() {
    return { enabled: this.enabled, scenarios: this.scenarios.slice(), ...this.voice.status(), model: this.config.model };
  }

  stop() {
    this.voice.stop();
  }
}

module.exports = { VoiceHints, buildSpeech, spokenNumber, findPython, resolveFrom, defaultScriptPath };
