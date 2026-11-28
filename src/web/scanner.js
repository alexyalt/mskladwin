/*
 * Логика ввода со сканера штрихкодов (эмуляция клавиатуры) и с клавиатуры.
 *
 * Правила:
 *  - код + Enter            → отправка, количество из поля «Кол-во» (пусто = 1 шт.);
 *  - код + Tab              → фокус на поле количества (значение выделяется);
 *  - количество + Enter     → отправка кода с этим количеством, поля очищаются,
 *                             фокус возвращается на поле кода;
 *  - суффиксы сканера Tab+Enter / Enter+Tab / CR+LF обрабатываются сами собой:
 *    Enter на пустом количестве = 1 шт., Tab в пустом поле кода не уводит фокус;
 *  - если ждём количество, а сканер «впечатал» новый штрихкод в поле количества
 *    (быстрая серия символов), предыдущий код уходит с 1 шт., а новый обрабатывается
 *    как обычный скан — ни один скан не теряется;
 *  - нажатия вне полей ввода (фокус на журнале, кнопке) перехватываются и
 *    направляются в поле кода;
 *  - Esc в поле количества — назад к коду, Esc в поле кода — очистка.
 *
 * Модуль не знает про DOM-разметку: работает с объектами-полями `{value, focus(), select()}`,
 * поэтому тестируется в Node (`test/scanner.test.js`). В браузере — `window.MskladScanner`.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MskladScanner = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** Средний интервал между символами, быстрее которого ввод считается сканером, мс. */
  var BURST_INTERVAL_MS = 35;
  /** Минимальная длина серии, чтобы считать её сканом (ручной ввод «12» — не скан). */
  var BURST_MIN_LENGTH = 4;

  function isPrintable(event) {
    return (
      typeof event.key === 'string' &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    );
  }

  /** Количество: пусто → 1; число > 0, запятая как десятичный разделитель. */
  function parseQuantity(text) {
    var raw = String(text == null ? '' : text).trim();
    if (raw === '') return 1;
    var normalized = raw.replace(',', '.');
    if (!/^\d+(\.\d+)?$|^\.\d+$/.test(normalized)) return null;
    var value = Number(normalized);
    if (!isFinite(value) || value <= 0) return null;
    return value;
  }

  /** Учёт скорости набора в одном поле: отличает сканер от человека. */
  function Typing() {
    this.times = [];
  }
  Typing.prototype.reset = function () {
    this.times = [];
  };
  Typing.prototype.push = function (t) {
    this.times.push(t);
  };
  Typing.prototype.isBurst = function (length) {
    var n = this.times.length;
    if (n < BURST_MIN_LENGTH || length < BURST_MIN_LENGTH) return false;
    var span = this.times[n - 1] - this.times[0];
    return span / (n - 1) <= BURST_INTERVAL_MS;
  };

  /**
   * @param {object} options
   * @param {{value: string, focus: Function, select?: Function}} options.code
   * @param {{value: string, focus: Function, select?: Function}} options.qty
   * @param {(code: string, quantity: string, meta: object) => void} options.onSubmit
   * @param {(message: string) => void} [options.onError]
   * @param {(code: string) => boolean} [options.accept] фильтр сканов (режим «только внутренние»)
   * @param {() => number} [options.now]
   */
  function ScannerController(options) {
    this.code = options.code;
    this.qty = options.qty;
    this.onSubmit = options.onSubmit;
    this.onError = options.onError || function () {};
    this.accept = options.accept || function () {
      return true;
    };
    this.now =
      options.now ||
      function () {
        return Date.now();
      };
    this.codeTyping = new Typing();
    this.qtyTyping = new Typing();
    this.enabled = true;
  }

  ScannerController.prototype.focusCode = function () {
    this.code.focus();
  };

  ScannerController.prototype.focusQty = function () {
    this.qty.focus();
    if (this.qty.select) this.qty.select();
  };

  ScannerController.prototype.clear = function () {
    this.code.value = '';
    this.qty.value = '';
    this.codeTyping.reset();
    this.qtyTyping.reset();
  };

  /** Отправка и сброс полей. `scanned` — код пришёл серией со сканера. */
  ScannerController.prototype.emit = function (code, quantity, scanned) {
    var trimmed = String(code || '').trim();
    if (!trimmed) return false;
    if (scanned && !this.accept(trimmed)) {
      this.onError('Штрихкод «' + trimmed + '» пропущен: включён режим «только внутренние штрихкоды»');
      return false;
    }
    if (parseQuantity(quantity) === null) {
      this.onError('Некорректное количество: нужно число больше нуля');
      return false;
    }
    this.onSubmit(trimmed, String(quantity == null ? '' : quantity).trim(), { scanned: !!scanned });
    return true;
  };

  /**
   * Обработчик keydown поля кода или количества.
   * @param {'code'|'qty'} field
   * @param {KeyboardEvent|object} event
   */
  ScannerController.prototype.keydown = function (field, event) {
    if (!this.enabled) return;
    var t = this.now();
    var key = event.key;

    if (isPrintable(event)) {
      var typing = field === 'code' ? this.codeTyping : this.qtyTyping;
      var current = field === 'code' ? this.code.value : this.qty.value;
      if (current === '') typing.reset();
      typing.push(t);
      return;
    }

    if (key === 'Escape') {
      if (field === 'qty') {
        this.qty.value = '';
        this.qtyTyping.reset();
        this.focusCode();
      } else {
        this.clear();
      }
      prevent(event);
      return;
    }

    if (key !== 'Enter' && key !== 'Tab') return;
    if (key === 'Tab' && event.shiftKey) return; // Shift+Tab — обычная навигация

    if (field === 'code') this.codeKey(key, event);
    else this.qtyKey(key, event);
  };

  ScannerController.prototype.codeKey = function (key, event) {
    prevent(event);
    var code = this.code.value.trim();
    if (!code) {
      // Хвост суффикса сканера (Enter+Tab) или случайное нажатие — фокус остаётся.
      this.codeTyping.reset();
      return;
    }
    var scanned = this.codeTyping.isBurst(code.length);
    if (key === 'Tab') {
      if (scanned && !this.accept(code)) {
        this.emit(code, '1', true); // покажет ошибку фильтра
        this.clear();
        return;
      }
      this.focusQty();
      return;
    }
    var quantity = this.qty.value;
    this.emit(code, quantity, scanned);
    this.clear();
    this.focusCode();
  };

  ScannerController.prototype.qtyKey = function (key, event) {
    prevent(event);
    var code = this.code.value.trim();
    var text = this.qty.value.trim();

    // Новый штрихкод впечатан в поле количества (серия со скоростью сканера — человек
    // количество так быстро не набирает, а штрихкод EAN-13 сам по себе «валидное число»):
    // прошлый код уходит с 1 шт., новый обрабатывается как обычный скан.
    if (text && this.qtyTyping.isBurst(text.length)) {
      if (code) this.emit(code, '', this.codeTyping.isBurst(code.length));
      this.code.value = text;
      this.qty.value = '';
      this.codeTyping.times = this.qtyTyping.times.slice();
      this.qtyTyping.reset();
      if (key === 'Tab') {
        this.focusQty();
        return;
      }
      this.emit(text, '', true);
      this.clear();
      this.focusCode();
      return;
    }

    if (!code) {
      this.focusCode();
      return;
    }
    if (key === 'Tab') {
      // Tab в поле количества — подтверждение, как и Enter (часть сканеров шлёт Tab).
      if (!text) return;
    }
    if (parseQuantity(text) === null) {
      this.onError('Некорректное количество: нужно число больше нуля');
      if (this.qty.select) this.qty.select();
      return;
    }
    if (this.emit(code, text, this.codeTyping.isBurst(code.length))) {
      this.clear();
      this.focusCode();
    }
  };

  /**
   * Нажатие вне полей ввода. Печатный символ уходит в поле кода, Enter/Tab
   * игнорируются. Возвращает true, если событие перехвачено.
   */
  ScannerController.prototype.stray = function (event) {
    if (!this.enabled || !isPrintable(event)) return false;
    prevent(event);
    if (this.code.value === '') this.codeTyping.reset();
    this.codeTyping.push(this.now());
    this.code.value += event.key;
    this.focusCode();
    return true;
  };

  function prevent(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
  }

  /** Подключение к DOM: поля input + перехват нажатий вне полей. */
  function attach(options) {
    var controller = new ScannerController(options);
    var doc = options.document || (typeof document !== 'undefined' ? document : null);
    options.code.addEventListener('keydown', function (e) {
      controller.keydown('code', e);
    });
    options.qty.addEventListener('keydown', function (e) {
      controller.keydown('qty', e);
    });
    if (doc && options.isActive) {
      doc.addEventListener('keydown', function (e) {
        if (!options.isActive()) return;
        var target = e.target;
        var tag = target && target.tagName ? target.tagName.toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
        if (target && target.isContentEditable) return;
        if (doc.querySelector && doc.querySelector('dialog[open]')) return;
        controller.stray(e);
      });
    }
    return controller;
  }

  return {
    ScannerController: ScannerController,
    attach: attach,
    parseQuantity: parseQuantity,
    BURST_INTERVAL_MS: BURST_INTERVAL_MS,
    BURST_MIN_LENGTH: BURST_MIN_LENGTH,
  };
});
