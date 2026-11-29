'use strict';

/**
 * Разбиение кода на группы живёт в python-воркере (`src/tts/tts_text.py`),
 * поэтому проверяем его тем же способом, каким он работает: запускаем модуль
 * с самопроверкой. Без python3 (или без num2words) тест пропускается, а не
 * падает: на машинах сборки EXE python может отсутствовать.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'src', 'tts', 'tts_text.py');

function runPython(args) {
  for (const python of ['python3', 'python']) {
    const result = spawnSync(python, [SCRIPT, ...args], { encoding: 'utf8' });
    if (result.error) continue; // интерпретатора нет — пробуем следующий
    return result;
  }
  return null;
}

test('tts_text: код товара режется по две цифры, хвост уходит в предыдущую группу', (t) => {
  const result = runPython(['--check-groups']);
  if (!result) {
    t.skip('python недоступен');
    return;
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ok\t6408\t64 08/);
  assert.match(result.stdout, /ok\t00236\t00 236/);
  assert.match(result.stdout, /ok\t00001235\t00 00 12 35/);
});

test('tts_text: чтение групп словами (нужен num2words)', (t) => {
  const result = runPython(['--check']);
  if (!result) {
    t.skip('python недоступен');
    return;
  }
  if (result.stdout.includes('SKIP')) {
    t.skip('num2words не установлен');
    return;
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /шестьдесят четыре ноль восемь/);
  // Ведущие нули — числом нулей, а не по одной цифре.
  assert.match(result.stdout, /два нуля двести тридцать шесть/);
  assert.match(result.stdout, /три нуля одиннадцать/);
  assert.match(result.stdout, /два нуля шестьдесят четыре ноль восемь/);
  assert.doesNotMatch(result.stdout, /ноль ноль ноль/);
});

test('tts_text: скорость и режим разбираются из строки протокола', (t) => {
  const result = runPython(['--check-protocol']);
  if (!result) {
    t.skip('python недоступен');
    return;
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ok\tg@1\.2:6408\t/);
  assert.match(result.stdout, /ok\tg@0,9:6408\|n:10\t/);
  // Скорость за пределами 0.5…2.0 подрезается, а не ломает разбор.
  assert.match(result.stdout, /ok\tr@3:БРАВО\t/);
});
