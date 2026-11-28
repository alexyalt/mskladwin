'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { formatQuantity, withUom, parseQuantity } = require('../src/server/format');

test('formatQuantity: целые и дробные без хвостовых нулей', () => {
  assert.equal(formatQuantity(16), '16');
  assert.equal(formatQuantity(16.0), '16');
  assert.equal(formatQuantity(2.5), '2.5');
  assert.equal(formatQuantity(0.5), '0.5');
  assert.equal(formatQuantity('3,250'), '3.25');
});

test('formatQuantity: округление половины вверх, до трёх знаков', () => {
  assert.equal(formatQuantity(1.0005), '1.001');
  assert.equal(formatQuantity(0.12349), '0.123');
  assert.equal(formatQuantity(0.0004), '0');
  assert.equal(formatQuantity(-1.5), '-1.5');
  assert.equal(formatQuantity(0), '0');
});

test('formatQuantity: мусор на входе не ломает вывод', () => {
  assert.equal(formatQuantity(null), '0');
  assert.equal(formatQuantity('abc'), '0');
  assert.equal(formatQuantity(undefined), '0');
});

test('withUom: единица измерения добавляется, пустая — нет', () => {
  assert.equal(withUom(2, 'шт'), '2 шт');
  assert.equal(withUom(2.5, 'кг'), '2.5 кг');
  assert.equal(withUom(2, ''), '2');
  assert.equal(withUom(2, '   '), '2');
});

test('parseQuantity: пустое поле — одна штука', () => {
  assert.equal(parseQuantity(''), 1);
  assert.equal(parseQuantity('   '), 1);
  assert.equal(parseQuantity(null), 1);
  assert.equal(parseQuantity('3'), 3);
  assert.equal(parseQuantity('2,5'), 2.5);
  assert.equal(parseQuantity(' 7 '), 7);
});

test('parseQuantity: нули, минус и нечисло отклоняются', () => {
  assert.equal(parseQuantity('0'), null);
  assert.equal(parseQuantity('-1'), null);
  assert.equal(parseQuantity('abc'), null);
  assert.equal(parseQuantity('Infinity'), null);
});
