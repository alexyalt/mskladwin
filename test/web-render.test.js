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

/** Гибрид: работа идёт по снимку остатков, выгрузка и сверка — в фоне. */
const HYBRID_STATE = {
  ...OFFLINE_STATE,
  mode: 'hybrid',
  hybrid: true,
  pendingCount: 2,
  hybridStatus: { at: 1700000000000, pushed: 3, refreshed: 5, changes: 1, pending: 2, busy: false, error: '' },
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

test('гибрид: переключатель, фоновая метка и предупреждения видны на экране', async (t) => {
  const { w } = await render('1.4.0', HYBRID_STATE);
  t.after(() => w.close());
  const doc = w.document;

  assert.equal(doc.getElementById('hybrid-toggle').checked, true, 'переключатель гибрида не отмечен');
  assert.ok(doc.body.classList.contains('hybrid'), 'на body нет класса hybrid');
  assert.ok(doc.body.classList.contains('offline'), 'гибрид работает по локальному снимку — офлайн-признак тоже нужен');

  const label = doc.getElementById('hybrid-state');
  assert.equal(label.hidden, false, 'метка фонового режима скрыта');
  assert.match(label.textContent, /выгружено 3/);
  assert.match(label.textContent, /сверено 5/);
  assert.match(label.textContent, /в очереди 2/);
  assert.equal(label.classList.contains('warn'), false);

  const card = doc.getElementById('alerts');
  assert.equal(card.hidden, false, 'карточка предупреждений не показана');
  assert.equal(doc.querySelectorAll('#alerts-list .alert').length, 1);
  assert.match(doc.querySelector('#alerts-list .alert-head').textContent, /Расхождение остатков: 1/);
  assert.match(doc.querySelector('#alerts-list .alert-line').textContent, /было 98, стало 88/);
  assert.ok(doc.querySelector('#alerts-list .alert').classList.contains('alert-warn'));
});

test('гибрид: ошибка фона красит метку, а не молчит', async (t) => {
  const broken = {
    ...HYBRID_STATE,
    hybridStatus: { at: 1, pushed: 0, refreshed: 0, changes: 0, pending: 2, error: 'Нет связи с сервером МойСклад', busy: false },
    alerts: [],
    alertSeq: 4,
  };
  const { w } = await render('1.4.0', broken);
  t.after(() => w.close());
  const doc = w.document;

  const label = doc.getElementById('hybrid-state');
  assert.equal(label.hidden, false);
  assert.equal(label.classList.contains('warn'), true, 'ошибка фона должна выделяться');
  assert.match(label.textContent, /Нет связи с сервером МойСклад/);
  assert.equal(doc.getElementById('alerts').hidden, true, 'пустая карточка предупреждений не нужна');
});

test('гибрид: включение и выключение идут командой на сервер', async (t) => {
  const { w } = await render('1.4.0', OFFLINE_STATE);
  t.after(() => w.close());
  const doc = w.document;
  const toggle = doc.getElementById('hybrid-toggle');
  assert.equal(toggle.checked, false, 'в обычном офлайне гибрид выключен');
  assert.equal(doc.getElementById('hybrid-state').hidden, true);
  assert.equal(doc.getElementById('alerts').hidden, true);

  w.__calls.length = 0;
  toggle.checked = true;
  toggle.dispatchEvent(new w.Event('change'));
  await new Promise((resolve) => setTimeout(resolve, 50));

  const sent = w.__calls.filter((call) => call.url.includes('/api/mode'));
  assert.equal(sent.length, 1, 'переключатель должен отправлять одну команду режима');
  assert.equal(sent[0].method, 'POST');
  assert.deepEqual(JSON.parse(sent[0].body), { mode: 'hybrid' });
});

test('предупреждения скрываются кнопкой', async (t) => {
  const { w } = await render('1.4.0', HYBRID_STATE);
  t.after(() => w.close());
  const doc = w.document;

  w.__calls.length = 0;
  doc.getElementById('alerts-close').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 50));

  const cleared = w.__calls.filter((call) => call.url.includes('/api/alerts/clear'));
  assert.equal(cleared.length, 1, 'кнопка должна просить сервер сбросить предупреждения');
  assert.equal(cleared[0].method, 'POST');
});
