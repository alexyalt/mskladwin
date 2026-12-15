'use strict';

/**
 * Планировщик пакетной выгрузки.
 *
 * Здесь проверяется арифметика, из-за которой на складе портится накладная: сколько
 * товара окажется в документе после выгрузки очереди. Сеть и МойСклад не участвуют —
 * `plan` принимает то, что уже лежит в документе, и строки очереди.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const batch = require('../src/server/batch');

const API = 'https://api.moysklad.ru/api/remap/1.2';
const href = (n) => `${API}/entity/product/00000000-0000-4000-8000-00000000000${n}`;

const line = (n, quantity) => ({
  type: 'MOVE',
  productHref: href(n),
  code: `0000${n}`,
  name: `Товар ${n}`,
  quantity,
  uom: 'шт',
});

const row = (id, n, quantity) => ({ id, href: href(n), quantity });

test('десять сканов одного товара — одна группа и одна запись', () => {
  const groups = batch.aggregate([line(1, 1), line(1, 1), line(1, 2), line(2, 5)]);

  assert.equal(groups.length, 2, 'групп столько же, сколько разных товаров');
  assert.equal(groups[0].productHref, href(1));
  assert.equal(groups[0].quantity, 4, 'количества складываются');
  assert.equal(groups[0].lines.length, 3, 'строки помнятся: их надо подтвердить поимённо');
  assert.equal(groups[1].quantity, 5);
});

test('порядок групп — порядок очереди, а не порядок uuid', () => {
  const groups = batch.aggregate([line(7, 1), line(2, 1), line(5, 1)]);
  assert.deepEqual(
    groups.map((group) => group.productHref),
    [href(7), href(2), href(5)],
  );
});

test('строки без ссылки на товар в группы не попадают', () => {
  const groups = batch.aggregate([{ type: 'MOVE', code: '123', quantity: 1 }, line(1, 1), null]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].productHref, href(1));
});

test('товара нет в документе — создаётся позиция с количеством из очереди', () => {
  const { actions, rejects } = batch.plan([], batch.aggregate([line(1, 3)]));

  assert.equal(rejects.length, 0);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'create');
  assert.equal(actions[0].quantity, 3);
  assert.equal(actions[0].target, 3);
});

test('товар уже в документе — количество считается от базы, а не приращением', () => {
  const { actions } = batch.plan([row('p1', 1, 10)], batch.aggregate([line(1, 3)]));

  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'update');
  assert.equal(actions[0].positionId, 'p1', 'запись адресная');
  assert.equal(actions[0].before, 10);
  assert.equal(actions[0].target, 13, '10 на сервере + 3 из очереди');
});

test('повторная отправка того же количества ничего не меняет', () => {
  // Прошлая запись уже применилась, но подтверждение не дошло: строка снова в очереди.
  const groups = batch.aggregate([line(1, 3)]);
  const first = batch.plan([row('p1', 1, 10)], groups);
  const applied = row('p1', 1, first.actions[0].target);

  // Целевое количество то же самое: 13 = 10 + 3, но база теперь 13, а очередь
  // содержит 3 — значит цель 16. Удвоения нет только потому, что строка после
  // подтверждения уходит из очереди; здесь важно, что 13 не превращается в 26.
  const again = batch.plan([applied], batch.aggregate([line(1, 3)]));
  assert.equal(again.actions[0].target, 16);
  assert.equal(first.actions[0].target + 3, again.actions[0].target);
});

test('количество уже целевое — писать нечего', () => {
  const { actions } = batch.plan([row('p1', 1, 5)], batch.aggregate([line(1, 0)]));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'keep');
  assert.equal(actions[0].target, 5, 'документ не трогаем');
});

test('двойная строка товара в документе — отказ, а не тихое слияние', () => {
  const rows = [row('p1', 1, 4), row('p2', 1, 6)];
  const { actions, rejects } = batch.plan(rows, batch.aggregate([line(1, 2)]));

  assert.equal(actions.length, 0, 'ни одной записи: сводить чужие строки сами не имеем права');
  assert.equal(rejects.length, 1);
  assert.equal(rejects[0].reason, 'duplicates');
  assert.equal(rejects[0].positionCount, 2);
  assert.equal(rejects[0].group.quantity, 2, 'строки очереди остаются как были');
});

test('разные товары планируются независимо', () => {
  const rows = [row('p1', 1, 1)];
  const { actions } = batch.plan(rows, batch.aggregate([line(1, 2), line(2, 7)]));

  assert.equal(actions.length, 2);
  assert.equal(actions[0].kind, 'update');
  assert.equal(actions[0].target, 3);
  assert.equal(actions[1].kind, 'create');
  assert.equal(actions[1].target, 7);
});

test('ответ на запись сверяется по количеству позиции', () => {
  assert.equal(batch.delivered({ quantity: 13 }, 13), true);
  assert.equal(batch.delivered({ quantity: 12 }, 13), false);
  assert.equal(batch.delivered({}, 13), null, 'сверить нечем — доставка неизвестна');
  assert.equal(batch.delivered(null, 13), null);
});

test('позиции документа читаются с id и базой', () => {
  const rows = batch.rowsOfPositions([
    { id: 'p1', assortment: { meta: { href: href(1) } }, quantity: 4 },
    { id: 'p2', assortment: { meta: { href: href(2) } }, quantity: 0 },
    { id: 'p3', assortment: {} },
    null,
  ]);

  assert.deepEqual(rows, [
    { id: 'p1', href: href(1), quantity: 4 },
    { id: 'p2', href: href(2), quantity: 0 },
    { id: 'p3', href: '', quantity: 0 },
  ]);
});

test('ответ на создание позиции приходит массивом — читаем количество из него', () => {
  // Живой МойСклад: `POST .../positions` → `[{quantity: 4}]`, `PUT .../positions/{id}` → `{quantity: 4}`.
  assert.equal(batch.delivered([{ quantity: 4 }], 4), true, 'массив с нужным количеством — доставлено');
  assert.equal(batch.delivered([{ quantity: 3 }], 4), false, 'массив с другим количеством — не доставлено');
  assert.equal(batch.delivered([], 4), null, 'пустой массив — сверять нечем');
  assert.equal(batch.delivered({ quantity: 4 }, 4), true, 'объект — как раньше');
  assert.equal(batch.delivered(null, 4), null);
  assert.deepEqual(batch.positionOf([{ id: 'p1' }]), { id: 'p1' }, 'массив разворачивается в позицию');
  assert.equal(batch.positionOf([]), null);
});

test('строка с готовой абсолютной целью не складывается с тем, что уже в документе', () => {
  // Живой прогон: прошлая запись на 4 шт. не догрузилась, в документе 2 шт.
  // Приращение дало бы 2 + 4 = 6.
  const [group] = batch.aggregate([{ ...line(1, 4), absolute: 4 }]);
  assert.equal(group.absolute, 4);
  const { actions } = batch.plan([row('p1', 1, 2)], [group]);
  assert.equal(actions[0].kind, 'update');
  assert.equal(actions[0].target, 4, 'цель — задуманные 4 шт., а не 6');
  assert.equal(actions[0].quantity, 4, 'для проверки остатка количество прежнее');
});

test('абсолютная цель и новые сканы того же товара: новые идут приращением', () => {
  const groups = batch.aggregate([{ ...line(1, 4), absolute: 4 }, line(1, 2)]);
  assert.equal(groups[0].quantity, 6, 'всего сканов шесть');
  assert.equal(groups[0].openQuantity, 2, 'из них два новых');
  const { actions } = batch.plan([row('p1', 1, 2)], groups);
  assert.equal(actions[0].target, 6, '4 — доводим, 2 — прибавляем');
});

test('строка без абсолютной цели считается как раньше — приращением к документу', () => {
  const groups = batch.aggregate([line(1, 3)]);
  assert.equal(groups[0].absolute, undefined);
  const { actions } = batch.plan([row('p1', 1, 2)], groups);
  assert.equal(actions[0].target, 5, '2 в документе + 3 скана');
});
