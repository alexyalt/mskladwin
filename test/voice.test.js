'use strict';

/**
 * Голосовые подсказки: текст фраз по сценариям и протокол с python-воркером
 * (без настоящего python — spawn подменяется).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { Voice, cleanText } = require('../src/server/voice');
const { VoiceHints, buildSpeech, resolveFrom, findPython } = require('../src/server/voice-hints');

const ok = (extra) => ({ kind: 'success', error: false, stockLeft: 10, buhLeft: null, ...extra });

test('сценария «БУХ» больше нет: количество по учёту остаётся на экране, но не в голосе', () => {
  // Старые настройки со сценарием buh чистятся при загрузке, поэтому пустая фраза — норма.
  assert.equal(buildSpeech(ok({ buhLeft: 8 }), ['buh']), '');
  assert.equal(buildSpeech(ok({ buhLeft: 8, buhMark: 'БРАВО' }), ['stock', 'buh', 'mark']), '10 БРАВО');
});

test('buildSpeech: «Озвучка остатка» — только число, ноль проговаривается', () => {
  assert.equal(buildSpeech(ok(), ['stock']), '10');
  assert.equal(buildSpeech(ok({ stockLeft: 154 }), ['stock']), '154');
  assert.equal(buildSpeech(ok({ stockLeft: 0 }), ['stock']), '0');
  assert.equal(buildSpeech(ok({ stockLeft: -2 }), ['stock']), 'минус 2');
  assert.equal(buildSpeech(ok({ stockLeft: null }), ['stock']), '');
  assert.equal(buildSpeech(ok(), []), '');
  assert.equal(buildSpeech({ kind: 'error', error: true }, ['stock']), '');
});

test('cleanText убирает управляющие символы и переводы строк', () => {
  assert.equal(cleanText(' 10\nБУХ\t8 '), '10 БУХ 8');
});

test('resolveFrom: относительные пути от папки EXE, «python» — команда из PATH', () => {
  const base = path.resolve('/base');
  assert.equal(resolveFrom(base, 'sileroTTS/model/v5_ru.pt'), path.resolve(base, 'sileroTTS/model/v5_ru.pt'));
  assert.equal(resolveFrom(base, 'python'), 'python');
  assert.equal(resolveFrom(base, ''), '');
  assert.equal(findPython(base, () => false), 'python');
});

function fakeSpawn() {
  const calls = [];
  const spawn = (cmd, args) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.killed = false;
    child.written = [];
    child.stdin = Object.assign(new EventEmitter(), {
      destroyed: false,
      write: (text) => child.written.push(text),
      end: () => {},
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.killed = true;
    };
    calls.push({ cmd, args, child });
    return child;
  };
  return { spawn, calls };
}

test('Voice: один долгоживущий воркер на все фразы, аргументы модели и голоса', () => {
  const { spawn, calls } = fakeSpawn();
  const voice = new Voice({ scriptPath: '/w.py', spawn, exists: () => true, log: () => {} });
  const config = { python: 'py', model: '/m.pt', speaker: 'xenia' };
  assert.equal(voice.warmup(config), true);
  assert.equal(voice.speak('10 БУХ 8', config), true);
  assert.equal(voice.speak('9', config), true);
  assert.equal(calls.length, 1, 'воркер не перезапускается на каждую фразу');
  assert.equal(calls[0].cmd, 'py');
  assert.deepEqual(calls[0].args, ['/w.py', '--model', '/m.pt', '--speaker', 'xenia']);
  assert.deepEqual(calls[0].child.written, ['__warmup__\n', '10 БУХ 8\n', '9\n']);
  assert.equal(voice.status().running, true);
});

test('Voice: нет модели — озвучка отключается с причиной, без исключений', () => {
  const { spawn, calls } = fakeSpawn();
  const voice = new Voice({ scriptPath: '/w.py', spawn, exists: (f) => f === '/w.py', log: () => {} });
  assert.equal(voice.speak('10', { model: '/nope.pt' }), false);
  assert.equal(calls.length, 0);
  assert.match(voice.status().error, /модель/);
});

test('VoiceHints: включение прогревает воркер, выключение — останавливает', () => {
  const { spawn, calls } = fakeSpawn();
  const voice = new Voice({ scriptPath: '/w.py', spawn, exists: () => true, log: () => {} });
  const hints = new VoiceHints({ baseDir: '/base', voice, exists: () => true });

  hints.apply({ voiceScenarios: [] });
  assert.equal(calls.length, 0);
  assert.equal(hints.say('10'), false);

  hints.apply({ voiceScenarios: ['stock', 'mark'], voiceModel: '/m.pt', voicePython: 'python' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].child.written[0], '__warmup__\n');
  assert.equal(hints.speechFor(ok({ buhMark: 'БРАВО' })), '10 БРАВО');
  assert.equal(hints.say('10 БРАВО'), true);

  // те же настройки — без перезапуска
  hints.apply({ voiceScenarios: ['stock', 'mark'], voiceModel: '/m.pt', voicePython: 'python' });
  assert.equal(calls.length, 1);

  hints.apply({ voiceScenarios: [] });
  assert.equal(calls[0].child.killed, true);
  assert.equal(hints.speechFor(ok({ buhMark: 'БРАВО' })), '');
});
