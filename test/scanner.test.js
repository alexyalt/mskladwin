'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ScannerController, parseQuantity } = require('../src/web/scanner');

/** Поле ввода без DOM. */
function field(name, log) {
  return {
    name,
    value: '',
    focus() {
      log.focus = name;
    },
    select() {
      log.selected = name;
    },
  };
}

function setup(options = {}) {
  const log = { focus: 'code', submits: [], errors: [] };
  let clock = 1000;
  const code = field('code', log);
  const qty = field('qty', log);
  const controller = new ScannerController({
    code,
    qty,
    onSubmit: (c, q, meta) => log.submits.push({ code: c, qty: q, scanned: meta.scanned }),
    onError: (m) => log.errors.push(m),
    accept: options.accept,
    now: () => clock,
  });
  const input = (name) => (name === 'code' ? code : qty);
  const env = {
    log,
    code,
    qty,
    controller,
    /** Набор текста в поле, `interval` мс между символами (сканер ~5 мс, человек ~150 мс). */
    type(name, text, interval) {
      for (const ch of text) {
        clock += interval;
        const event = { key: ch, preventDefault() {} };
        controller.keydown(name, event);
        input(name).value += ch;
      }
    },
    press(name, key, extra = {}) {
      clock += 5;
      let prevented = false;
      controller.keydown(name, { key, preventDefault: () => (prevented = true), ...extra });
      return prevented;
    },
    scan(text, suffix = 'Enter') {
      env.type(log.focus, text, 5);
      for (const key of [].concat(suffix)) env.press(log.focus, key);
    },
    wait(ms) {
      clock += ms;
    },
  };
  return env;
}

test('код + Enter → 1 шт., поля очищены, фокус на коде', () => {
  const t = setup();
  t.scan('4600000000017');
  assert.deepEqual(t.log.submits, [{ code: '4600000000017', qty: '', scanned: true }]);
  assert.equal(t.code.value, '');
  assert.equal(t.qty.value, '');
  assert.equal(t.log.focus, 'code');
});

test('код + Tab → фокус на количестве; число + Enter → отправка с количеством', () => {
  const t = setup();
  t.scan('4600000000017', 'Tab');
  assert.equal(t.log.submits.length, 0);
  assert.equal(t.log.focus, 'qty');
  assert.equal(t.log.selected, 'qty');
  t.type('qty', '12', 150);
  t.press('qty', 'Enter');
  assert.deepEqual(t.log.submits, [{ code: '4600000000017', qty: '12', scanned: true }]);
  assert.equal(t.log.focus, 'code');
  assert.equal(t.code.value, '');
});

test('дробное количество с запятой', () => {
  const t = setup();
  t.type('code', '00012', 150);
  t.press('code', 'Tab');
  t.type('qty', '2,5', 150);
  t.press('qty', 'Enter');
  assert.deepEqual(t.log.submits, [{ code: '00012', qty: '2,5', scanned: false }]);
});

test('ручной ввод кода не считается сканом', () => {
  const t = setup();
  t.type('code', 'A-100', 150);
  t.press('code', 'Enter');
  assert.equal(t.log.submits[0].scanned, false);
});

test('суффикс сканера Tab+Enter: Enter на пустом количестве = 1 шт.', () => {
  const t = setup();
  t.scan('4600000000017', ['Tab', 'Enter']);
  assert.deepEqual(t.log.submits, [{ code: '4600000000017', qty: '', scanned: true }]);
  assert.equal(t.log.focus, 'code');
});

test('суффикс сканера Enter+Tab: лишний Tab в пустом поле не уводит фокус', () => {
  const t = setup();
  t.scan('4600000000017', ['Enter', 'Tab']);
  assert.equal(t.log.submits.length, 1);
  assert.equal(t.log.focus, 'code');
  t.scan('4600000000024', ['Enter', 'Tab']);
  assert.equal(t.log.submits.length, 2);
  assert.equal(t.log.submits[1].code, '4600000000024');
});

test('Enter/Tab по умолчанию браузера подавляются (нет ухода фокуса и отправки формы)', () => {
  const t = setup();
  t.type('code', '123', 150);
  assert.equal(t.press('code', 'Tab'), true);
  assert.equal(t.press('qty', 'Enter'), true);
});

test('Shift+Tab не перехватывается', () => {
  const t = setup();
  t.type('code', '123', 150);
  assert.equal(t.press('code', 'Tab', { shiftKey: true }), false);
  assert.equal(t.log.submits.length, 0);
});

test('ждём количество, а пришёл новый скан: оба кода отправлены по 1 шт.', () => {
  const t = setup();
  t.scan('4600000000017', 'Tab');
  assert.equal(t.log.focus, 'qty');
  t.wait(2000);
  t.scan('4600000000024', 'Enter'); // впечатан в поле количества
  assert.deepEqual(
    t.log.submits.map((s) => [s.code, s.qty]),
    [
      ['4600000000017', ''],
      ['4600000000024', ''],
    ],
  );
  assert.equal(t.log.focus, 'code');
  assert.equal(t.qty.value, '');
});

test('ждём количество, новый скан с суффиксом Tab: прошлый уходит, новый ждёт количество', () => {
  const t = setup();
  t.scan('4600000000017', 'Tab');
  t.wait(2000);
  t.scan('4600000000024', 'Tab');
  assert.deepEqual(t.log.submits.map((s) => s.code), ['4600000000017']);
  assert.equal(t.code.value, '4600000000024');
  assert.equal(t.log.focus, 'qty');
  t.type('qty', '3', 150);
  t.press('qty', 'Enter');
  assert.deepEqual(t.log.submits[1], { code: '4600000000024', qty: '3', scanned: true });
});

test('некорректное количество: ошибка, ничего не отправлено, фокус остаётся', () => {
  const t = setup();
  t.type('code', '123', 150);
  t.press('code', 'Tab');
  t.type('qty', '0', 150);
  t.press('qty', 'Enter');
  assert.equal(t.log.submits.length, 0);
  assert.equal(t.log.errors.length, 1);
  assert.equal(t.code.value, '123');
});

test('Enter в коде при заполненном количестве — отправка с этим количеством', () => {
  const t = setup();
  t.qty.value = '5';
  t.type('code', '123', 150);
  t.press('code', 'Enter');
  assert.deepEqual(t.log.submits, [{ code: '123', qty: '5', scanned: false }]);
});

test('Esc: из количества — к коду, в коде — очистка', () => {
  const t = setup();
  t.type('code', '123', 150);
  t.press('code', 'Tab');
  t.type('qty', '4', 150);
  t.press('qty', 'Escape');
  assert.equal(t.log.focus, 'code');
  assert.equal(t.qty.value, '');
  assert.equal(t.code.value, '123');
  t.press('code', 'Escape');
  assert.equal(t.code.value, '');
});

test('пустой код + Enter ничего не отправляет', () => {
  const t = setup();
  t.press('code', 'Enter');
  assert.equal(t.log.submits.length, 0);
  assert.equal(t.log.errors.length, 0);
});

test('режим «только внутренние»: внешний скан пропускается, ручной ввод — нет', () => {
  const t = setup({ accept: (code) => code.startsWith('2') });
  t.scan('4600000000017');
  assert.equal(t.log.submits.length, 0);
  assert.equal(t.log.errors.length, 1);
  t.scan('2000000000015');
  assert.equal(t.log.submits.length, 1);
  t.type('code', '4600', 150);
  t.press('code', 'Enter');
  assert.equal(t.log.submits.length, 2);
});

test('нажатия вне полей ввода попадают в поле кода', () => {
  const t = setup();
  t.log.focus = 'journal';
  for (const ch of '4600000000017') t.controller.stray({ key: ch, preventDefault() {} });
  assert.equal(t.code.value, '4600000000017');
  assert.equal(t.log.focus, 'code');
  t.press('code', 'Enter');
  assert.equal(t.log.submits[0].scanned, true);
});

test('parseQuantity', () => {
  assert.equal(parseQuantity(''), 1);
  assert.equal(parseQuantity(' 3 '), 3);
  assert.equal(parseQuantity('2,5'), 2.5);
  assert.equal(parseQuantity('0'), null);
  assert.equal(parseQuantity('-1'), null);
  assert.equal(parseQuantity('abc'), null);
  assert.equal(parseQuantity('1e3'), null);
});
