'use strict';

/**
 * Свой голос на каждый пункт озвучки: голос уходит в протокол воркера пометкой
 * `~speaker` (см. `src/tts/tts_text.py`), значения из формы чистятся в `settings.js`.
 * Проверяем сборку строки, сегменты фразы и сохранение настроек — без python и звука.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { segmentText, buildPayload, clampSpeaker } = require('../src/server/voice');
const { buildSegments } = require('../src/server/voice-hints');
const { sanitizeSpeakers, SettingsStore, DEFAULTS } = require('../src/server/settings');
const { VOICE_SPEAKERS, VOICE_SPEAKER_LABELS } = require('../src/server/voice-scenarios');

const RESULT = {
  kind: 'success',
  error: false,
  code: '006408',
  name: 'Труба профильная 20х20х1.5 мм оцинкованная',
  stockLeft: 10,
  buhLeft: 8,
  buhMark: 'БРАВО',
};

test('протокол: голос сегмента пишется пометкой ~speaker, скорость остаётся на месте', () => {
  assert.equal(segmentText({ mode: 'r', text: 'БРАВО', speaker: 'aidar' }), 'r~aidar:БРАВО');
  assert.equal(segmentText({ mode: 'g', text: '6408', rate: 1.2, speaker: 'aidar' }), 'g@1.2~aidar:6408');
  // Режим n без скорости и голоса по-прежнему пишется без префикса — старый протокол жив.
  assert.equal(segmentText({ mode: 'n', text: '10' }), '10');
  assert.equal(segmentText({ mode: 'n', text: '10', speaker: 'baya' }), 'n~baya:10');
});

test('протокол: неизвестный или мусорный голос отбрасывается, фраза не ломается', () => {
  assert.equal(clampSpeaker('aidar'), 'aidar');
  assert.equal(clampSpeaker(''), '');
  assert.equal(clampSpeaker(null), '');
  assert.equal(clampSpeaker('aidar:10'), '');
  assert.equal(clampSpeaker('очень длинное имя голоса'), '');
  assert.equal(segmentText({ mode: 'r', text: 'БРАВО', speaker: 'aidar:10' }), 'r:БРАВО');
});

test('протокол: голоса разных сегментов собираются в одну строку', () => {
  const payload = buildPayload([
    { mode: 'n', text: '10', speaker: 'aidar' },
    { mode: 'r', text: 'БРАВО', speaker: 'baya' },
    { mode: 'n', text: '8' },
  ]);
  assert.equal(payload, 'n~aidar:10|r~baya:БРАВО|8');
});

test('фраза: голос берётся из настроек пункта, пусто — голос воркера', () => {
  const segments = buildSegments(RESULT, ['code', 'name', 'stock'], { speakers: { code: 'aidar', name: '' } });
  assert.equal(segments.length, 3);
  assert.equal(segments[0].speaker, 'aidar');
  assert.equal(segments[1].speaker, undefined);
  assert.equal(segments[2].speaker, undefined);
  assert.equal(buildPayload(segments), 'g~aidar:006408|r:Труба профильная 20х20х1.5 мм|10');

  // Голос и скорость живут вместе: у каждого сегмента свои пометки.
  const withRate = buildSegments(RESULT, ['code'], { rates: { code: 1.2 }, speakers: { code: 'eugene' } });
  assert.equal(withRate[0].rate, 1.2);
  assert.equal(withRate[0].speaker, 'eugene');
  assert.equal(segmentText(withRate[0]), 'g@1.2~eugene:006408');
});

test('фраза: мусор в голосах не попадает в протокол', () => {
  const segments = buildSegments(RESULT, ['code'], { speakers: { code: 'нет такого', name: 'aidar' } });
  assert.equal(segments[0].speaker, undefined);
  assert.equal(segmentText(segments[0]), 'g:006408');
});

test('настройки: голоса чистятся — только известные пункты и спикеры', () => {
  assert.deepEqual(sanitizeSpeakers({ code: 'aidar', name: '', stock: 'baya', mark: 'нет такого', buh: 'aidar' }), {
    code: 'aidar',
    stock: 'baya',
  });
  assert.deepEqual(sanitizeSpeakers(null), {});
  assert.deepEqual(sanitizeSpeakers(['aidar']), {});
  // Меню настроек и сервер смотрят на один список голосов.
  assert.deepEqual(Object.keys(VOICE_SPEAKER_LABELS).sort(), VOICE_SPEAKERS.slice().sort());
});

test('настройки: голоса сохраняются и читаются, старый файл остаётся рабочим', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msklad-voice-speakers-'));
  const file = path.join(dir, 'settings.json');
  try {
    const store = new SettingsStore(file);
    assert.deepEqual(store.load().voiceSpeakers, DEFAULTS.voiceSpeakers);

    const settings = store.load();
    settings.voiceScenarios = ['code', 'name', 'stock'];
    settings.voiceSpeakers = { code: 'aidar', name: 'kseniya' };
    store.save(settings);
    assert.deepEqual(store.load().voiceSpeakers, { code: 'aidar', name: 'kseniya' });
    assert.deepEqual(store.publicView().voiceSpeakers, { code: 'aidar', name: 'kseniya' });

    // Файл прошлой версии: ключа нет — озвучка идёт общим голосом воркера.
    fs.writeFileSync(file, JSON.stringify({ voiceScenarios: ['code'], passwordEncrypted: false }));
    assert.deepEqual(store.load().voiceSpeakers, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
