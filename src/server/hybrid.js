'use strict';

/**
 * Гибридный режим: работа идёт по локальному снимку остатков, а сеть — в фоне.
 *
 * Идея: пользователь один раз загружает остатки (как при включении офлайна),
 * дальше сканирование считается по локальной копии мгновенно, а очередь
 * уходит в МойСклад фоновыми порциями. Параллельно фон догружает остатки по
 * тем товарам, что реально в работе, сравнивает их с локальной базой и, если
 * расхождение появилось не от нас, поднимает предупреждение.
 *
 * Модуль чистый: ни таймеров, ни сети — только арифметика над снимком.
 * Цикл живёт в `session.js`, поэтому здесь всё покрывается тестами.
 */

const { LIMITS, DOC } = require('./model');
const { formatQuantity } = require('./format');

const EPS = LIMITS.EPSILON;

/**
 * Настройки цикла. Значения подобраны так, чтобы одна порция работы над
 * очередью укладывалась в пару секунд: сканер ждёт освобождения мьютекса,
 * а не весь прогон.
 */
const TUNING = Object.freeze({
  /** Пауза между циклами, когда очередь пуста. */
  INTERVAL_MS: 20000,
  /** Пауза после скана: несколько подряд идущих сканов уезжают одной порцией. */
  DEBOUNCE_MS: 1200,
  /** Сколько строк очереди отправляем за один заход. */
  CHUNK: 3,
  /** Сколько товаров догружаем остатками за цикл. */
  REFRESH_LIMIT: 6,
  /** Сколько последних записей журнала держим «под наблюдением» для сверки. */
  WATCH_JOURNAL: 40,
  /** Насколько снимку можно верить при локальной проверке остатка перед записью. */
  STOCK_TRUST_MS: 5 * 60 * 1000,
  /** Пауза после серии отказов сервера, чтобы не долбить его каждые 20 секунд. */
  BACKOFF_MS: 60000,
  /** Сколько предупреждений храним для экрана. */
  MAX_ALERTS: 50,
});

/** Тип номенклатуры по ссылке: `report/stock/all` фильтруется по-разному. */
function hrefMetaType(href) {
  return typeof href === 'string' && href.includes('/entity/variant/') ? 'variant' : 'product';
}

/**
 * Товары, за остатками которых следим: всё, что ещё не ушло в МойСклад,
 * плюс недавно отсканированное. Полный снимок склада не перекачиваем —
 * на рабочем складе это тысячи строк и как раз та самая «долгая загрузка».
 */
function watchHrefs(snapshot, entries, limit = TUNING.WATCH_JOURNAL) {
  const seen = new Set();
  const result = [];
  const push = (href) => {
    if (!href || seen.has(href)) return;
    seen.add(href);
    result.push(href);
  };
  for (const line of snapshot.pending || []) push(line.productHref);
  const journal = (entries || []).slice(0, Math.max(0, limit));
  for (const entry of journal) {
    // Берём и отправленные тоже: наше движение уже «запечено» в базу (`baked`), поэтому
    // серверный остаток обязан с ней совпадать. Разошёлся — значит двигал кто-то ещё,
    // и именно это мы хотим показать пользователю.
    push(entry.productHref);
  }
  return result;
}

/**
 * Следующая порция товаров для догрузки остатков: курсор ходит по кругу,
 * поэтому за несколько циклов покрывается весь список независимо от размера.
 */
function pickRefresh(hrefs, cursor, limit = TUNING.REFRESH_LIMIT) {
  const total = hrefs.length;
  if (total === 0) return { hrefs: [], cursor: 0 };
  const size = Math.min(limit, total);
  const start = ((Number(cursor) || 0) % total + total) % total;
  const picked = [];
  for (let i = 0; i < size; i += 1) picked.push(hrefs[(start + i) % total]);
  return { hrefs: picked, cursor: (start + size) % total };
}

/**
 * Сверка локальной базы с тем, что сейчас на сервере.
 *
 * Сравниваем именно базу (`sourceQty`/`targetQty` — остаток как он был в
 * МойСкладе на момент последней загрузки плюс уже отправленные нами строки),
 * а не «живой» остаток: очередь ещё не на сервере, и её вклад в расхождение
 * попадать не должен. Всё, что осталось за вычетом очереди, — чужая правка.
 *
 * @param {object} snapshot локальный снимок
 * @param {Map<string, {source: number, target: number, name?: string, code?: string, uom?: string}>} fresh
 * @returns {{changes: object[], items: object[]}}
 */
function diffStock(snapshot, fresh) {
  const items = (snapshot.items || []).map((item) => ({ ...item }));
  const index = new Map(items.map((item, position) => [item.href, position]));
  const changes = [];

  for (const [href, value] of fresh) {
    if (!href || !value) continue;
    const at = index.get(href);
    const item = at === undefined ? null : items[at];
    const sourceBefore = item ? item.sourceQty : 0;
    const targetBefore = item ? item.targetQty : 0;
    const sourceAfter = Number.isFinite(value.source) ? value.source : sourceBefore;
    const targetAfter = Number.isFinite(value.target) ? value.target : targetBefore;
    const name = (item && item.name) || value.name || '';
    const code = (item && item.code) || value.code || '';

    if (Math.abs(sourceAfter - sourceBefore) > EPS) {
      changes.push({
        href,
        name,
        code,
        side: 'source',
        before: sourceBefore,
        after: sourceAfter,
        delta: sourceAfter - sourceBefore,
      });
    }
    if (Math.abs(targetAfter - targetBefore) > EPS) {
      changes.push({
        href,
        name,
        code,
        side: 'target',
        before: targetBefore,
        after: targetAfter,
        delta: targetAfter - targetBefore,
      });
    }

    if (item) {
      items[at] = { ...item, sourceQty: sourceAfter, targetQty: targetAfter };
    } else if (sourceAfter > EPS || targetAfter > EPS) {
      items.push({
        href,
        name,
        code,
        article: '',
        buhCode: '',
        barcode: '',
        uom: (item && item.uom) || value.uom || '',
        sourceQty: sourceAfter,
        targetQty: targetAfter,
      });
    }
  }

  return { changes, items };
}

/** Снимок с подставленными свежими остатками. Очередь не трогаем. */
function applyStock(snapshot, fresh) {
  const { changes, items } = diffStock(snapshot, fresh);
  const next = { ...snapshot, items };
  return { snapshot: recomputeCounts(next), changes };
}

function recomputeCounts(snapshot) {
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
 * Текст одного расхождения для экрана и озвучки.
 * `storeName` — имя склада той стороны, которую сравниваем.
 */
function changeText(change, storeName) {
  const where = storeName ? ` на складе «${storeName}»` : '';
  const sign = change.delta > 0 ? '+' : '−';
  return `${change.name || change.code || change.href} (код ${change.code || '—'})${where}: было ${formatQuantity(
    change.before,
  )}, стало ${formatQuantity(change.after)} (${sign}${formatQuantity(Math.abs(change.delta))})`;
}

/** Расхождение требует внимания: товара стало меньше, чем мы рассчитывали. */
function isRisk(change) {
  return change.delta < -EPS;
}

/**
 * Проверка остатка по локальной базе вместо запроса на каждую строку.
 *
 * База (`sourceQty`/`targetQty`) — это ровно то, что лежит в МойСкладе, плюс
 * уже отправленные нами позиции: `baked` переносит их из очереди в базу по
 * мере подтверждения. Поэтому во время прогона она честно отражает остаток.
 *
 * Возвращает `null`, если снимок слишком старый: тогда лучше спросить сервер,
 * чем отказать в списании из-за устаревших цифр.
 */
function localStockProvider(snapshot, now, trustMs = TUNING.STOCK_TRUST_MS) {
  const savedAt = Number(snapshot && snapshot.savedAt) || 0;
  if (!savedAt || now - savedAt > trustMs) return null;
  const items = new Map((snapshot.items || []).map((item) => [item.href, item]));
  return (doc, href) => {
    const item = items.get(href);
    if (!item) return null;
    return { source: item.sourceQty, target: item.targetQty };
  };
}

/** Строка отчёта для сводки после фонового цикла. */
function tickLine(status) {
  const parts = [];
  if (status.pushed > 0) parts.push(`отправлено ${status.pushed}`);
  if (status.pending > 0) parts.push(`в очереди ${status.pending}`);
  if (status.refreshed > 0) parts.push(`сверено ${status.refreshed}`);
  if (status.changes > 0) parts.push(`расхождений ${status.changes}`);
  return parts.join(' · ');
}

/** Подпись стороны склада. */
function sideTitle(side, snapshot) {
  return side === 'target' ? snapshot.targetName || '' : snapshot.sourceName || '';
}

/** Тип документа строчными — для текстов. */
function docTitle(type) {
  return DOC[type] ? DOC[type].title : type;
}

module.exports = {
  TUNING,
  EPS,
  hrefMetaType,
  watchHrefs,
  pickRefresh,
  diffStock,
  applyStock,
  recomputeCounts,
  changeText,
  isRisk,
  localStockProvider,
  tickLine,
  sideTitle,
  docTitle,
};
