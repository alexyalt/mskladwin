'use strict';

/**
 * Настройка озвучки: порядок сценариев, название товара и скорость речи.
 * Фразы собираются в `voice-hints.js`, скорость уходит в протокол воркера
 * (`voice.js`), значения из формы чистятся в `settings.js`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildSegments, buildSpeech, namePart } = require('../src/server/voice-hints');
const { segmentText } = require('../src/server/voice');
const { sanitizeRates, sanitizeNameLength, DEFAULTS } = require('../src/server/settings');

const RESULT = {
  kind: 'success',
  error: false,
  code: '006408',
  name: 'Труба профильная 20х20х1.5 мм оцинкованная',
  stockLeft: 10,
  buhLeft: 8,
  buhMark: 'БРАВО',
};

test('порядок озвучки задаётся настройками, а не кодом', () => {
  assert.deepEqual(
    buildSegments(RESULT, ['mark', 'code']).map((segment) => segment.mode),
    ['r', 'g'],
  );
  assert.equal(buildSpeech(RESULT, ['mark', 'stock', 'code']), 'БРАВО 10 006408');
  assert.equal(buildSpeech(RESULT, ['stock', 'mark']), '10 БРАВО');
  // Без БУХ остаток звучит отдельно, с БУХ — только «10 БУХ 8».
  assert.equal(buildSpeech(RESULT, ['buh', 'mark']), '10 БУХ 8 БРАВО');
  assert.equal(buildSpeech(RESULT, ['stock', 'buh']), '10 БУХ 8');
});

test('название: первые N символов, слово посреди не рвётся', () => {
  assert.equal(namePart('Труба профильная 20х20х1.5', 12), 'Труба');
  assert.equal(namePart('Труба профильная', 5), 'Труба');
  assert.equal(namePart('Труба', 30), 'Труба');
  assert.equal(namePart('  Труба   профильная  ', 30), 'Труба профильная');
  assert.equal(namePart('Труба', 0), '');
  assert.equal(namePart('', 30), '');
});

test('сценарий name: название с заданной длиной, 0 — не произносить', () => {
  assert.equal(buildSpeech(RESULT, ['name'], { nameLength: 5 }), 'Труба');
  assert.deepEqual(buildSegments(RESULT, ['name'], { nameLength: 0 }), []);
  assert.deepEqual(buildSegments({ kind: 'success', error: false, name: '' }, ['name']), []);
});

test('скорость уходит в протокол, только когда отличается от 1', () => {
  const segments = buildSegments(RESULT, ['code', 'mark'], { rates: { code: 1.2, mark: 1 } });
  assert.deepEqual(segments, [
    { mode: 'g', text: '006408', rate: 1.2 },
    { mode: 'r', text: 'БРАВО' },
  ]);
  assert.equal(segmentText(segments[0]), 'g@1.2:006408');
  assert.equal(segmentText(segments[1]), 'r:БРАВО');
  // Границы 0.5…2.0 и мусор в поле.
  assert.equal(buildSegments(RESULT, ['code'], { rates: { code: 9 } })[0].rate, 2);
  assert.equal(buildSegments(RESULT, ['code'], { rates: { code: 0.1 } })[0].rate, 0.5);
  assert.equal(buildSegments(RESULT, ['code'], { rates: { code: 'мусор' } })[0].rate, undefined);
});

test('настройки: скорости и длина названия чистятся при сохранении', () => {
  assert.deepEqual(sanitizeRates({ code: 1.4, name: 1, stock: 3, mark: '1.15', buh: -1, лишний: 2 }), {
    code: 1.4,
    stock: 2,
    mark: 1.15,
  });
  assert.deepEqual(sanitizeRates(null), {});
  assert.deepEqual(sanitizeRates([1, 2]), {});
  assert.equal(sanitizeNameLength('12.7'), 12);
  assert.equal(sanitizeNameLength(500), 80);
  assert.equal(sanitizeNameLength(-5), 0);
  assert.equal(sanitizeNameLength('abc'), DEFAULTS.voiceNameLength);
});
