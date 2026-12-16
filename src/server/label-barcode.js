'use strict';

/**
 * Штрихкоды для локальной печати этикеток — без сервера и без внешних библиотек.
 *
 * Поддерживаются только EAN-13 и EAN-8: у них жёстко заданная структура, её можно
 * проверить контрольной цифрой и нарисовать по модулям. Остальные символологии
 * (Code128, ITF-14) сюда не попали сознательно — напечатать неверный штрихкод хуже,
 * чем не напечатать никакого, а проверить их корректность без сканера нечем.
 *
 * Модуль — минимальная ширина полосы. В EAN-13 их 95: 3 стартовых, 42 на шесть
 * цифр левой половины, 5 разделительных, 42 на шесть правых, 3 стоповых.
 */

// Таблицы L (нечётная чётность), R и G (обе — чётная). R получается инверсией L,
// G — зеркальным отражением R. Хранить все три руками незачем.
const EAN_L = Object.freeze({
  0: '0001101',
  1: '0011001',
  2: '0010011',
  3: '0111101',
  4: '0100011',
  5: '0110001',
  6: '0101111',
  7: '0111011',
  8: '0110111',
  9: '0001011',
});

const invert = (bits) => bits.replace(/[01]/g, (bit) => (bit === '0' ? '1' : '0'));

const EAN_R = Object.freeze(
  Object.fromEntries(Object.entries(EAN_L).map(([digit, bits]) => [digit, invert(bits)])),
);

const EAN_G = Object.freeze(
  Object.fromEntries(Object.entries(EAN_R).map(([digit, bits]) => [digit, [...bits].reverse().join('')])),
);

/**
 * Чётность левой половины EAN-13 задаётся первой цифрой. Именно она позволяет
 * прочитать 13 цифр из 12 полос — и именно её чаще всего путают, поэтому таблица
 * вынесена явно.
 */
const EAN13_PARITY = Object.freeze({
  0: 'LLLLLL',
  1: 'LLGLGG',
  2: 'LLGGLG',
  3: 'LLGGGL',
  4: 'LGLLGG',
  5: 'LGGLLG',
  6: 'LGGGLL',
  7: 'LGLGLG',
  8: 'LGLGGL',
  9: 'LGGLGL',
});

const EAN13_MODULES = 95;
const EAN8_MODULES = 67;
const START_GUARD = '101';
const MIDDLE_GUARD = '01010';
const END_GUARD = '101';

/** Индексы модулей, которые рисуются удлинёнными полосами (стражи EAN-13). */
const EAN13_GUARDS = Object.freeze([0, 1, 2, 45, 46, 47, 48, 49, 92, 93, 94]);
/** То же для EAN-8: 67 модулей, разделитель посередине. */
const EAN8_GUARDS = Object.freeze([0, 1, 2, 31, 32, 33, 34, 35, 64, 65, 66]);

/** Контрольная цифра для 12 первых цифр EAN-13: веса 1 и 3 по кругу. */
function ean13CheckDigit(first12) {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return String((10 - (sum % 10)) % 10);
}

/** Контрольная цифра для 7 первых цифр EAN-8: веса идут с тройки. */
function ean8CheckDigit(first7) {
  let sum = 0;
  for (let i = 0; i < 7; i += 1) sum += Number(first7[i]) * (i % 2 === 0 ? 3 : 1);
  return String((10 - (sum % 10)) % 10);
}

/** Строка модулей EAN-13 по 13 цифрам. */
function ean13Modules(code) {
  if (!/^\d{13}$/.test(code)) throw new Error(`EAN-13 ожидает 13 цифр, получено «${code}»`);
  const parity = EAN13_PARITY[code[0]];
  let modules = START_GUARD;
  for (let i = 0; i < 6; i += 1) {
    const digit = code[i + 1];
    modules += parity[i] === 'L' ? EAN_L[digit] : EAN_G[digit];
  }
  modules += MIDDLE_GUARD;
  for (let i = 7; i < 13; i += 1) modules += EAN_R[code[i]];
  modules += END_GUARD;
  if (modules.length !== EAN13_MODULES) throw new Error(`EAN-13 собрал ${modules.length} модулей`);
  return modules;
}

/** Строка модулей EAN-8 по 8 цифрам. */
function ean8Modules(code) {
  if (!/^\d{8}$/.test(code)) throw new Error(`EAN-8 ожидает 8 цифр, получено «${code}»`);
  let modules = START_GUARD;
  for (let i = 0; i < 4; i += 1) modules += EAN_L[code[i]];
  modules += MIDDLE_GUARD;
  for (let i = 4; i < 8; i += 1) modules += EAN_R[code[i]];
  modules += END_GUARD;
  if (modules.length !== EAN8_MODULES) throw new Error(`EAN-8 собрал ${modules.length} модулей`);
  return modules;
}

/**
 * Приводит сырое значение из снимка к пригодному для печати штрихкоду.
 *
 * Ход мыслей: 12 цифр — это EAN-13 без контрольной, её считаем сами; 13 цифр с
 * верной контрольной — печатаем как есть; 13 цифр с неверной — пересчитываем и
 * предупреждаем, иначе сканер прочитает другое число. Всё прочее (буквы, ITF-14,
 * Code128) остаётся без штрихкода с предупреждением.
 *
 * @returns {{type: string, value: string, modules: string, guards: number[],
 *            groups: {text: string, from: number, to: number}[], fixed: boolean} | null}
 */
function resolve(raw) {
  const value = String(raw == null ? '' : raw).trim().replace(/\s+/g, '');
  if (!value) return null;
  if (!/^\d+$/.test(value)) return null; // буквенные коды — не наш случай

  if (value.length === 12 || value.length === 13) {
    const first12 = value.slice(0, 12);
    const expected = ean13CheckDigit(first12);
    const fixed = value.length === 13 && value[12] !== expected;
    const code = first12 + expected;
    return {
      type: 'ean13',
      value: code,
      modules: ean13Modules(code),
      guards: EAN13_GUARDS,
      // Человекочитаемая строка под полосами: первая цифра слева от полос,
      // остальные — двумя группами по шесть.
      groups: [
        { text: code[0], from: -4, to: 0, align: 'right' },
        { text: code.slice(1, 7), from: 3, to: 45, align: 'center' },
        { text: code.slice(7), from: 50, to: 92, align: 'center' },
      ],
      fixed,
    };
  }

  if (value.length === 7 || value.length === 8) {
    const first7 = value.slice(0, 7);
    const expected = ean8CheckDigit(first7);
    const fixed = value.length === 8 && value[7] !== expected;
    const code = first7 + expected;
    return {
      type: 'ean8',
      value: code,
      modules: ean8Modules(code),
      guards: EAN8_GUARDS,
      groups: [
        { text: code.slice(0, 4), from: 3, to: 31, align: 'center' },
        { text: code.slice(4), from: 36, to: 64, align: 'center' },
      ],
      fixed,
    };
  }

  return null;
}

module.exports = {
  EAN13_MODULES,
  EAN8_MODULES,
  EAN13_GUARDS,
  EAN8_GUARDS,
  ean13CheckDigit,
  ean8CheckDigit,
  ean13Modules,
  ean8Modules,
  resolve,
};
