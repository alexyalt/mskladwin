'use strict';

/**
 * Прерывание воспроизведения в воркере: проверяется Python-скриптом `test/tts_play_cancel.py`
 * (фейковый sounddevice, без torch и звука). Если python недоступен — тест пропускается.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'tts_play_cancel.py');

test('tts_worker: прерывание воспроизведения обрывает звук на ходу', (t) => {
  let result = null;
  for (const python of ['python3', 'python']) {
    const attempt = spawnSync(python, [SCRIPT], { encoding: 'utf8', timeout: 20000 });
    if (attempt.error) continue;
    result = attempt;
    break;
  }
  if (!result) {
    t.skip('python недоступен');
    return;
  }
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
