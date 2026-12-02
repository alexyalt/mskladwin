'use strict';

/**
 * Модель предметной области: типы документов МойСклад, общие константы и тексты.
 *
 * Значения `apiName` — это пути JSON API 1.2, а не бытовые названия:
 * оприходование — `enter` (`supply` — это «Приёмка», другой документ),
 * списание — `loss`, перемещение — `move`.
 *
 * Тексты собраны здесь, а не в браузерном коде, потому что большинство
 * сообщений рождается на сервере (ошибки API, итоги синхронизации).
 */

const DocumentType = Object.freeze({
  MOVE: 'MOVE',
  SUPPLY: 'SUPPLY',
  LOSS: 'LOSS',
});

/** Порядок выгрузки очереди: сначала приход, потом расход, потом перемещение. */
const SYNC_ORDER = Object.freeze([DocumentType.SUPPLY, DocumentType.LOSS, DocumentType.MOVE]);

const DOC = Object.freeze({
  [DocumentType.MOVE]: {
    apiName: 'move',
    hasTarget: true,
    letter: 'П',
    title: 'Перемещение',
    genitive: 'перемещения',
    short: 'пер',
  },
  [DocumentType.SUPPLY]: {
    apiName: 'enter',
    hasTarget: false,
    letter: 'О',
    title: 'Оприходование',
    genitive: 'оприходования',
    short: 'опр',
  },
  [DocumentType.LOSS]: {
    apiName: 'loss',
    hasTarget: false,
    letter: 'С',
    title: 'Списание',
    genitive: 'списания',
    short: 'спис',
  },
});

const LIMITS = Object.freeze({
  /** Точность сравнения количеств. */
  EPSILON: 1e-9,
  /** Страница отчёта об остатках. */
  PAGE_LIMIT: 1000,
  /** Максимум страниц отчёта (20 × 1000 строк). */
  MAX_PAGES: 20,
  /** Размер пачки в фильтре id=...;id=... */
  ID_BATCH: 50,
  /** Справочник единиц измерения грузим одним запросом. */
  UOM_LIMIT: 100,
  /**
   * Сколько последних операций хранит журнал по умолчанию. Число настраивается на экране настроек
   * (`journalLimit` в `settings.json`) и одно на оба режима: в офлайне журнал — ещё и список того,
   * что ждёт синхронизации, поэтому отдельного лимита у офлайна нет.
   */
  JOURNAL_LIMIT: 200,
  /** Границы настройки журнала: меньше — нечего смотреть, больше — распухает `journal.json`. */
  JOURNAL_MIN: 20,
  JOURNAL_MAX: 5000,
  /** Лимит МойСклад — 2 запроса в секунду. */
  RATE_MAX: 2,
  RATE_WINDOW_MS: 1000,
  RATE_RETRIES: 3,
  RATE_PAUSE_MS: 3000,
  /** Базовый размер страницы для списков документов по номеру. */
  DOC_LIST_LIMIT: 10,
});

/** Базовый склад-учёт, если у товара единица измерения не задана. */
const DEFAULT_UOM = 'шт';

/** Поля, по которым ищем товар. Только точные фильтры: `search` даёт частичные совпадения. */
const SEARCH_FIELDS = Object.freeze(['barcode', 'code', 'article']);

/** Поля штрихкода в ответе API (первое непустое). */
const BARCODE_FIELDS = Object.freeze(['ean13', 'ean8', 'code128', 'gtin', 'gtin13', 'itf14']);

const UUID_RE = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;

/** Режим «только внутренние штрихкоды»: метки производителей начинаются с 2. */
const INTERNAL_BARCODE_PREFIX = '2';

const M = Object.freeze({
  codeRequired: 'Введите код или штрихкод товара',
  quantityInvalid: 'Некорректное количество: нужно число больше нуля',
  unknownError: 'Неизвестная ошибка',
  unexpected: (e) => `Неожиданная ошибка: ${e}`,
  documentNotConfigured: (title) => `Документ «${title}» не задан в настройках`,
  productNotFound: (code) => `Товар с кодом или штрихкодом «${code}» не найден`,
  needLogin: 'Укажите логин и пароль МойСклад в настройках',
  notAProduct: (name) => `Позиция «${name}» не является товаром или модификацией`,
  insufficient: (available) => `Недостаточно товаров (на складе: ${available})`,
  offlineNoData:
    'Локальная копия остатков не загружена. Выключите и снова включите «Офлайн» при наличии связи.',
  offlineProductMissing: (code) => `Товара с кодом «${code}» нет в локальной копии остатков`,
  offlineInsufficient: (available) => `Недостаточно товаров в локальной копии (доступно: ${available})`,
  removeOfflineAlreadySent:
    'Эта позиция уже выгружена в МойСклад. Удалить её можно в онлайн-режиме.',
  journalCleared: 'Журнал очищен',
  journalClearedPending: (n) => `Удалено неотправленных офлайн-позиций: ${n}`,
  offlineNoSnapshot: 'Синхронизаций ещё не было. Остатки загружаются при включении «Офлайн».',
  syncNothing: 'Очередь пуста',
  syncDone: (n) => `Выгружено позиций: ${n}`,
  syncAutoDone: (n) => `Офлайн выключен. Выгружено позиций: ${n}`,
  syncAutoFailed: (reason) => `Офлайн не выключен — синхронизация не прошла: ${reason}\nДанные сохранены локально.`,
  syncSkipped: (types) => `Пропущено (не задан документ): ${types}`,
  syncFailedLines: (n, list) =>
    `Не принято сервером: ${n} поз. (${list}) — выделены красным в журнале`,
  syncFailedReason: (reason) => `Причина: ${reason}`,
  syncPendingLeft: (n) => `Осталось в очереди: ${n} поз.`,
  syncAborted: (reason) => `Синхронизация прервана: ${reason}`,
  offlineLoaded: (time) => `Остатки загружены ${time}`,
  offlineStockMoment: (moment) => `Остатки на дату перемещения: ${moment}`,
  offlineLoadFailed: (reason) => `Офлайн не включён — не удалось загрузить остатки: ${reason}`,
  offlineLoadFailedOld: (reason, savedAt) =>
    `Остатки не обновлены (${reason}). Работа по копии от ${savedAt}`,
  offlineOffNothing: 'Офлайн выключен',
  offlineRemnantsCleared: 'Локальные остатки удалены',
  offlineSummary: (name, count, total) => `${name} — ${count} наим. — ${total}`,
  offlinePendingInSnapshot: (n) => `Не передано в документы: ${n} поз.`,
  noConnection: 'Нет связи с сервером МойСклад. Проверьте интернет.',
  labelNoServer: 'Сервер печати не задан в настройках',
  labelWrongAddress: 'Неверный адрес: ожидается IP или имя, при необходимости с портом',
  labelFailed: (reason) => `Печать не удалась: ${reason}`,
  labelPrinted: (code, qty) => `Напечатано: ${code} × ${qty}`,
  exportEmpty: 'Неотправленных офлайн-сканов нет',
  syncInProgress: 'Синхронизация уже идёт',
});

module.exports = {
  DocumentType,
  DOC,
  LIMITS,
  DEFAULT_UOM,
  SEARCH_FIELDS,
  BARCODE_FIELDS,
  UUID_RE,
  INTERNAL_BARCODE_PREFIX,
  SYNC_ORDER,
  M,
};
