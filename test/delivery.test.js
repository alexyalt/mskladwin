'use strict';

/**
 * Подтверждение доставки при выгрузке очереди.
 *
 * Главная опасность офлайн-режима — не «не отправилось», а «отправилось дважды».
 * Таймаут на записи не говорит, применил ли сервер позицию: повторная отправка
 * вслепую задваивает товар в документе, а удаление строки из очереди теряет её.
 * Поэтому строка с неизвестным исходом остаётся в очереди с меткой `delivery`,
 * а следующая синхронизация сначала спрашивает документ.
 *
 * С 2.0.0 количество в записи абсолютное (`PUT .../positions/{id}`), а не
 * приращение, поэтому проверять доставку можно по ответу на саму запись — отдельный
 * `GET` документа не нужен. Метка `delivery` осталась ровно для случая, когда ответа
 * нет вовсе.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const offline = require('../src/server/offline');
const batch = require('../src/server/batch');
const { DocumentRepository } = require('../src/server/documents');
const { ApiError } = require('../src/server/moysklad');
const { DocumentType, LIMITS, M } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const HREF = `${API}/entity/product/00000000-0000-4000-8000-000000000001`;
const OTHER = `${API}/entity/product/00000000-0000-4000-8000-000000000002`;
const STORE = `${API}/entity/store/00000000-0000-4000-8000-000000000001`;
const TARGET = `${API}/entity/store/00000000-0000-4000-8000-000000000002`;

const move = {
  type: DocumentType.MOVE,
  id: 'd1',
  name: 'Перемещение 1',
  store: { href: STORE, name: 'Основной склад' },
  target: { href: TARGET, name: 'Первый склад' },
};
const docs = { [DocumentType.MOVE]: move };

const nth = (n) => `${API}/entity/product/00000000-0000-4000-8000-00000000000${n}`;

const line = (quantity = 2, productHref = HREF) => ({
  type: DocumentType.MOVE,
  productHref,
  code: '00001',
  name: 'Товар',
  quantity,
  uom: 'шт',
});

const position = (id, href, quantity) => ({
  id,
  assortment: { meta: { href, type: 'product' } },
  quantity,
});

/**
 * Заглушка API. `write` описывает поведение записи позиции:
 * - `apply` — позиция применяется, ответ содержит её количество;
 * - `apply-timeout` — применяется, но ответ не доходит (таймаут после записи);
 * - `timeout` — запрос теряется, позиция не применяется;
 * - `silent` — 200 без количества (сверить нечем);
 * - `other` — 200, но количество в ответе чужое (запись не применилась);
 * - `apply-array` — как живой МойСклад: `POST .../positions` отвечает массивом.
 *
 * `writes` — сценарий по вызовам, для проверки сброса счётчика «неизвестных исходов».
 */
function makeApi(options = {}) {
  const state = { positions: [], writes: 0, reads: 0, nextId: 1 };
  const snapshot = () => state.positions.map((p) => ({ ...p }));
  const asResponse = () => ({ applicable: false, positions: { rows: snapshot() } });

  const mode = () => {
    const seq = options.writes;
    if (!seq) return options.write || 'apply';
    return seq[Math.min(state.writes - 1, seq.length - 1)];
  };

  const write = (positionId, body) => {
    state.writes += 1;
    const current = mode();
    if (current === 'timeout') throw new ApiError(M.noConnection);
    if (current === 'other') return { quantity: 99 };
    const quantity = typeof body.quantity === 'number' ? body.quantity : 0;
    let applied;
    if (positionId) {
      for (const row of state.positions) {
        if (row.id === positionId) row.quantity = quantity;
      }
      applied = state.positions.find((row) => row.id === positionId) || { quantity };
    } else {
      applied = {
        id: `p${state.nextId}`,
        assortment: body.assortment,
        quantity,
      };
      state.nextId += 1;
      state.positions.push(applied);
    }
    if (current === 'apply-timeout') throw new ApiError(M.noConnection);
    // Живой МойСклад отвечает на создание позиции массивом, а на изменение — объектом.
    if (current === 'apply-array') return [{ ...applied }];
    if (current === 'silent') return {};
    return { ...applied };
  };

  return {
    state,
    async assortment() {
      return { rows: [{ meta: { href: HREF, type: 'product' }, name: 'Товар', code: '00001' }] };
    },
    async uoms() {
      return { rows: [] };
    },
    async store() {
      return { name: 'Склад' };
    },
    async stock() {
      return { rows: [{ stock: 100 }] };
    },
    async document() {
      state.reads += 1;
      if (options.readFails) throw new ApiError(M.noConnection);
      return asResponse();
    },
    async positionPut(apiName, id, positionId, body) {
      return write(positionId, body);
    },
    async positionPost(apiName, id, body) {
      return write('', body);
    },
  };
}

/** Прогон очереди: возвращает итог и всё, что ушло в колбэки. */
async function push(api, pending, hooks = {}) {
  const repository = new DocumentRepository(api);
  const seen = { sent: [], retained: [], unconfirmed: [] };
  const outcome = await repository.pushPending(docs, pending, {
    onSent: (l) => seen.sent.push(l),
    onRetained: (l) => seen.retained.push(l),
    onUnconfirmed: (l) => seen.unconfirmed.push(l),
    ...hooks,
  });
  return { outcome, seen, repository };
}

test('таймаут на записи: строка остаётся в очереди с меткой, а не уходит молча', async () => {
  const api = makeApi({ write: 'timeout' });
  const { outcome } = await push(api, [line(2)]);

  assert.equal(outcome.sent, 0, 'неподтверждённую запись нельзя считать отправленной');
  assert.equal(outcome.failed.length, 0, 'это не отказ сервера, а неизвестный исход');
  assert.equal(outcome.unconfirmed.length, 1);
  assert.deepEqual(outcome.unconfirmed[0].line.delivery, { before: 0, expect: 2 });
});

test('метка «исход неизвестен» доживает до следующей синхронизации через файл', async () => {
  const snapshot = offline.normalizeSnapshot({ pending: [{ ...line(2), delivery: { before: 0, expect: 2 } }] });
  assert.deepEqual(snapshot.pending[0].delivery, { before: 0, expect: 2 }, 'метка читается из снимка');

  // Снимок без метки — старый файл: поле просто отсутствует, ничего не падает.
  const old = offline.normalizeSnapshot({ pending: [line(2)] });
  assert.equal(old.pending[0].delivery, undefined);

  // Мусор в поле не превращается в метку.
  const garbage = offline.normalizeSnapshot({ pending: [{ ...line(2), delivery: { before: 0, expect: 0 } }] });
  assert.equal(garbage.pending[0].delivery, undefined);
});

test('повторная синхронизация видит применённую ранее запись и не задваивает её', async () => {
  const api = makeApi({ write: 'apply-timeout' });
  const first = await push(api, [line(2)]);
  assert.equal(first.outcome.sent, 0);
  const marked = first.outcome.unconfirmed[0].line;
  assert.deepEqual(marked.delivery, { before: 0, expect: 2 });

  // Сервер позицию применил; вторая попытка должна это увидеть и НЕ писать снова.
  const writesBefore = api.state.writes;
  const second = await push(api, [marked]);

  assert.equal(api.state.writes, writesBefore, 'повторной записи быть не должно');
  assert.equal(second.outcome.sent, 1, 'строка считается доставленной по факту в документе');
  assert.equal(second.seen.sent[0].quantity, 2);
  assert.equal(second.outcome.unconfirmed.length, 0);
});

test('сервер запись не применил: остаток отправляется обычной записью', async () => {
  const api = makeApi({ write: 'timeout' });
  const first = await push(api, [line(2)]);
  const marked = first.outcome.unconfirmed[0].line;

  // Связь вернулась, документ пуст — позицию надо отправить.
  api.positionPost = async (apiName, id, body) => {
    api.state.writes += 1;
    const created = { id: `p${api.state.nextId}`, assortment: body.assortment, quantity: body.quantity };
    api.state.nextId += 1;
    api.state.positions.push(created);
    return { ...created };
  };

  const second = await push(api, [marked]);
  assert.equal(second.outcome.sent, 1, 'после сверки строка уходит обычным порядком');
  assert.equal(second.seen.sent[0].quantity, 2);
  assert.equal(api.state.positions.length, 1);
  assert.equal(api.state.positions[0].quantity, 2, 'товар записан ровно один раз');
});

test('прошлая запись легла не полностью: количество доводится до задуманного, а не прибавляется', async () => {
  const api = makeApi({ write: 'apply' });
  // В документе 2 шт. из задуманных 4: прошлая запись на 4 шт. не догрузилась.
  // Правильный итог — 4. Живой прогон показал, что при счёте остатка приращением
  // (2 + 4) в документ уезжает 6: чужая правка складывалась с нашими сканами.
  api.state.positions = [position('p1', HREF, 2)];
  const marked = { ...line(4), delivery: { before: 0, expect: 4 } };

  const { outcome, seen } = await push(api, [marked]);
  assert.equal(seen.retained.length, 1, 'остаток передаётся обычной записью');
  assert.equal(seen.retained[0].quantity, 4, 'в остатке — непокрытые 4 шт.');
  assert.equal(seen.retained[0].delivery, undefined, 'метка снимается: дальше обычная запись');
  assert.equal(seen.retained[0].absolute, 4, 'цель записи остаётся абсолютной');
  assert.equal(outcome.sent, 1);
  assert.equal(api.state.positions[0].quantity, 4, 'в документе задуманные 4 шт.');
});

test('ответ без количества: строка ждёт сверки, а не считается отправленной', async () => {
  const api = makeApi({ write: 'silent' });
  const { outcome } = await push(api, [line(2)]);

  assert.equal(outcome.sent, 0, 'сверить нечем — подтверждения нет');
  assert.equal(outcome.unconfirmed.length, 1, 'строка остаётся в очереди с меткой');
  assert.deepEqual(outcome.unconfirmed[0].line.delivery, { before: 0, expect: 2 });
});

test('позиции в документе меньше ожидаемого: запись не подтверждена и остаётся в очереди', async () => {
  const api = makeApi({ write: 'other' });
  const { outcome } = await push(api, [line(2)]);

  assert.equal(outcome.sent, 0);
  assert.equal(outcome.failed.length, 1);
  assert.match(outcome.failed[0].reason, /не подтвердил позицию/);
});

test('документ не читается: помеченная строка ждёт, метка не теряется', async () => {
  const api = makeApi({ readFails: true });
  const marked = { ...line(2), delivery: { before: 0, expect: 2 } };

  const { outcome } = await push(api, [marked]);
  assert.equal(outcome.sent, 0);
  assert.equal(outcome.unconfirmed.length, 1, 'строка остаётся в очереди до следующей сверки');
  assert.deepEqual(outcome.unconfirmed[0].line.delivery, { before: 0, expect: 2 });
});

test('строки без ссылки на товар считаются, а не теряются молча', () => {
  const snapshot = offline.normalizeSnapshot({
    pending: [line(2), { ...line(2), type: 'unknown' }, { ...line(2), productHref: '' }],
  });
  assert.equal(snapshot.pending.length, 1);
  assert.equal(snapshot.unreadable, 1, 'строка с известным типом и без ссылки попадает в счётчик');
});

test('мёртвая сеть: прогон останавливается после серии «неизвестных исходов», а не молотит очередь', async () => {
  const api = makeApi({ write: 'timeout' });
  const lines = [1, 2, 3, 4, 5, 6].map((n) => line(n, nth(n)));
  const { outcome } = await push(api, lines);

  assert.equal(api.state.writes, LIMITS.SYNC_STALL_LIMIT, 'попыток ровно столько, сколько разрешено до остановки');
  assert.equal(outcome.unconfirmed.length, LIMITS.SYNC_STALL_LIMIT, 'каждая попытка оставила строку в очереди с меткой');
  assert.match(outcome.stopped, /Выгрузка остановлена/, 'пользователю сказано, почему прогон прерван');
  // Строки, до которых не дошли, не тронуты: они уйдут следующей синхронизацией как есть.
  assert.equal(outcome.sent, 0);
  assert.equal(outcome.failed.length, 0);
});

test('успешная запись сбрасывает счётчик: редкие обрывы не останавливают выгрузку', async () => {
  const api = makeApi({ writes: ['timeout', 'apply', 'timeout', 'apply', 'apply'] });
  const lines = [1, 2, 3, 4, 5].map((n) => line(1, nth(n)));
  const { outcome } = await push(api, lines);

  assert.equal(outcome.stopped, '', 'обрывы не подряд — прогон продолжается');
  assert.equal(api.state.writes, 5, 'каждый товар получил свою попытку');
  assert.equal(outcome.sent, 3, 'остальные записи прошли и подтверждены');
  assert.equal(outcome.unconfirmed.length, 2, 'оборванные строки остались в очереди с меткой');
});

test('пакет: несколько сканов одного товара — одна запись вместо нескольких', async () => {
  const api = makeApi();
  const { outcome } = await push(api, [line(1), line(2), line(3)]);

  assert.equal(api.state.writes, 1, 'товар слит в одну позицию — один запрос');
  assert.equal(outcome.sent, 3, 'подтверждены все три строки очереди');
  assert.equal(api.state.positions.length, 1);
  assert.equal(api.state.positions[0].quantity, 6, 'в документе суммарное количество');
});

test('пакет: адресная запись не переписывает чужие позиции документа', async () => {
  const api = makeApi();
  api.state.positions = [position('p1', OTHER, 7)];

  const { outcome } = await push(api, [line(2)]);

  assert.equal(outcome.sent, 1);
  assert.equal(api.state.writes, 1);
  assert.deepEqual(
    api.state.positions.map((p) => [p.assortment.meta.href, p.quantity]),
    [
      [OTHER, 7],
      [HREF, 2],
    ],
    'чужая строка цела, наша дописана отдельно',
  );
});

test('остаток для перемещения берётся из снимка: запроса остатков нет', async () => {
  const api = makeApi();
  api.stock = async () => {
    throw new Error('запрос остатков на выгрузке не нужен');
  };
  const stockOf = () => ({ source: 5, target: 0 });

  const { outcome } = await push(api, [line(3)], { stockOf });

  assert.equal(outcome.sent, 1, 'остатка хватает — строка уходит');
  assert.equal(api.state.writes, 1);
});

test('остатка в снимке не хватает: строка остаётся в очереди с причиной, запись не идёт', async () => {
  const api = makeApi();
  const stockOf = () => ({ source: 2, target: 0 });

  const { outcome } = await push(api, [line(5)], { stockOf });

  assert.equal(outcome.sent, 0);
  assert.equal(outcome.failed.length, 1);
  assert.match(outcome.failed[0].reason, /Недостаточно товаров/);
  assert.equal(api.state.writes, 0, 'до сервера нерабочая строка не доходит');
});

test('товара нет в снимке: проверку остатка делает сервер, а не выгрузка', async () => {
  const api = makeApi();
  const stockOf = () => null;

  const { outcome } = await push(api, [line(2)], { stockOf });

  assert.equal(outcome.sent, 1, 'нет данных — не выдумываем отказ');
  assert.equal(api.state.writes, 1);
});

test('сотня сканов: запросов по числу товаров, а не по числу строк', async () => {
  // Реальный день кладовщика: 100 сканов, из них 60 разных товаров.
  const api = makeApi();
  let calls = 0;
  const count = (name) => {
    const original = api[name].bind(api);
    api[name] = (...args) => {
      calls += 1;
      return original(...args);
    };
  };
  for (const name of ['document', 'positionPut', 'positionPost', 'assortment', 'uoms', 'stock']) {
    count(name);
  }

  const pending = [];
  for (let i = 0; i < 100; i += 1) pending.push(line(1, nth((i % 60) + 1)));
  const { outcome } = await push(api, pending);

  assert.equal(outcome.sent, 100, 'подтверждены все строки очереди');
  assert.equal(calls, 61, 'одно чтение документа и по записи на товар: 60 + 1');
});

test('создание позиции: массив в ответе — это подтверждение, а не «исход неизвестен»', async () => {
  // Живой прогон 2.0.0 на тестовом аккаунте: `POST entity/{тип}/{id}/positions` отвечает
  // массивом `[{... quantity ...}]`. Пока ответ читался только как объект, каждая новая
  // позиция уходила в «unconfirmed», а после трёх таких подряд прогон останавливался —
  // очередь не выгружалась вовсе.
  const api = makeApi({ write: 'apply-array' });
  const pending = [line(2), line(1, nth(2)), line(3), line(1, nth(2))];
  const { outcome, repository } = await push(api, pending);

  assert.equal(outcome.unconfirmed.length, 0, 'ни одна строка не должна ждать сверки');
  assert.equal(outcome.sent, 4, 'все строки подтверждены в одном прогоне');
  assert.equal(api.state.writes, 2, 'два товара — две записи, а не четыре');
  assert.equal(api.state.positions.length, 2, 'дубликатов позиций нет');
  assert.equal(outcome.stopped, '', 'прогон не останавливается');

  // Кэш документа после записи должен содержать настоящие позиции: иначе следующая
  // позиция посчитает базу от нуля и перезапишет количество.
  const docJson = await repository.documentJson(docs[DocumentType.MOVE]);
  const rows = batch.rowsOfPositions(docJson.positions.rows);
  assert.equal(rows.length, 2);
  // В очереди четыре строки: два скана первого товара и два — второго.
  assert.equal(batch.positionQuantity(rows, HREF), 5, 'количество по первому товару');
  assert.equal(batch.positionQuantity(rows, nth(2)), 2, 'количество по второму товару');
});
