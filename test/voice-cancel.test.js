'use strict';

/**
 * Обрыв звучащей фразы по новому коду.
 *
 * Раньше новая реплика обрывала старую только сама — то есть если по новому коду
 * говорить было нечего (товар не найден, озвучка выключена), длинное название
 * договаривалось до конца. Теперь интерфейс и сервер шлют воркеру команду `__stop__`
 * (см. `src/tts/tts_worker.py`), и звук гаснет сразу.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { Voice, STOP_COMMAND } = require('../src/server/voice');
const { VoiceHints } = require('../src/server/voice-hints');

function fakeSpawn() {
  const spawn = () => {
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
    spawn.child = child;
    return child;
  };
  return spawn;
}

const config = { python: 'python', model: '/tmp/v5_ru.pt', speaker: '' };
const exists = () => true;

test('Voice.cancel пишет команду обрыва в stdin живого воркера', () => {
  const spawn = fakeSpawn();
  const voice = new Voice({ scriptPath: '/tmp/tts_worker.py', spawn, exists, log: () => {} });
  assert.equal(voice.speak(['n:10'], config), true);
  const child = spawn.child;
  child.written.length = 0;

  assert.equal(voice.cancel(), true);
  assert.deepEqual(child.written, [`${STOP_COMMAND}\n`]);
  // Воркер не убиваем: следующая фраза пойдёт в тот же процесс.
  assert.equal(child.killed, false);
  assert.equal(voice.status().running, true);
});

test('Voice.cancel без запущенного воркера — тихий false', () => {
  const voice = new Voice({ scriptPath: '/tmp/tts_worker.py', spawn: fakeSpawn(), exists, log: () => {} });
  assert.equal(voice.cancel(), false);
});

test('VoiceHints.cancel обрывает фразу через воркер', () => {
  const calls = [];
  const hints = new VoiceHints({
    baseDir: '/tmp',
    exists,
    voice: {
      speak: () => true,
      status: () => ({ running: true }),
      reset: () => {},
      warmup: () => true,
      stop: () => {},
      cancel: () => {
        calls.push('cancel');
        return true;
      },
    },
  });
  hints.apply({ voiceScenarios: ['code'], voiceNameLength: 30, voiceRates: {}, voiceOrder: {}, voiceSpeakers: {} });
  assert.equal(hints.cancel(), true);
  assert.deepEqual(calls, ['cancel']);
});

test('tts_worker.py разбирает команду __stop__ до разбора фраз', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'tts', 'tts_worker.py'), 'utf8');
  assert.match(source, /lowered == "__stop__"/);
  // Команда идёт раньше ветки обычной реплики, иначе воркер попробует её прочитать.
  assert.ok(source.indexOf('lowered == "__stop__"') < source.indexOf('value = bump_serial()'));
});

test('tts_worker.py проверяет отмену перед стартом звука и во время проигрывания', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'tts', 'tts_worker.py'), 'utf8');
  // Ищем именно вызов `sd.play(samples`, а не упоминание в докстринге.
  const play = source.indexOf('sd.play(samples');
  assert.ok(play > 0);
  // Проверка отмены стоит прямо перед стартом звука (в `play_samples`).
  const guard = source.lastIndexOf('if cancelled and cancelled():', play);
  assert.ok(guard > 0 && guard < play);
  assert.ok(play - guard < 220);
  // После старта отмена опрашивается снова: `sd.stop()`, пришедший в окне между проверкой и
  // `sd.play()`, не должен пропасть — иначе фраза доиграет до конца.
  assert.ok(source.indexOf('if cancelled():', play) > play, 'отмена должна опрашиваться после sd.play');
  assert.match(source, /sd\.stop\(\)/);
});
