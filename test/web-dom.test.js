'use strict';

/**
 * Соответствие разметки и кода веб-интерфейса.
 *
 * Регрессия 1.2.2: в `src/web/app.js` появились обращения к `#stock-dialog` и его полям,
 * а в `src/web/index.html` разметки не было. `bind()` падал на `null`, `init()` не доходил
 * до `show()` — все экраны в разметке скрыты, поэтому окно Electron открывалось пустым.
 *
 * Тест ловит такой рассинхрон до сборки EXE: любой `$('id')` из app.js обязан найтись
 * в index.html.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '..', 'src', 'web');
const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(WEB, 'app.css'), 'utf8');

const htmlIds = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), (m) => m[1]));

function usedIds() {
  const ids = new Set();
  for (const match of appJs.matchAll(/\$\('([^']+)'\)/g)) ids.add(match[1]);
  for (const match of appJs.matchAll(/getElementById\('([^']+)'\)/g)) ids.add(match[1]);
  return ids;
}

test('каждый id, который ищет app.js, есть в index.html', () => {
  const missing = Array.from(usedIds())
    .filter((id) => !htmlIds.has(id))
    .sort();
  assert.deepEqual(missing, [], `нет в разметке index.html: ${missing.join(', ')}`);
});

test('окно остатков склада размечено целиком', () => {
  const required = [
    'stock-dialog',
    'stock-title',
    'stock-close',
    'stock-filter',
    'stock-count',
    'stock-list',
  ];
  const missing = required.filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], `окно остатков: нет элементов ${missing.join(', ')}`);
});

test('скрытое окно остатков не показывается поверх экрана', () => {
  // Авторский display перебил бы встроенное `dialog:not([open]) { display: none }`,
  // поэтому flex задаётся только открытому окну.
  assert.match(css, /dialog\.stock-dialog\[open\]\s*\{[^}]*display:\s*flex/);
  const base = /dialog\.stock-dialog\s*\{[^}]*\}/.exec(css);
  assert.ok(base, 'нет правила dialog.stock-dialog');
  assert.doesNotMatch(base[0], /display:\s*flex/, 'display: flex должен быть только у [open]');
});

test('скрипты подключаются в порядке scanner.js → app.js', () => {
  const scanner = html.indexOf('src="scanner.js"');
  const app = html.indexOf('src="app.js"');
  assert.ok(scanner > 0 && app > scanner, 'app.js должен грузиться после scanner.js');
});
