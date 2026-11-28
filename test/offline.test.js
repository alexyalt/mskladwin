'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const offline = require('../src/server/offline');
const { DocumentType } = require('../src/server/model');

function snapshotWithItems() {
  return offline.normalizeSnapshot({
    moveId: 'm1',
    moveName: 'П1',
    sourceName: 'Основной склад',
    targetName: 'Первый',
    items: [
      { href: 'p1', name: 'Товар 1', code: '00001', article: 'A1', barcode: '2000000000001', uom: 'шт', sourceQty: 10, targetQty: 0 },
      { href: 'p2', name: 'Товар 2', code: '00002', article: 'A2', barcode: '2000000000002', uom: 'шт', sourceQty: 3, targetQty: 5 },
    ],
  });
}

const line = (type, href, quantity, code = '00001') => ({
  type,
  productHref: href,
  code,
  name: 'Товар',
  quantity,
  uom: 'шт',
});

test('сводки пересчитываются при нормализации', () => {
  const snap = snapshotWithItems();
  assert.equal(snap.sourceCount, 2);
  assert.equal(snap.sourceTotal, 13);
  assert.equal(snap.targetCount, 1);
  assert.equal(snap.targetTotal, 5);
});

test('перемещение снимает с источника и добавляет цели', () => {
  const snap = offline.withPending(
    snapshotWithItems(),
    line(DocumentType.MOVE, 'p1', 4),
  );
  assert.equal(offline.sourceQty(snap, 'p1'), 6);
  assert.equal(offline.targetQty(snap, 'p1'), 4);
  assert.equal(snap.pending.length, 1);
});

test('оприходование увеличивает источник, цель не трогает', () => {
  const snap = offline.withPending(
    snapshotWithItems(),
    line(DocumentType.SUPPLY, 'p1', 7),
  );
  assert.equal(offline.sourceQty(snap, 'p1'), 17);
  assert.equal(offline.targetQty(snap, 'p1'), 0);
});

test('списание уменьшает источник, цель не трогает', () => {
  const snap = offline.withPending(
    snapshotWithItems(),
    line(DocumentType.LOSS, 'p1', 2),
  );
  assert.equal(offline.sourceQty(snap, 'p1'), 8);
  assert.equal(offline.targetQty(snap, 'p1'), 0);
});

test('офлайн-оприходование доступно для списания сразу', () => {
  let snap = snapshotWithItems();
  snap = offline.withPending(snap, line(DocumentType.SUPPLY, 'p3', 5, '00003'));
  // товара нет в базовом снимке, но оприходование создаёт остаток
  assert.equal(offline.available(snap, 'p3'), 5);
  snap = offline.withPending(snap, line(DocumentType.LOSS, 'p3', 4, '00003'));
  assert.equal(offline.available(snap, 'p3'), 1);
});

test('операции одного типа и товара суммируются в одну строку очереди', () => {
  let snap = snapshotWithItems();
  snap = offline.withPending(snap, line(DocumentType.MOVE, 'p1', 2));
  snap = offline.withPending(snap, line(DocumentType.MOVE, 'p1', 3));
  assert.equal(snap.pending.length, 1);
  assert.equal(snap.pending[0].quantity, 5);
  // разные типы — разные строки
  snap = offline.withPending(snap, line(DocumentType.LOSS, 'p1', 1));
  assert.equal(snap.pending.length, 2);
});

test('withoutPendingType снимает частично и удаляет строку целиком', () => {
  let snap = offline.withPending(snapshotWithItems(), line(DocumentType.MOVE, 'p1', 5));
  snap = offline.withoutPendingType(snap, DocumentType.MOVE, 'p1', 2);
  assert.equal(snap.pending[0].quantity, 3);
  snap = offline.withoutPendingType(snap, DocumentType.MOVE, 'p1', 3);
  assert.equal(snap.pending.length, 0);
  // после возврата очереди остаток вернулся к базовому
  assert.equal(offline.sourceQty(snap, 'p1'), 10);
  assert.equal(offline.targetQty(snap, 'p1'), 0);
});

test('baked переносит операцию в базовый остаток', () => {
  let snap = offline.withPending(snapshotWithItems(), line(DocumentType.MOVE, 'p1', 4));
  snap = offline.baked(snap, line(DocumentType.MOVE, 'p1', 4));
  assert.equal(snap.pending.length, 0);
  const item = snap.items.find((i) => i.href === 'p1');
  assert.equal(item.sourceQty, 6);
  assert.equal(item.targetQty, 4);
  // живой остаток не изменился: операция просто перестала быть неотправленной
  assert.equal(offline.sourceQty(snap, 'p1'), 6);
});

test('effective показывает живые остатки, не меняя базовых', () => {
  const base = snapshotWithItems();
  const snap = offline.withPending(base, line(DocumentType.MOVE, 'p1', 4));
  const live = offline.effective(snap);
  assert.equal(live.sourceTotal, 9);
  assert.equal(live.targetTotal, 9);
  assert.equal(base.sourceTotal, 13);
});

test('findItem: приоритет штрихкод → код → артикул', () => {
  const snap = snapshotWithItems();
  assert.equal(offline.findItem(snap, '2000000000002').href, 'p2');
  assert.equal(offline.findItem(snap, '00002').href, 'p2');
  assert.equal(offline.findItem(snap, 'A2').href, 'p2');
  assert.equal(offline.findItem(snap, '  00001 ').href, 'p1');
  assert.equal(offline.findItem(snap, ''), null);
  assert.equal(offline.findItem(snap, 'нет-такого'), null);
});

test('argument of barcode wins over code if equal', () => {
  const snap = offline.normalizeSnapshot({
    items: [
      { href: 'x', code: '111', barcode: '', sourceQty: 1, targetQty: 0 },
      { href: 'y', code: '', barcode: '111', sourceQty: 1, targetQty: 0 },
    ],
  });
  assert.equal(offline.findItem(snap, '111').href, 'y');
});

test('выгрузка: порядок оприходование → списание → перемещение, формат X;код;кол-во;;', () => {
  const pending = [
    line(DocumentType.MOVE, 'p1', 2, '00001'),
    line(DocumentType.SUPPLY, 'p2', 3, '00002'),
    line(DocumentType.LOSS, 'p1', 1, '00001'),
    line(DocumentType.SUPPLY, 'p2', 0.5, '00003'),
  ];
  const rows = offline.exportRows(pending);
  assert.deepEqual(rows, ['О;00002;3;;', 'О;00003;0.5;;', 'С;00001;1;;', 'П;00001;2;;']);
  assert.equal(offline.exportText(pending).split('\n').length, 4);
});

test('нормализация отбрасывает битые позиции и не падает на пустом входе', () => {
  const snap = offline.normalizeSnapshot(null);
  assert.deepEqual(snap.items, []);
  assert.deepEqual(snap.pending, []);
  const dirty = offline.normalizeSnapshot({
    items: [{ href: '' }, { href: 'a', sourceQty: 'много' }, null],
    pending: [{ type: 'НЕТ', productHref: 'a', quantity: 1 }, { type: 'MOVE', productHref: 'a', quantity: 0 }],
  });
  assert.equal(dirty.items.length, 1);
  assert.equal(dirty.items[0].sourceQty, 0);
  assert.equal(dirty.pending.length, 0);
});
