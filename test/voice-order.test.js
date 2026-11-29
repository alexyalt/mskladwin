'use strict';

/**
 * Настройка озвучки: порядок сценариев, название товара и скорость речи.
 * Фразы собираются в `voice-hints.js`, скорость уходит в протокол воркера
 * (`voice.js`), значения из формы чистятся в `settings.js`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildSegments, buildSpeech, namePart } = require('../src/server/voice-hints');
const { segmentText } = require('../src/server/voice');
const {
  sanitizeRates,
  sanitizeNameLength,
  sanitizeOrder,
  orderFromScenarios,
  sanitizeMarkTexts,
  SettingsStore,
  DEFAULTS,
} = require('../src/server/settings');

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
});

test('порядок озвучки: номера из настроек сильнее порядка списка сценариев', () => {
  const scenarios = ['code', 'name', 'stock', 'mark'];
  const options = { nameLength: 5 };
  // Номера по умолчанию — 10/20/30/40, то есть тот же порядок, что и в списке.
  assert.deepEqual(buildSegments(RESULT, scenarios, { ...options, order: { code: 10, name: 20, stock: 30, mark: 40 } }).map((s) => s.mode), ['g', 'r', 'n', 'r']);
  // Маркер первым: достаточно поменять его номер, остальные пункты остаются как были.
  assert.equal(
    buildSpeech(RESULT, scenarios, { ...options, order: { code: 10, name: 20, stock: 30, mark: 5 } }),
    'БРАВО 006408 Труба 10',
  );
  // Вставка между соседями: 15 — это «после кода, до названия».
  assert.equal(
    buildSpeech(RESULT, scenarios, { ...options, order: { code: 10, name: 20, stock: 30, mark: 15 } }),
    '006408 БРАВО Труба 10',
  );
  // Равные номера — решает порядок списка, а не удача сортировки.
  assert.deepEqual(
    buildSegments(RESULT, ['mark', 'code', 'stock'], { order: { code: 5, mark: 5, stock: 9 } }).map((s) => s.mode),
    ['r', 'g', 'n'],
  );
  // Без номеров список остаётся как есть — старые настройки звучат по-прежнему.
  assert.equal(buildSpeech(RESULT, ['mark', 'code']), 'БРАВО 006408');
  assert.equal(buildSpeech(RESULT, ['mark', 'code'], { order: {} }), 'БРАВО 006408');
});

test('настройки порядка: только известные сценарии, целые 1…99, мусор — по умолчанию', () => {
  assert.deepEqual(sanitizeOrder({ code: 3, mark: '7', name: 'мусор', buh: 1, лишний: 2 }), { code: 3, mark: 7 });
  assert.deepEqual(sanitizeOrder({ code: 0 }), { code: 1 });
  assert.deepEqual(sanitizeOrder({ code: 500 }), { code: 99 });
  assert.deepEqual(sanitizeOrder(null), {});
  assert.deepEqual(sanitizeOrder([1, 2]), {});
  // Старые настройки без номеров: включённые сценарии нумеруются по позиции в списке.
  // Совпадение с номером выключенного пункта (name: 20) безвредно: выключенное не звучит,
  // а при включении спор решает порядок списка.
  assert.deepEqual(orderFromScenarios(['mark', 'code']), { code: 20, name: 20, stock: 30, mark: 10 });
  assert.deepEqual(orderFromScenarios([]), { code: 10, name: 20, stock: 30, mark: 40 });
});

test('тексты маркеров: свои слова, пустое поле — значение по умолчанию', () => {
  assert.deepEqual(sanitizeMarkTexts({ match: 'ЕСТЬ', noArticle: '  ', orphan: 'нет учёта' }), {
    match: 'ЕСТЬ',
    noArticle: 'СИГМА',
    orphan: 'нет учёта',
  });
  assert.deepEqual(sanitizeMarkTexts(null), { match: 'БРАВО', noArticle: 'СИГМА', orphan: 'ОШИБКА БРАВО' });
  assert.equal(sanitizeMarkTexts({ match: 'x'.repeat(100) }).match.length, 60);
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

test('настройки: порядок и тексты маркеров сохраняются, старый файл читается по-новому', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-settings-'));
  const file = path.join(dir, 'settings.json');
  try {
    const store = new SettingsStore(file);
    const settings = store.load();
    settings.voiceScenarios = ['mark', 'code'];
    settings.voiceOrder = { code: 5, name: 20, stock: 30, mark: 1 };
    settings.markTexts = { match: 'ЕСТЬ', noArticle: '', orphan: 'НЕТ В БУ' };
    store.save(settings);

    const loaded = store.load();
    assert.deepEqual(loaded.voiceScenarios, ['mark', 'code']);
    assert.deepEqual(loaded.voiceOrder, { code: 5, name: 20, stock: 30, mark: 1 });
    // Пустое поле при сохранении превращается в значение по умолчанию — иначе маркер онемеет.
    assert.deepEqual(loaded.markTexts, { match: 'ЕСТЬ', noArticle: 'СИГМА', orphan: 'НЕТ В БУ' });

    // Файл прошлой версии: сценарий buh выпадает, номера берутся из порядка сценариев,
    // тексты маркеров — по умолчанию.
    fs.writeFileSync(
      file,
      JSON.stringify({ voiceScenarios: ['buh', 'mark', 'code'], markTexts: { match: 42 }, passwordEncrypted: false }),
    );
    const legacy = store.load();
    assert.deepEqual(legacy.voiceScenarios, ['mark', 'code']);
    assert.deepEqual(legacy.voiceOrder, { code: 20, name: 20, stock: 30, mark: 10 });
    assert.deepEqual(legacy.markTexts, { match: '42', noArticle: 'СИГМА', orphan: 'ОШИБКА БРАВО' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
