'use strict';

/**
 * Голосовые подсказки — отдельный модуль, намеренно не связанный с логикой сканирования.
 *
 * Синтез речи живёт в python-скрипте (`src/tts/tts_worker.py`), потому что Silero TTS
 * — это torch и его окружение, которое пользователь ставит один раз рядом с EXE.
 * Node-сторона умеет ровно три вещи: запустить воркер, отдать ему строку текста и
 * остановить при выходе.
 *
 * Воркер запускается лениво (первая фраза) и живёт в фоне до закрытия приложения:
 * первая загрузка модели занимает несколько секунд, и повторный запуск на каждую
 * фразу был бы недопустим. В отличие от примера-скрипта, пустая строка не является
 * командой выхода — она просто пропускается.
 *
 * Числа в текст переводит сам воркер (`num2words`), поэтому сюда можно передавать
 * уже готовую строку. Произносится только то, что пришло в сегментах.
 *
 * У каждого сегмента своя скорость и свой голос: `g@1.2~aidar:6408`. Голос сегмента
 * перекрывает голос воркера (`--speaker`), поэтому первая фраза может звучать мужским
 * голосом, а продолжение — женским. Прерывание чужой фразы — забота воркера: он
 * обрывает звук по новой строке (см. `src/tts/tts_worker.py`).
 *
 * Все ошибки здесь не критичны: нет python, нет модели, нет аудиоустройства —
 * сканирование продолжает работать, причина остаётся в `status()`.
 */

const fs = require('node:fs');
const { spawn } = require('node:child_process');

const DEFAULT_SPEAKER = 'baya';
/** Ограничение на длину фразы: подсказка — это несколько слов, а не абзац. */
const MAX_TEXT = 300;
/** Режимы чтения цифр воркера: n — числом, d — по цифрам, g — по группам, r — как есть. */
const VOICE_MODES = Object.freeze(['n', 'd', 'g', 'r']);
/** Разделитель сегментов одной реплики (воркер произносит их подряд). */
const SEGMENT_SEPARATOR = '|';
/** Допустимое имя голоса Silero в префиксе сегмента: буквы, цифры, дефис, подчёркивание. */
const SPEAKER_RE = /^[A-Za-z0-9_-]{1,24}$/;
/** Границы скорости речи: 0.5 — вдвое медленнее, 2.0 — вдвое быстрее. */
const RATE_MIN = 0.5;
const RATE_MAX = 2.0;
/** Сколько последних строк stderr воркера держим для диагностики. */
const STDERR_TAIL = 6;
/**
 * Команда воркеру: оборвать текущую реплику и не доигрывать её.
 * Нужна, когда новый код отсканирован, но сказать по нему нечего (товар не найден,
 * озвучка выключена) — иначе старое длинное название договаривается до конца.
 */
const STOP_COMMAND = '__stop__';

/** Текст в одну строку: переводы строк ломают построчный протокол stdin. */
function cleanText(text) {
  return String(text == null ? '' : text)
    .replace(/[\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT);
}

/** Скорость речи из настроек: число 0.5…2.0, иначе null (значит «как обычно»). */
function clampRate(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  const clamped = Math.min(RATE_MAX, Math.max(RATE_MIN, number));
  return Math.round(clamped * 100) / 100;
}

/** Голос из настроек: имя silero-спикера, иначе пустая строка («голос воркера»). */
function clampSpeaker(value) {
  const text = String(value == null ? '' : value).trim();
  return SPEAKER_RE.test(text) ? text : '';
}

/**
 * Сегмент фразы → часть строки протокола: `g:6408`, `g@1.2:6408`, `g@1.2~aidar:6408`, `n:10`.
 * @param {string|{mode?: string, text?: string, rate?: number}} segment
 * @returns {string}
 */
function segmentText(segment) {
  if (segment && typeof segment === 'object') {
    const mode = VOICE_MODES.includes(segment.mode) ? segment.mode : 'n';
    // «|» внутри текста сломал бы разбор — заменяем пробелом.
    const text = cleanText(segment.text).replace(/\|/g, ' ');
    if (!text) return '';
    const rate = clampRate(segment.rate);
    // Скорость и голос — на каждый сегмент свои: `g@1.2~aidar:6408`. Без пометок — 1.0
    // и голос воркера, и режим n в этом случае пишется без префикса, как раньше
    // (совместимость протокола).
    const speaker = clampSpeaker(segment.speaker);
    const prefix = `${mode}${rate && Math.abs(rate - 1) > 0.001 ? `@${rate}` : ''}${speaker ? `~${speaker}` : ''}`;
    if (prefix === mode) return mode === 'n' ? text : `${mode}:${text}`;
    return `${prefix}:${text}`;
  }
  return cleanText(segment).replace(/\|/g, ' ');
}

/**
 * Фраза → готовая строка протокола. Массив сегментов склеивается через «|»,
 * чтобы воркер прочитал всю реплику одной строкой и произнёс её целиком.
 * @param {string|Array<string|{mode?: string, text?: string}>} input
 * @returns {string}
 */
function buildPayload(input) {
  const list = Array.isArray(input) ? input : [input];
  return list.map(segmentText).filter(Boolean).join(SEGMENT_SEPARATOR);
}


class Voice {
  /**
   * @param {object} [options]
   * @param {string} [options.scriptPath] путь к `tts_worker.py`
   * @param {Function} [options.spawn] подменяется в тестах
   * @param {(file: string) => boolean} [options.exists]
   * @param {Function} [options.log]
   */
  constructor(options = {}) {
    this.scriptPath = options.scriptPath || '';
    this.spawnImpl = options.spawn || spawn;
    this.exists = options.exists || ((file) => fs.existsSync(file));
    this.log = options.log || ((...args) => console.log('[voice]', ...args));
    this.child = null;
    this.disabled = false;
    this.lastError = '';
    this.spoken = 0;
    this.stderrTail = [];
  }

  /**
   * Озвучить фразу. Не блокирует вызывающий код и никогда не бросает.
   * Новая фраза обрывает ту, что звучит сейчас: воркер останавливает
   * воспроизведение и берёт свежую строку (устаревшие отбрасываются).
   * @param {string|Array<string|{mode?: string, text?: string}>} input строка
   *   протокола или набор сегментов: `{mode: 'g', text: '6408'}`
   * @param {{python?: string, model?: string, speaker?: string}} [config]
   * @returns {boolean} принята ли фраза воркеру
   */
  speak(input, config = {}) {
    const payload = buildPayload(input);
    if (!payload) return false;
    const child = this._ensure(config);
    if (!child) return false;
    try {
      child.stdin.write(`${payload}\n`);
      this.spoken += 1;
      return true;
    } catch (error) {
      this._disable(`не удалось передать текст: ${error.message}`);
      return false;
    }
  }

  /** Запускает воркер, если он ещё не запущен. Возвращает процесс или `null`. */
  /** Запускает воркер заранее и просит его «прогреться» (без звука). */
  warmup(config = {}) {
    const child = this._ensure(config);
    if (!child) return false;
    try {
      child.stdin.write('__warmup__\n');
      return true;
    } catch (error) {
      this._disable(`не удалось передать текст: ${error.message}`);
      return false;
    }
  }

  _ensure(config) {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
    if (this.disabled) return null;

    const script = this.scriptPath;
    if (!script || !this.exists(script)) {
      this._disable(`скрипт озвучки не найден: ${script || '(путь не задан)'}`);
      return null;
    }
    const model = String(config.model || '').trim();
    if (!model) {
      this._disable('не задан путь к модели Silero TTS');
      return null;
    }
    if (!this.exists(model)) {
      this._disable(`модель Silero TTS не найдена: ${model}`);
      return null;
    }

    const python = String(config.python || '').trim() || 'python';
    const speaker = String(config.speaker || '').trim() || DEFAULT_SPEAKER;
    let child;
    try {
      child = this.spawnImpl(python, [script, '--model', model, '--speaker', speaker], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      });
    } catch (error) {
      this._disable(`не удалось запустить python: ${error.message}`);
      return null;
    }

    child.on('error', (error) => {
      this._disable(`python ${python}: ${error.message}`);
    });
    if (child.stdin && typeof child.stdin.on === 'function') {
      // EPIPE после падения воркера не должен ронять приложение.
      child.stdin.on('error', (error) => this.log(`stdin: ${error.message}`));
    }
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        const line = String(chunk).trim();
        if (line) this.log(line);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        for (const line of String(chunk).split(/\r?\n/)) {
          const text = line.trim();
          if (!text) continue;
          this.stderrTail.push(text);
          if (this.stderrTail.length > STDERR_TAIL) this.stderrTail.shift();
          this.log(text);
        }
      });
    }
    child.on('exit', (code) => {
      if (this.child === child) this.child = null;
      if (code !== 0 && code !== null) {
        const tail = this.stderrTail.length ? `: ${this.stderrTail[this.stderrTail.length - 1]}` : '';
        this.lastError = `воркер завершился с кодом ${code}${tail}`;
        this.log(this.lastError);
      }
    });
    // Старый воркер мог остаться после смены настроек — второй процесс не нужен.
    this.child = child;
    this.lastError = '';
    return child;
  }

  _disable(reason) {
    this.disabled = true;
    this.lastError = reason;
    this.child = null;
    console.error(`[voice] ${reason}`);
  }

  /**
   * Обрывает текущую реплику, не убивая воркер: пришёл новый код — старое название
   * договаривать не нужно, даже если у нового кода озвучивать нечего.
   * @returns {boolean} передана ли команда
   */
  cancel() {
    const child = this.child;
    if (!child || child.exitCode !== null || this.disabled) return false;
    try {
      child.stdin.write(`${STOP_COMMAND}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** Остановка при выходе приложения. Между фразами воркер никто не гасит. */
  stop() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    } catch {
      // stdin мог уже закрыться вместе с процессом
    }
    try {
      child.kill();
    } catch {
      // процесс уже завершён
    }
  }

  /** Сбросить флаг «сломано»: настройки могли поправить. */
  reset() {
    this.disabled = false;
    this.lastError = '';
    this.stderrTail = [];
  }

  status() {
    return {
      running: Boolean(this.child && this.child.exitCode === null),
      spoken: this.spoken,
      error: this.lastError,
      script: this.scriptPath,
    };
  }
}

module.exports = {
  Voice,
  cleanText,
  segmentText,
  buildPayload,
  DEFAULT_SPEAKER,
  MAX_TEXT,
  SEGMENT_SEPARATOR,
  STOP_COMMAND,
  VOICE_MODES,
  RATE_MIN,
  RATE_MAX,
  SPEAKER_RE,
  clampRate,
  clampSpeaker,
};
