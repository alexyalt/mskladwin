'use strict';

/**
 * Локальная книга остатков для проверки перед записью.
 *
 * Раньше жила в `hybrid.js` вместе с фоновым режимом: снапшот подтягивался в фоне, очередь
 * выгружалась сама, расхождения сверялись по таймеру. Режима больше нет — приложение всегда
 * работает по снимку и по кнопке синхронизации, — а проверка остатка перед записью осталась:
 * она не про фон, а про то, чтобы не писать списание на товар, которого нет.
 *
 * Поэтому здесь только то, что нужно выгрузке: провайдер остатка по снимку и окна доверия к нему.
 */

const TUNING = Object.freeze({
  /** Сколько снимку можно верить при локальной проверке остатка перед записью. */
  STOCK_TRUST_MS: 5 * 60 * 1000,
  /**
   * Окно доверия к снимку при выгрузке очереди.
   *
   * Офлайн по определению работает на снимке: кладовщик мог сканировать весь день без сети.
   * Проверять остаток по нему же на выгрузке — единственный способ не делать запрос на каждую
   * строку. Устаревший снимок не беда: цифры те же, по которым очередь и собиралась, а
   * расхождения покажет сверка остатков.
   */
  SYNC_STOCK_TRUST_MS: 12 * 60 * 60 * 1000,
  /** Сколько предупреждений храним для экрана. */
  MAX_ALERTS: 30,
});

/**
 * Остаток товара из снимка.
 *
 * @param {object} snapshot снимок офлайна
 * @param {number} now текущее время
 * @param {number} [trustMs] насколько снимку можно верить
 * @returns {null | ((doc: object, href: string) => ({source: number, target: number} | null))}
 *   `null` — снимку верить нельзя, проверку остатка пропускаем и пишем как есть
 */
function localStockProvider(snapshot, now, trustMs = TUNING.STOCK_TRUST_MS) {
  const savedAt = Number(snapshot && snapshot.savedAt) || 0;
  if (!savedAt || now - savedAt > trustMs) return null;
  const items = new Map((snapshot.items || []).map((item) => [item.href, item]));
  const provider = (doc, href) => {
    const item = items.get(href);
    if (!item) return null;
    return { source: item.sourceQty, target: item.targetQty };
  };
  // Склад, по которому ведётся книга: списание и оприходование должны быть созданы на нём же.
  provider.sourceHref = snapshot.sourceHref || '';
  provider.sourceName = snapshot.sourceName || '';
  return provider;
}

module.exports = { TUNING, localStockProvider };
