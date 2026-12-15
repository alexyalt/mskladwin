'use strict';

/**
 * Дымовой прогон интерфейса в jsdom: `index.html` + `scanner.js` + `app.js` с замоканным сервером.
 *
 * Проверяем то, что сломалось в 1.2.2: интерфейс обязан что-то показать. Все экраны в разметке
 * скрыты (`hidden`), показывает их `show()` в конце `init()`. Любое исключение до него оставляло
 * окно Electron пустым — ни текста, ни сообщения об ошибке.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const WEB = path.join(__dirname, '..', 'src', 'web');
const read = (name) => fs.readFileSync(path.join(WEB, name), 'utf8');

const SETTINGS = {
  login: '',
  hasPassword: false,
  moveInput: '',
  supplyInput: '',
  lossInput: '',
  printServer: '',
  internalOnly: false,
  buhEnabled: false,
  buhFile: '',
  journalLimit: 200,
  voiceEnabled: false,
  voiceSpeaker: '',
  voiceRate: 1,
  voiceOrder: [],
  offlineMode: false,
};

const STATE = {
  started: false,
  settings: SETTINGS,
  docs: {},
  docType: 'move',
  offline: false,
  syncing: false,
  busy: false,
  pendingCount: 0,
  hasSnapshot: false,
  journal: [],
  result: null,
  buh: null,
};

const OFFLINE_STATE = {
  ...STATE,
  started: true,
  offline: true,
  hasSnapshot: true,
  lastSyncText: 'на 12:00',
  docs: {
    move: {
      type: 'move',
      id: 'm1',
      name: 'П1',
      title: 'Перемещение',
      store: 'Основной склад',
      target: 'Первый',
    },
  },
};


const STOCK_ROWS = [
  { href: 'p1', code: '00001', name: 'Яблоко красное', uom: 'шт', quantity: 6, quantityText: '6' },
  { href: 'p2', code: '00002', name: 'арбуз', uom: 'кг', quantity: 3, quantityText: '3' },
];

/** Поднимает страницу и возвращает окно после отработки init(). */
async function render(version = '1.2.3', state = STATE) {
  const dom = new JSDOM(read('index.html'), {
    url: 'http://127.0.0.1:17850/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const errors = [];
  w.addEventListener('error', (event) => errors.push(String((event.error && event.error.message) || event.message)));

  // Журнал сетевых вызовов: экран проверяется по тому, что он реально отправил на сервер.
  w.__calls = [];
  w.fetch = (url, options) => {
    const route = String(url);
    w.__calls.push({
      url: route,
      method: (options && options.method) || 'GET',
      body: (options && options.body) || '',
    });
    let body = state;
    if (route.includes('/api/info')) body = { version, dataDir: 'C:\\msklad\\data', fallbackDataDir: false, voice: {} };
    if (route.includes('/api/offline/stock')) {
      const side = JSON.parse((options && options.body) || '{}').side;
      body = {
        side,
        title: side === 'target' ? 'Первый' : 'Основной склад',
        rows: STOCK_ROWS,
      };
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve('') });
  };
  w.speechSynthesis = { getVoices: () => [], addEventListener() {}, cancel() {}, speak() {} };
  w.SpeechSynthesisUtterance = w.SpeechSynthesisUtterance || function () {};
  w.Audio = function () {
    return { play: () => Promise.resolve(), pause() {}, addEventListener() {} };
  };
  w.HTMLMediaElement.prototype.play = () => Promise.resolve();
  w.HTMLMediaElement.prototype.pause = () => {};
  // jsdom не реализует методы <dialog> — минимальная заглушка для проверки обвязки.
  if (!w.HTMLDialogElement.prototype.showModal) {
    w.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    w.HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.dispatchEvent(new w.Event('close'));
    };
  }

  try {
    w.eval(read('scanner.js'));
    w.eval(read('app.js'));
  } catch (error) {
    errors.push(String(error && error.message));
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  return { w, errors };
}

test('интерфейс отрисовывается и показывает экран настроек', async (t) => {
  const { w, errors } = await render('1.2.3');
  t.after(() => w.close());

  const doc = w.document;
  const text = (doc.body.textContent || '').replace(/\s+/g, ' ').trim();

  assert.deepEqual(errors, [], `ошибки при загрузке: ${errors.join('; ')}`);
  assert.equal(doc.getElementById('screen-settings').hidden, false, 'экран настроек должен быть виден');
  assert.ok(text.length > 50, `в окне нет содержимого: «${text.slice(0, 80)}»`);
  assert.doesNotMatch(text, /Не удалось отрисовать интерфейс/, 'init() упал вместо отрисовки');
  assert.match(doc.getElementById('version').textContent, /1\.2\.3/);
});

test('окно остатков склада открывается и закрывается', async (t) => {
  const { w } = await render();
  t.after(() => w.close());

  const dialog = w.document.getElementById('stock-dialog');
  assert.ok(dialog, 'нет окна остатков в разметке');
  assert.equal(dialog.open, false, 'окно не должно быть открыто сразу');

  dialog.showModal();
  assert.equal(dialog.open, true);
  dialog.close();
  assert.equal(dialog.open, false);
});

test('клик по названию склада открывает остатки, выбор строки подставляет код', async (t) => {
  const { w } = await render('1.2.3', OFFLINE_STATE);
  t.after(() => w.close());
  const doc = w.document;

  const links = doc.querySelectorAll('#doc-stores .store-link');
  assert.equal(links.length, 2, 'оба склада должны быть кнопками в офлайне');

  links[0].dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 50));

  const dialog = doc.getElementById('stock-dialog');
  assert.equal(dialog.open, true, 'окно остатков не открылось');
  assert.equal(doc.getElementById('stock-title').textContent, 'Исходный склад: Основной склад');
  assert.equal(doc.querySelectorAll('#stock-list .stock-row').length, 2);
  assert.equal(doc.getElementById('stock-count').textContent, '2 из 2');
  const first = doc.querySelector('#stock-list .stock-row');
  assert.match(first.textContent, /00001\s*Яблоко красное\s*6 шт/);

  // Фильтр по любой части наименования.
  const filter = doc.getElementById('stock-filter');
  filter.value = 'арб';
  filter.dispatchEvent(new w.Event('input'));
  assert.equal(doc.querySelectorAll('#stock-list .stock-row').length, 1);
  assert.equal(doc.getElementById('stock-count').textContent, '1 из 2');

  filter.value = '';
  filter.dispatchEvent(new w.Event('input'));
  doc.querySelectorAll('#stock-list .stock-row')[1].dispatchEvent(new w.MouseEvent('click', { bubbles: true }));

  assert.equal(doc.getElementById('code-input').value, '00002', 'код выбранной позиции не подставился');
  assert.equal(dialog.open, false, 'окно должно закрыться после выбора');
  assert.equal(doc.activeElement.id, 'code-input', 'фокус должен вернуться в поле кода');
});

test('вне офлайна названия складов — обычный текст, окна нет', async (t) => {
  const online = {
    ...OFFLINE_STATE,
    offline: false,
  };
  const { w } = await render('1.2.3', online);
  t.after(() => w.close());
  const doc = w.document;
  assert.equal(doc.querySelectorAll('#doc-stores .store-link').length, 0);
  assert.match(doc.getElementById('doc-stores').textContent, /Основной склад → Первый/);
});

test('переключателей режимов на экране нет, предупреждения остаются', async (t) => {
  const withAlert = {
    ...OFFLINE_STATE,
    alerts: [
      {
        id: 1,
        level: 'warn',
        kind: 'stock',
        title: 'Расхождение остатков: 1',
        lines: ['Товар «Гвоздь 3×70»: было 98, стало 88'],
        sound: true,
      },
    ],
    alertSeq: 1,
  };
  const { w } = await render('2.1.1', withAlert);
  t.after(() => w.close());
  const doc = w.document;

  // Галочки «Офлайн» и «Гибрид» убраны вместе с режимами: приложение всегда работает по снимку.
  assert.equal(doc.getElementById('offline-toggle'), null, 'переключатель офлайна остался в разметке');
  assert.equal(doc.getElementById('hybrid-toggle'), null, 'переключатель гибрида остался в разметке');
  assert.equal(doc.getElementById('hybrid-state'), null, 'метка фонового режима осталась в разметке');
  assert.ok(doc.body.classList.contains('offline'), 'работа по снимку должна быть видна и без переключателя');

  const card = doc.getElementById('alerts');
  assert.equal(card.hidden, false);
  assert.equal(doc.querySelectorAll('#alerts-list .alert').length, 1);
});

test('живой лог синхронизации виден, пока идёт обмен с сервером', async (t) => {
  const live = [
    { at: 1, time: '18:31:01', text: 'синхронизация: в очереди 2' },
    { at: 2, time: '18:31:02', text: 'POST entity/move/m1/positions → 200 (180 мс)' },
    { at: 3, time: '18:31:03', text: 'остатки: Основной склад на 2026-12-15 18:00:00' },
  ];
  const { w } = await render('2.1.1', { ...OFFLINE_STATE, syncing: true, live });
  t.after(() => w.close());
  const doc = w.document;

  const box = doc.getElementById('sync-live');
  assert.equal(box.hidden, false, 'лог должен быть виден во время синхронизации');
  assert.match(box.textContent, /в очереди 2/);
  assert.match(box.textContent, /positions → 200/);
  assert.match(box.textContent, /остатки: Основной склад/);
  assert.equal(
    doc.getElementById('sync-button').classList.contains('syncing'),
    true,
    'кнопка во время обмена должна менять вид',
  );
});

test('без синхронизации кнопка в обычном виде, лог скрыт', async (t) => {
  const { w } = await render('2.1.1', { ...OFFLINE_STATE, syncing: false, live: [] });
  t.after(() => w.close());
  const doc = w.document;
  assert.equal(doc.getElementById('sync-button').classList.contains('syncing'), false);
  assert.equal(doc.getElementById('sync-live').hidden, true);
});

test('нажатие синхронизации уходит командой на сервер', async (t) => {
  const { w } = await render('2.1.1', { ...OFFLINE_STATE, pendingCount: 2 });
  t.after(() => w.close());
  const doc = w.document;
  doc.getElementById('sync-button').click();
  await new Promise((resolve) => setTimeout(resolve, 60));
  const sent = w.__calls.filter((call) => call.url.includes('/api/sync'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'POST');
});
