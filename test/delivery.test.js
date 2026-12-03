'use strict';

/**
 * Подтверждение доставки при выгрузке очереди.
 *
 * Главная опасность офлайн-режима — не «не отправилось», а «отправилось дважды». Таймаут на `PUT`
 * не говорит, применил ли сервер позицию: повторная отправка вслепую задваивает товар в документе,
 * а удаление строки из очереди теряет её. Поэтому строка с неизвестным исходом остаётся в очереди
 * с меткой `delivery`, а следующая синхронизация сначала спрашивает документ.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const offline = require('../src/server/offline');
const { DocumentRepository } = require('../src/server/documents');
const { ApiError } = require('../src/server/moysklad');
const { DocumentType, LIMITS, M } = require('../src/server/model');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const HREF = `${API}/entity/product/00000000-0000-4000-8000-000000000001`;
const OTHER = `${API}/entity/product/00000000-0000-4000-8000-000000000002`;
const STORE = `${API}/entity/store/00000000-0000-4000-8000-0000000000s1`.replace('s1', '01');
const TARGET = `${API}/entity/store/00000000-0000-4000-8000-000000000002`;

const move = {
  type: DocumentType.MOVE,
  id: 'd1',
  name: 'Перемещение 1',
  store: { href: STORE, name: 'Основной склад' },
  target: { href: TARGET, name: 'Первый склад' },
};
const docs = { [DocumentType.MOVE]: move };

const line = (quantity = 2) => ({
  type: DocumentType.MOVE,
  productHref: HREF,
  code: '00001',
  name: 'Товар',
  quantity,
  uom: 'шт',
});

const position = (href, quantity) => ({ assortment: { meta: { href, type: 'product' } }, quantity });

/**
 * Заглушка API. `write` описывает поведение `PUT`:
 * - `apply` — позиция применяется, ответ содержит позиции;
 * - `apply-timeout` — применяется, но ответ не доходит (таймаут после записи);
 * - `timeout` — запрос теряется, позиция не применяется;
 * - `silent` — 200 без позиций (сверить нечем);
 * - `other` — 200, но в документе чужой товар (запись не применилась).
 */
function makeApi(options = {}) {
  const state = { positions: [], writes: 0, reads: 0 };
  const asResponse = () => ({ applicable: false, positions: { rows: state.positions.map((p) => ({ ...p })) } });
  const apply = (body) => {
    const rows = (body && Array.isArray(body.positions) ? body.positions : []).map((p) => ({
      assortment: p.assortment,
      quantity: p.quantity,
    }));
    state.positions = rows;
  };

  return {
    state,
    async assortment() {
      return {
        rows: [
          { meta: { href: HREF, type: 'product' }, name: 'Товар', code: '00001' },
        ],
      };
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
    async updateDocument(apiName, id, body) {
      state.writes += 1;
      // `writes` — сценарий по вызовам (проверка сброса счётчика «неизвестных исходов»).
      const seq = options.writes;
      const mode = seq ? seq[Math.min(state.writes - 1, seq.length - 1)] : options.write || 'apply';
      if (mode === 'timeout') throw new ApiError(M.noConnection);
      if (mode === 'apply-timeout') {
        apply(body);
        throw new ApiError(M.noConnection);
      }
      if (mode === 'silent') {
        apply(body);
        return {};
      }
      if (mode === 'other') {
        return { applicable: false, positions: { rows: [position(OTHER, 5)] } };
      }
      apply(body);
      return asResponse();
    },
  };
}

/** Прогон очереди: возвращает итог и всё, что ушло в колбэки. */
async function push(api, pending) {
  const repository = new DocumentRepository(api);
  const seen = { sent: [], retained: [], unconfirmed: [] };
  const outcome = await repository.pushPending(docs, pending, {
    onSent: (l) => seen.sent.push(l),
    onRetained: (l) => seen.retained.push(l),
    onUnconfirmed: (l) => seen.unconfirmed.push(l),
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

  assert.equal(api.state.writes, writesBefore, 'повторного PUT быть не должно');
  assert.equal(second.outcome.sent, 1, 'строка считается доставленной по факту в документе');
  assert.equal(second.seen.sent[0].quantity, 2);
  assert.equal(second.outcome.unconfirmed.length, 0);
});

test('сервер запись не применил: остаток отправляется обычной записью', async () => {
  const api = makeApi({ write: 'timeout' });
  const first = await push(api, [line(2)]);
  const marked = first.outcome.unconfirmed[0].line;

  // Связь вернулась, документ пуст — позицию надо отправить.
  api.updateDocument = async (apiName, id, body) => {
    api.state.writes += 1;
    api.state.positions = (body.positions || []).map((p) => ({ assortment: p.assortment, quantity: p.quantity }));
    return { applicable: false, positions: { rows: api.state.positions.map((p) => ({ ...p })) } };
  };

  const second = await push(api, [marked]);
  assert.equal(second.outcome.sent, 1, 'после сверки строка уходит обычным порядком');
  assert.equal(second.seen.sent[0].quantity, 2);
  assert.equal(api.state.positions.length, 1);
  assert.equal(api.state.positions[0].quantity, 2, 'товар записан ровно один раз');
});

test('прошлая запись применилась частично: подтверждённая часть запекается, остаток уходит', async () => {
  const api = makeApi({ write: 'apply' });
  // Документ уже содержит 1 шт. из двух: значит, прошлая запись дошла наполовину.
  api.state.positions = [position(HREF, 2)];
  const marked = { ...line(2), delivery: { before: 1, expect: 2 } };

  const { outcome, seen } = await push(api, [marked]);
  assert.equal(seen.retained.length, 1, 'остаток передаётся с обновлённым количеством');
  assert.equal(seen.retained[0].quantity, 1);
  assert.equal(seen.retained[0].delivery, undefined, 'метка снимается: дальше обычная запись');
  assert.equal(outcome.sent, 2, 'в итог идут и подтверждённая часть, и отправленная');
  assert.equal(api.state.positions[0].quantity, 3);
});

test('сервер ответил без позиций: строка считается отправленной, а не потерянной', async () => {
  const api = makeApi({ write: 'silent' });
  const { outcome } = await push(api, [line(2)]);
  assert.equal(outcome.sent, 1, 'сверить нечем — молча терять строку нельзя');
  assert.equal(outcome.unconfirmed.length, 0);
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
  const lines = [line(1), line(2), line(3), line(4), line(5), line(6)];
  const { outcome } = await push(api, lines);

  assert.equal(api.state.writes, LIMITS.SYNC_STALL_LIMIT, 'попыток ровно столько, сколько разрешено до остановки');
  assert.equal(outcome.unconfirmed.length, LIMITS.SYNC_STALL_LIMIT, 'каждая попытка оставила строку в очереди с меткой');
  assert.match(outcome.stopped, /Выгрузка остановлена/, 'пользователю сказано, почему прогон прерван');
  // Строки, до которых не дошли, не тронуты: они уйдут следующей синхронизацией как есть.
  assert.equal(outcome.sent, 0);
  assert.equal(outcome.failed.length, 0);
});

test('удачная запись сбрасывает счётчик: редкие обрывы не останавливают выгрузку', async () => {
  const api = makeApi({ writes: ['timeout', 'apply'] });
  const lines = [line(1), line(1), line(1), line(1), line(1)];
  const { outcome } = await push(api, lines);

  assert.equal(outcome.stopped, '', 'обрывы не подряд — прогон продолжается');
  assert.equal(api.state.writes, 5, 'каждая строка получила свою попытку');
  assert.equal(outcome.sent, 4, 'остальные записи прошли и подтверждены');
  assert.equal(outcome.unconfirmed.length, 1, 'оборванная строка осталась в очереди с меткой');
});
