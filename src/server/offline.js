'use strict';

/**
 * Локальный снимок остатков и очередь неотправленных позиций — порт
 * `OfflineSnapshot` из Android-версии.
 *
 * `items` — базовый остаток, каким он был на сервере в момент последней
 * загрузки, плюс уже отправленные операции. `pending` — операции, которых на
 * сервере ещё нет. Текущий («живой») остаток = `items` + вклад всех `pending`.
 *
 * Так сделано намеренно: офлайн-оприходование сразу увеличивает остаток для
 * списания и перемещения, офлайн-списание его уменьшает, офлайн-перемещение
 * перекладывает товар на целевой склад. Успешная отправка «запекает»
 * изменение в базовый остаток (baked), снятие из очереди возвращает остаток
 * к базовому.
 *
 * Все функции чистые: принимают снимок, возвращают новый. Это позволяет
 * покрыть арифметику тестами без сети и без файлов.
 */

const { DocumentType, LIMITS, SYNC_ORDER, DOC } = require('./model');
const { formatQuantity } = require('./format');
const { normalizeCode } = require('./buh');

const EPS = LIMITS.EPSILON;

function emptySnapshot() {
  return {
    moveId: '',
    moveName: '',
    savedAt: 0,
    // Дата документа перемещения, на которую взяты остатки (`ГГГГ-ММ-ДД чч:мм:сс`).
    stockMoment: '',
    sourceName: '',
    targetName: '',
    sourceHref: '',
    targetHref: '',
    sourceCount: 0,
    sourceTotal: 0,
    targetCount: 0,
    targetTotal: 0,
    items: [],
    pending: [],
    // Сколько строк очереди пришлось отбросить при чтении файла: они без ссылки на товар.
    unreadable: 0,
  };
}

/**
 * Метка «исход записи неизвестен»: `before` — сколько товара было в документе до отправки,
 * `expect` — сколько должно было стать после. Читается из файла и с диска, поэтому
 * нормализуется отдельно: старые снимки её не содержат.
 */
function normalizeDelivery(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const before = Number(raw.before);
  const expect = Number(raw.expect);
  if (!Number.isFinite(before) || !Number.isFinite(expect) || expect <= 0) return undefined;
  return { before, expect };
}

/** Приводит загруженный из файла объект к полной форме: старые данные не должны ломать экран. */
function normalizeSnapshot(raw) {
  const base = emptySnapshot();
  if (!raw || typeof raw !== 'object') return base;
  const items = Array.isArray(raw.items)
    ? raw.items
        .filter((item) => item && typeof item.href === 'string' && item.href)
        .map((item) => ({
          href: item.href,
          name: String(item.name || ''),
          code: String(item.code || ''),
          article: String(item.article || ''),
          // Ключ сверки с бухгалтерским учётом: артикул без пробелов, верхним регистром.
          // Считается и для старых снимков, где поля ещё не было.
          buhCode: normalizeCode(item.buhCode || item.article || ''),
          barcode: String(item.barcode || ''),
          uom: String(item.uom || ''),
          sourceQty: Number(item.sourceQty) || 0,
          targetQty: Number(item.targetQty) || 0,
        }))
    : [];
  const rawPending = Array.isArray(raw.pending) ? raw.pending : [];
  // Строки с известным типом, но без ссылки на товар: отправить их нечем, но и молча терять нельзя —
  // счётчик уходит в итог синхронизации (`M.uploadUnreadable`).
  const unreadable = rawPending.filter(
    (line) => line && DOC[line.type] && !(typeof line.productHref === 'string' && line.productHref),
  ).length;
  const pending = rawPending
        .filter((line) => line && DOC[line.type] && typeof line.productHref === 'string' && line.productHref)
        .map((line) => ({
          type: line.type,
          productHref: line.productHref,
          code: String(line.code || ''),
          name: String(line.name || ''),
          quantity: Number(line.quantity) || 0,
          uom: String(line.uom || ''),
          // Метка «исход записи неизвестен»: сколько товара было в документе до отправки и сколько
          // должно было стать после. Живёт до первой сверки с документом (`settleDelivery`).
          delivery: normalizeDelivery(line.delivery),
          // Сторона склада, куда пишет документ этой строки. Очереди прежних версий её не знают —
          // там единственным складом считался источник пары.
          side: normalizeSide(line.side),
        }))
        .filter((line) => line.quantity > EPS);
  const snapshot = {
    ...base,
    moveId: String(raw.moveId || ''),
    moveName: String(raw.moveName || ''),
    savedAt: Number(raw.savedAt) || 0,
    stockMoment: String(raw.stockMoment || ''),
    sourceName: String(raw.sourceName || ''),
    targetName: String(raw.targetName || ''),
    sourceHref: plainHref(raw.sourceHref),
    targetHref: plainHref(raw.targetHref),
    items,
    pending,
    unreadable,
  };
  return recompute(snapshot);
}

/** Пересчёт сводок по складам: количество наименований и суммарное количество. */
function recompute(snapshot) {
  const items = snapshot.items || [];
  return {
    ...snapshot,
    sourceCount: items.filter((item) => item.sourceQty > EPS).length,
    sourceTotal: items.reduce((sum, item) => sum + item.sourceQty, 0),
    targetCount: items.filter((item) => item.targetQty > EPS).length,
    targetTotal: items.reduce((sum, item) => sum + item.targetQty, 0),
  };
}

/**
 * Сторона склада в паре перемещения «ИЗ» → «В».
 *
 * Снимок приложения — это пара складов. Списание и оприходование умеют смотреть на любой из двух,
 * но не на третий: `NONE` значит «склад вне пары», и остаток по нему неизвестен — ни сторожить,
 * ни править учёт по нему нельзя.
 */
const SIDE = Object.freeze({ SOURCE: 'source', TARGET: 'target', NONE: 'none' });

/** Ссылка без строки запроса: `meta.href` иногда приходит с `?expand=...`. */
function plainHref(value) {
  return String(value || '').split('?')[0];
}

/** Сторона из строки очереди; всё незнакомое считается источником — как было до 2.0.1. */
function normalizeSide(value) {
  if (value === SIDE.TARGET) return SIDE.TARGET;
  if (value === SIDE.NONE) return SIDE.NONE;
  return SIDE.SOURCE;
}

/**
 * Сторона, на которую пишет документ со складом `storeHref`.
 *
 * Снимок старого формата складов не знает — для него сохраняется прежнее допущение (источник).
 * Если склад документа не совпал ни с одним из пары, вернётся `NONE`: книга по нему не ведётся.
 */
function sideOf(snapshot, storeHref) {
  const href = plainHref(storeHref);
  if (!href) return SIDE.SOURCE;
  if (plainHref(snapshot.targetHref) === href) return SIDE.TARGET;
  if (plainHref(snapshot.sourceHref) === href) return SIDE.SOURCE;
  if (!snapshot.sourceHref && !snapshot.targetHref) return SIDE.SOURCE;
  return SIDE.NONE;
}

/** Вклад операции в остаток склада-источника («ИЗ»). */
function sourceEffect(line) {
  if (line.type === DocumentType.MOVE) return -line.quantity;
  if (normalizeSide(line.side) !== SIDE.SOURCE) return 0;
  return line.type === DocumentType.SUPPLY ? line.quantity : -line.quantity;
}

/** Вклад операции в остаток целевого склада («В»): перемещение и документы на этом складе. */
function targetEffect(line) {
  if (line.type === DocumentType.MOVE) return line.quantity;
  if (normalizeSide(line.side) !== SIDE.TARGET) return 0;
  return line.type === DocumentType.SUPPLY ? line.quantity : -line.quantity;
}

function sourceDelta(snapshot, href) {
  return (snapshot.pending || [])
    .filter((line) => line.productHref === href)
    .reduce((sum, line) => sum + sourceEffect(line), 0);
}

function targetDelta(snapshot, href) {
  return (snapshot.pending || [])
    .filter((line) => line.productHref === href)
    .reduce((sum, line) => sum + targetEffect(line), 0);
}

function baseItem(snapshot, href) {
  return (snapshot.items || []).find((item) => item.href === href) || null;
}

/** Живой остаток склада-источника: базовый + неотправленные операции. */
function sourceQty(snapshot, href) {
  const item = baseItem(snapshot, href);
  return (item ? item.sourceQty : 0) + sourceDelta(snapshot, href);
}

/** Живой остаток целевого склада. */
function targetQty(snapshot, href) {
  const item = baseItem(snapshot, href);
  return (item ? item.targetQty : 0) + targetDelta(snapshot, href);
}

/**
 * Доступно к списанию/перемещению в офлайне с учётом всей очереди.
 *
 * `null` — по этому складу снимок ничего не знает (склад вне пары): проверять нечем.
 */
function available(snapshot, href, side) {
  const where = normalizeSide(side);
  if (where === SIDE.TARGET) return targetQty(snapshot, href);
  if (where === SIDE.NONE) return null;
  return sourceQty(snapshot, href);
}

/** Снимок с «живыми» остатками — для сводок, пока очередь не отправлена. */
function effective(snapshot) {
  if (!snapshot.pending || snapshot.pending.length === 0) return snapshot;
  return recompute({
    ...snapshot,
    items: (snapshot.items || []).map((item) => ({
      ...item,
      sourceQty: item.sourceQty + sourceDelta(snapshot, item.href),
      targetQty: item.targetQty + targetDelta(snapshot, item.href),
    })),
  });
}

/** Сколько позиции уже стоит в очереди по документу данного типа. */
function pendingQuantity(snapshot, type, href) {
  return (snapshot.pending || [])
    .filter((line) => line.type === type && line.productHref === href)
    .reduce((sum, line) => sum + line.quantity, 0);
}

/** Добавляет операцию в очередь, суммируя с такой же (тип + товар). */
function withPending(snapshot, line) {
  const pending = (snapshot.pending || []).slice();
  const index = pending.findIndex(
    (existing) => existing.type === line.type && existing.productHref === line.productHref,
  );
  if (index >= 0) {
    pending[index] = { ...pending[index], quantity: pending[index].quantity + line.quantity };
  } else {
    pending.push({ ...line });
  }
  return { ...snapshot, pending };
}

function withoutPending(snapshot, type, href) {
  return {
    ...snapshot,
    pending: (snapshot.pending || []).filter(
      (line) => !(line.type === type && line.productHref === href),
    ),
  };
}

/** Снимает из очереди указанное количество, не больше, чем там есть. */
function withoutPendingType(snapshot, type, href, quantity) {
  const pending = (snapshot.pending || []).slice();
  const index = pending.findIndex((line) => line.type === type && line.productHref === href);
  if (index < 0) return snapshot;
  const left = pending[index].quantity - quantity;
  if (left > EPS) pending[index] = { ...pending[index], quantity: left };
  else pending.splice(index, 1);
  return { ...snapshot, pending };
}

/**
 * Помечает строку очереди как «исход отправки неизвестен».
 *
 * Запись могла примениться на сервере (таймаут/обрыв случился после `PUT`), поэтому повторная
 * отправка вслепую задвоила бы товар. Следующая синхронизация сначала спросит документ.
 */
function markUnconfirmed(snapshot, line) {
  const pending = (snapshot.pending || []).map((existing) =>
    existing.type === line.type && existing.productHref === line.productHref
      ? { ...existing, delivery: normalizeDelivery(line.delivery) }
      : existing,
  );
  return { ...snapshot, pending };
}

/**
 * Обновляет строку очереди после сверки: количество и, если `line.delivery` пуст, снимает метку
 * «исход неизвестен» — строку дальше отправляем обычным порядком.
 */
function replaceLine(snapshot, line) {
  const pending = (snapshot.pending || []).map((existing) => {
    if (existing.type !== line.type || existing.productHref !== line.productHref) return existing;
    const next = { ...existing, quantity: line.quantity };
    const delivery = normalizeDelivery(line.delivery);
    if (delivery) next.delivery = delivery;
    else delete next.delivery;
    return next;
  });
  return recompute({ ...snapshot, pending });
}

/** Переносит операцию из очереди в базовый остаток: сервер её уже принял,
 * поэтому она больше не должна учитываться как неотправленная.
 */
function baked(snapshot, line) {
  const items = (snapshot.items || []).map((item) =>
    item.href !== line.productHref
      ? item
      : {
          ...item,
          sourceQty: item.sourceQty + sourceEffect(line),
          targetQty: item.targetQty + targetEffect(line),
        },
  );
  return withoutPendingType(recompute({ ...snapshot, items }), line.type, line.productHref, line.quantity);
}

/** Поиск товара в локальной копии: сначала штрихкод, затем код, затем артикул. */
function findItem(snapshot, code) {
  const key = String(code == null ? '' : code).trim();
  if (!key) return null;
  const items = snapshot.items || [];
  return (
    items.find((item) => item.barcode && item.barcode === key) ||
    items.find((item) => item.code && item.code === key) ||
    items.find((item) => item.article && item.article === key) ||
    // Артикул бухгалтерии без пробелов: `БП-0000 1235` находят по `БП-00001235`.
    items.find((item) => item.buhCode && item.buhCode === normalizeCode(key)) ||
    null
  );
}

/** Строки текстовой выгрузки очереди: `X;код;кол-во;;`. */
function exportRows(pending) {
  const order = [DocumentType.SUPPLY, DocumentType.LOSS, DocumentType.MOVE];
  return (pending || [])
    .slice()
    .sort((a, b) => {
      const ia = order.indexOf(a.type);
      const ib = order.indexOf(b.type);
      const ra = ia < 0 ? order.length : ia;
      const rb = ib < 0 ? order.length : ib;
      if (ra !== rb) return ra - rb;
      return String(a.code).localeCompare(String(b.code), 'ru');
    })
    .map((line) => `${DOC[line.type].letter};${line.code};${formatQuantity(line.quantity)};;`);
}

/** Текст выгрузки: одна строка на позицию, поля через `;`. */
function exportText(pending) {
  return exportRows(pending).join('\n');
}

/**
 * Список остатков склада из локальной копии для подбора товара по названию (офлайн).
 * `side` — `source` (склад-источник) или `target` (целевой склад перемещения).
 * Количество — живое, с учётом всей очереди. Нулевые и отрицательные остатки не показываются.
 * Сортировка по наименованию, без учёта регистра.
 */
function stockRows(snapshot, side) {
  const target = side === 'target';
  return (snapshot.items || [])
    .map((item) => {
      const quantity = target ? targetQty(snapshot, item.href) : sourceQty(snapshot, item.href);
      return {
        href: item.href,
        code: item.code,
        name: item.name,
        uom: item.uom,
        quantity,
        quantityText: formatQuantity(quantity),
      };
    })
    .filter((row) => row.quantity > EPS)
    .sort((a, b) => a.name.localeCompare(b.name, 'ru', { sensitivity: 'base' }));
}

module.exports = {
  emptySnapshot,
  normalizeSnapshot,
  stockRows,
  recompute,
  SIDE,
  plainHref,
  normalizeSide,
  sideOf,
  sourceEffect,
  targetEffect,
  sourceDelta,
  targetDelta,
  sourceQty,
  targetQty,
  available,
  effective,
  pendingQuantity,
  withPending,
  withoutPending,
  withoutPendingType,
  baked,
  markUnconfirmed,
  replaceLine,
  normalizeDelivery,
  findItem,
  exportRows,
  exportText,
  SYNC_ORDER,
};
