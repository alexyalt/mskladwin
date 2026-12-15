'use strict';

/**
 * Вся работа с МойСклад: поиск документа, добавление и удаление позиций,
 * остатки, локальный снимок для офлайна, выгрузка очереди.
 *
 * Порт `DocumentRepository` из Android-версии. Грáбли API, которые здесь
 * закодированы (набиты на реальном сервере):
 *
 * - фильтр `id` принимает только UUID: полный href даёт 400 (код 1014),
 *   несколько значений разделяются `;`, а не `,`;
 * - `report/stock/all` фильтруется по `store=<полный href склада>`, а строка
 *   отчёта описывает товар напрямую — href лежит в `meta.href`, полей
 *   `assortment` в ответе нет;
 * - товар без движения на складе в отчёт не попадает, а отрицательный остаток
 *   (пересорт) сервер отдаёт — поэтому фильтр `qty > 0` обязателен в коде;
 * - `report/stock/all` принимает `moment=ГГГГ-ММ-ДД чч:мм:сс` в filter — остатки на
 *   момент времени (формат с `T` даёт 412, код 1035); офлайн-снимок берётся на дату
 *   документа перемещения;
 * - `expand` поддерживается не везде: на 400 запрос повторяется без раскрытия,
 *   имя склада дочитывается `entity/store/{id}`;
 * - `uom` у товара — meta-ссылка без имени, имя берётся из `entity/uom`.
 */

const {
  DocumentType,
  DOC,
  LIMITS,
  DEFAULT_UOM,
  SEARCH_FIELDS,
  BARCODE_FIELDS,
  UUID_RE,
  SYNC_ORDER,
  M,
} = require('./model');
const { ApiError } = require('./moysklad');
const { formatQuantity } = require('./format');
const { normalizeCode } = require('./buh');
const batch = require('./batch');
const offline = require('./offline');

const EPS = LIMITS.EPSILON;

// ---------------------------------------------------------------- хелперы JSON

function objOf(json, name) {
  const value = json ? json[name] : null;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function strOf(json, name) {
  const value = json ? json[name] : null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return null;
}

function rowsOf(json) {
  const rows = json && json.rows;
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) => row && typeof row === 'object');
}

/** Ссылка на объект без query-хвоста (`?expand=…`). */
function hrefOf(json) {
  const meta = objOf(json, 'meta');
  const href = meta ? strOf(meta, 'href') : null;
  return href ? href.split('?')[0] : null;
}

function metaTypeOf(json) {
  const meta = objOf(json, 'meta');
  return meta ? strOf(meta, 'type') : null;
}

/** UUID из полной ссылки: только он допустим в фильтре `id=`. */
function uuidOf(href) {
  const clean = String(href || '').split('?')[0];
  const parts = clean.split('/');
  return parts[parts.length - 1] || clean;
}

/**
 * Дата документа МойСклад (`moment`, `"2024-01-15 12:30:00.000"`) → значение для
 * фильтра `report/stock/all` (`"2024-01-15 12:30:00"`). Пустая строка — дата неизвестна.
 */
function momentFilter(raw) {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(raw || '').trim());
  return match ? `${match[1]} ${match[2]}` : '';
}

/** Остаток из строки отчёта: обычно число `stock`, иногда объект с `value`. */
function stockValue(row) {
  const raw = row && (row.stock !== undefined ? row.stock : row.quantity);
  if (typeof raw === 'number') return raw;
  if (raw && typeof raw === 'object') {
    const nested = raw.value;
    return typeof nested === 'number' ? nested : 0;
  }
  return 0;
}

/** Сколько товара уже стоит в документе (по всем строкам с этим товаром). */
function quantityInDocument(docJson, productHref) {
  return rowsOf(objOf(docJson, 'positions'))
    .filter((position) => hrefOf(objOf(position, 'assortment')) === productHref)
    .reduce((sum, position) => sum + (typeof position.quantity === 'number' ? position.quantity : 0), 0);
}

/** Ключ документа в кэше прогона выгрузки: тип + id, номер документа не уникален между типами. */
function docKey(doc) {
  return `${doc.type}:${doc.id}`;
}

/** Копия JSON документа с новым массивом позиций — состояние кэша после успешной записи. */
function withPositions(docJson, positions) {
  const base = docJson && typeof docJson === 'object' ? docJson : {};
  const positionsJson = objOf(base, 'positions');
  return { ...base, positions: { ...(positionsJson || {}), rows: positions } };
}

/**
 * Подтверждение доставки по ответу на запись (`PUT` возвращает документ).
 *
 * Верим только положительному признаку: если в ответе есть позиции с количествами и нашего
 * товара там меньше ожидаемого — запись не применилась. Пустой ответ или позиции без `quantity`
 * означают «сверить нечем»: строка тогда остаётся в очереди, но повторно вслепую не уйдёт,
 * потому что подтверждения нет только в одну сторону — недостача очевидна, а избыток нет.
 */
function confirmWrite(docJson, productHref, expected) {
  const rows = rowsOf(objOf(docJson, 'positions'));
  if (rows.length === 0) return true;
  if (!rows.some((position) => typeof position.quantity === 'number')) return true;
  return quantityInDocument(docJson, productHref) + EPS >= expected;
}

/**
 * Новый массив позиций документа с добавленным количеством товара.
 * Дубли одной и той же позиции сворачиваются в первую строку, иначе товар
 * попадает в документ несколько раз.
 */
function mergePosition(docJson, product, productHref, quantity) {
  const existing = rowsOf(objOf(docJson, 'positions'));
  const result = [];
  let firstIndex = -1;
  for (const position of existing) {
    const copy = JSON.parse(JSON.stringify(position));
    if (hrefOf(objOf(copy, 'assortment')) !== productHref) {
      result.push(copy);
      continue;
    }
    const current = typeof copy.quantity === 'number' ? copy.quantity : 0;
    if (firstIndex < 0) {
      copy.quantity = current + quantity;
      firstIndex = result.length;
      result.push(copy);
    } else {
      const first = result[firstIndex];
      first.quantity = (typeof first.quantity === 'number' ? first.quantity : 0) + current;
    }
  }
  if (firstIndex < 0) {
    result.push({
      assortment: { meta: objOf(product, 'meta') },
      quantity,
    });
  }
  return result;
}

/**
 * Meta-ссылка на товар для новой позиции документа.
 *
 * Отдельная карточка товара для этого не нужна: сервер принимает `href`, а тип
 * (товар или модификация) виден из самой ссылки. Именно поэтому пакетная выгрузка
 * не делает ни одного лишнего `GET` на строку очереди.
 */
function assortmentLink(href) {
  return {
    meta: {
      href,
      type: metaTypeFromHref(href),
      mediaType: 'application/json',
    },
  };
}

function metaTypeFromHref(href) {
  return /\/entity\/variant\//.test(String(href || '')) ? 'variant' : 'product';
}

/**
 * Позиции документа после успешной адресной записи — новое состояние для кэша.
 *
 * Кэш живёт один прогон выгрузки: без него следующая строка видит документ без
 * наших же правок и считает количество от устаревшей базы.
 */
function updatedPositions(docJson, action, quantity, written) {
  const rows = rowsOf(objOf(docJson, 'positions')).map((row) => ({ ...row }));
  if (action.kind === 'update') {
    for (const row of rows) {
      if (String(row.id) === String(action.positionId)) row.quantity = quantity;
    }
    return rows;
  }
  // `POST .../positions` отвечает массивом, `PUT` — объектом: приводим к одному виду,
  // иначе в кэш попадала строка без ссылки на товар и следующая позиция считала базу от нуля.
  const writtenPosition = batch.positionOf(written);
  const created = writtenPosition
    ? { ...writtenPosition }
    : { assortment: assortmentLink(action.group.productHref) };
  created.quantity = quantity;
  rows.push(created);
  return rows;
}

/** Текст отказа из ответа с кодом 200: МойСклад умеет отвечать `errors` внутри тела. */
function errorTextOf(json) {
  if (!json || !Array.isArray(json.errors)) return '';
  const first = json.errors[0];
  return first && typeof first.error === 'string' ? first.error : '';
}

// ---------------------------------------------------------------- репозиторий

class DocumentRepository {
  constructor(client) {
    this.api = client;
    /** Справочник единиц измерения грузим один раз за сессию. */
    this.uomCache = null;
    /**
     * Кэш документов на время одного прогона выгрузки очереди (`pushPending`), `null` вне прогона:
     * без него на каждую строку очереди уходит отдельный `GET` документа с позициями.
     * Внутри прогона состояние поддерживаем сами — ответом на запись и локальным мержем позиций.
     */
    this.docCache = null;
    /**
     * Кэш карточек товара между запросами.
     *
     * Каждый скан в онлайне — это поиск по коду и справочник единиц, каждый
     * повторный товар в очереди — снова поиск. Карточка за минуту не меняется,
     * поэтому ключ живёт `PRODUCT_CACHE_MS`. Ключ — `code:<код>` или `href:<ссылка>`.
     */
    this.productCache = new Map();
    this.productCacheMs = LIMITS.PRODUCT_CACHE_MS;
    /**
     * Поставщик остатка на время прогона очереди (`pushPending`), `null` вне него.
     * Если задан, остаток берётся из локального снимка вместо `report/stock/*`
     * на каждую строку: минус один запрос на принятую позицию.
     */
    this.stockProvider = null;
  }

  /**
   * Товар из кэша или запросом. `key` — стабильный ключ карточки, `loader` —
   * обычный путь за данными. Кэш только срезает повторы, промах ничего не меняет.
   */
  async cachedProduct(key, loader) {
    const now = Date.now();
    const hit = this.productCache.get(key);
    if (hit && now - hit.at < this.productCacheMs) return hit.product;
    const product = await loader();
    this.productCache.set(key, { at: now, product });
    if (this.productCache.size > LIMITS.PRODUCT_CACHE_SIZE) {
      const oldest = this.productCache.keys().next().value;
      if (oldest !== undefined) this.productCache.delete(oldest);
    }
    return product;
  }

  // -------- документы

  /**
   * Документ по номеру или UUID. По номеру сервер отдаёт список, а строка
   * списка может не содержать раскрытых складов — дочитываем документ целиком.
   */
  async findDocument(type, numberOrId) {
    const input = String(numberOrId == null ? '' : numberOrId).trim();
    if (!input) throw new ApiError(this.emptyMessage(type));
    let doc;
    if (UUID_RE.test(input)) {
      doc = await this.requestDocument(type, input.toLowerCase());
    } else {
      const list = await this.requestList(type, `name=${input}`);
      const found = rowsOf(list)[0];
      if (!found) throw new ApiError(this.notFound(type));
      doc = await this.requestDocument(type, strOf(found, 'id') || '');
    }
    return this.toDocInfo(type, doc);
  }

  /**
   * У `move` склады раскрываются через expand, у `enter` и `loss` expand может
   * не поддерживаться. На 400 повторяем запрос без раскрытия — имя склада
   * тогда дочитываем отдельно.
   */
  async requestDocument(type, id) {
    const apiName = DOC[type].apiName;
    try {
      return await this.api.document(apiName, id, this.expand(type));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.status === 404) throw new ApiError(this.notFound(type), { status: 404 });
      if (error.status === 400) return this.api.document(apiName, id, undefined);
      throw error;
    }
  }

  async requestList(type, filter) {
    const apiName = DOC[type].apiName;
    try {
      return await this.api.documents(apiName, filter, this.expand(type));
    } catch (error) {
      if (error instanceof ApiError && error.status === 400) {
        return this.api.documents(apiName, filter, undefined);
      }
      throw error;
    }
  }

  expand(type) {
    return DOC[type].hasTarget ? 'sourceStore,targetStore' : 'store';
  }

  async toDocInfo(type, doc) {
    const id = strOf(doc, 'id');
    if (!id) throw new ApiError(this.notFound(type));
    const name = strOf(doc, 'name') || '';
    const moment = momentFilter(strOf(doc, 'moment'));
    const store = await this.storeRef(doc, 'sourceStore', type, true);
    if (!DOC[type].hasTarget) {
      const single = await this.storeRef(doc, 'store', type, true);
      return { type, id, name, moment, store: single, target: null };
    }
    const target = await this.storeRef(doc, 'targetStore', type, false);
    return { type, id, name, moment, store, target };
  }

  /** Склад документа: имя из раскрытого объекта, иначе отдельным запросом. */
  async storeRef(doc, field, type, required) {
    const source = objOf(doc, field);
    const href = source ? hrefOf(source) : null;
    if (!href) {
      // у enter/loss склад лежит в поле `store`
      const fallback = field === 'sourceStore' ? objOf(doc, 'store') : null;
      const fallbackHref = fallback ? hrefOf(fallback) : null;
      if (!fallbackHref) {
        if (!required) return null;
        throw new ApiError(
          `В документе «${DOC[type].title}» не указан склад (${field})`,
        );
      }
      const name = strOf(fallback, 'name') || (await this.storeName(fallbackHref));
      return { href: fallbackHref, name };
    }
    const name = (strOf(source, 'name') || '').trim() || (await this.storeName(href));
    return { href, name };
  }

  /** Склад без раскрытого имени дочитываем отдельным запросом. */
  async storeName(href) {
    try {
      const store = await this.api.store(uuidOf(href));
      return strOf(store, 'name') || '';
    } catch {
      return '';
    }
  }

  // -------- кэш документа на время выгрузки

  /**
   * Документ с позициями. Внутри прогона выгрузки читается один раз: и сверка доставки, и добавление
   * позиций работают по одному и тому же JSON, который дальше обновляется локально.
   */
  async documentJson(doc) {
    const key = docKey(doc);
    if (this.docCache && this.docCache.has(key)) return this.docCache.get(key);
    const json = await this.api.document(DOC[doc.type].apiName, doc.id, 'positions');
    if (this.docCache) this.docCache.set(key, json);
    return json;
  }

  /** Обновляет кэш после записи позиций; `null` — сбросить: состояние на сервере неизвестно. */
  cacheDocument(doc, json) {
    if (!this.docCache) return;
    const key = docKey(doc);
    if (json) this.docCache.set(key, json);
    else this.docCache.delete(key);
  }

  // -------- позиции документа

  async addItem(doc, code, quantity) {
    const product = await this.findProduct(String(code == null ? '' : code).trim());
    return this.addToDocument(doc, product, quantity);
  }

  /**
   * Добавление по ссылке из локальной копии: фильтр `id=` принимает только
   * UUID, полный href даёт 400 (код 1014).
   */
  async addItemByHref(doc, productHref, quantity) {
    const product = await this.cachedProduct(`href:${productHref}`, async () => {
      const rows = rowsOf(await this.api.assortment(`id=${uuidOf(productHref)}`, 1));
      if (!rows[0]) throw new ApiError('Товар не найден на сервере МойСклад');
      return rows[0];
    });
    return this.addToDocument(doc, product, quantity);
  }

  async addToDocument(doc, product, quantity) {
    const metaType = metaTypeOf(product);
    if (metaType !== 'product' && metaType !== 'variant') {
      throw new ApiError(M.notAProduct(strOf(product, 'name') || ''));
    }
    const productHref = hrefOf(product);
    if (!productHref) throw new ApiError('У товара нет ссылки meta');
    const uom = await this.uomName(objOf(product, 'uom'));

    const docJson = await this.documentJson(doc);
    // Количество товара, которое уже стоит в документе: база для подтверждения записи.
    const beforeQty = quantityInDocument(docJson, productHref);
    const applied = docJson.applicable === true;
    // В проведённом документе позиции уже учтены в остатках, в непроведённом — нет.
    const notYetInStock = applied ? 0 : quantityInDocument(docJson, productHref);

    // Перемещению нужны остатки обоих складов сразу: берём их одним запросом
    // (`report/stock/bystore`), остальным типам документов хватает отчёта по одному складу.
    // Раньше перемещение стоило двух запросов на каждую строку очереди — на выгрузке
    // в сотню строк это упиралось в лимит 2 запроса/сек и растягивалось на минуты.
    const pair =
      doc.type === DocumentType.MOVE
        ? await this.stockPair(metaType, productHref, doc.store.href, doc.target ? doc.target.href : null)
        : { source: await this.stockOf(metaType, productHref, doc.store.href), target: 0 };
    const storeStock = pair.source;
    let storeBefore;
    if (doc.type === DocumentType.SUPPLY) storeBefore = storeStock + notYetInStock;
    else storeBefore = storeStock - notYetInStock;

    let sourceAfter;
    let targetAfter;
    if (doc.type === DocumentType.MOVE) {
      if (quantity > storeBefore + EPS) throw new ApiError(M.insufficient(formatQuantity(Math.max(storeBefore, 0))));
      if (!doc.target) throw new ApiError('В перемещении не указан целевой склад');
      const targetStock = pair.target + notYetInStock;
      sourceAfter = storeBefore - quantity;
      targetAfter = targetStock + quantity;
    } else if (doc.type === DocumentType.LOSS) {
      if (quantity > storeBefore + EPS) throw new ApiError(M.insufficient(formatQuantity(Math.max(storeBefore, 0))));
      sourceAfter = storeBefore - quantity;
      targetAfter = 0;
    } else {
      sourceAfter = storeBefore + quantity;
      targetAfter = 0;
    }

    const positions = mergePosition(docJson, product, productHref, quantity);

    let updated;
    try {
      updated = await this.api.updateDocument(DOC[doc.type].apiName, doc.id, { positions });
    } catch (error) {
      /**
       * Исход записи неизвестен (таймаут, обрыв, 5xx): позиция могла примениться. Отдаём
       * ожидаемое количество наверх, чтобы очередь пометила строку и следующая синхронизация
       * сначала спросила документ, а не отправляла её повторно вслепую.
       */
      if (error instanceof ApiError && error.unknown) {
        error.delivery = { before: beforeQty, expect: beforeQty + quantity };
      }
      // Документ на сервере мог измениться (или не измениться) — кэш прогона больше не годится.
      this.cacheDocument(doc, null);
      throw error;
    }

    const confirmed = confirmWrite(updated, productHref, beforeQty + quantity);

    // Запись подтверждена (или не подтверждена) — дальше в этом прогоне работаем по этому состоянию.
    this.cacheDocument(doc, confirmed ? withPositions(docJson, positions) : null);

    return {
      docType: doc.type,
      productName: strOf(product, 'name') || '',
      productCode: strOf(product, 'code') || '',
      // Артикул карточки: по нему идёт сверка с БУ по наличию (`buh-check.js`).
      productArticle: strOf(product, 'article') || '',
      productHref,
      quantity,
      uom,
      sourceAfter,
      targetAfter,
      storeBefore,
      // Сервер подтвердил позицию в документе ответом на запись; `false` — 200 без позиции.
      confirmed,
    };
  }

  /**
   * Снимает из документа указанное количество товара. Один товар может стоять
   * несколькими строками: вычитаем по порядку, пока не израсходуем количество.
   */
  async removeQuantity(doc, productHref, productName, quantity) {
    const document = await this.api.document(DOC[doc.type].apiName, doc.id, 'positions');
    const positions = [];
    let found = false;
    let left = quantity;
    for (const position of rowsOf(objOf(document, 'positions'))) {
      const copy = JSON.parse(JSON.stringify(position));
      if (left > EPS && hrefOf(objOf(copy, 'assortment')) === productHref) {
        found = true;
        const current = typeof copy.quantity === 'number' ? copy.quantity : 0;
        const rest = current - left;
        left -= current;
        if (rest > EPS) copy.quantity = rest;
        else continue;
      }
      positions.push(copy);
    }
    if (!found) throw new ApiError(`Позиции «${productName}» уже нет в документе`);
    await this.api.updateDocument(DOC[doc.type].apiName, doc.id, { positions });
  }

  async lookupProduct(code) {
    const product = await this.findProduct(String(code == null ? '' : code).trim());
    return {
      name: strOf(product, 'name') || '',
      code: strOf(product, 'code') || '',
      uom: await this.uomName(objOf(product, 'uom')),
    };
  }

  /**
   * Только точные фильтры: параметр `search` отдаёт частичные совпадения и
   * приводит к добавлению чужого товара.
   */
  async findProduct(code) {
    return this.cachedProduct(`code:${code}`, () => this.searchProduct(code));
  }

  /** Поиск товара по коду, штрихкоду или артикулу — без кэша. */
  async searchProduct(code) {
    for (const field of SEARCH_FIELDS) {
      let rows;
      try {
        rows = rowsOf(await this.api.assortment(`${field}=${code}`, 1));
      } catch (error) {
        if (error instanceof ApiError && error.status === 400) continue;
        throw error;
      }
      if (rows.length > 0) return rows[0];
    }
    throw new ApiError(M.productNotFound(code));
  }

  // -------- остатки

  /**
   * Остаток товара сразу на нескольких складах одним запросом (`report/stock/bystore`):
   * в ответе одна строка на товар и массив `stockByStore` со складами.
   *
   * В `report/stock/all` фильтр по двум складам невозможен, поэтому перемещение
   * раньше требовало двух запросов на каждую строку очереди. Здесь — один.
   * Если отчёт недоступен (версия API без `bystore`), возвращаем `null` и вызывающая
   * сторона откатывается на `stockOf`.
   *
   * @returns {Promise<Map<string, number>|null>} href склада → остаток.
   */
  async stockByStores(metaType, productHref, storeHrefs) {
    const key = metaType === 'variant' ? 'variant' : 'product';
    // Клиент без этого метода — не ошибка: вызывающая сторона откатится на `stockOf`.
    if (typeof this.api.bystore !== 'function') return null;
    try {
      const report = await this.api.bystore({ filter: `${key}=${productHref}`, limit: LIMITS.STOCK_BATCH_LIMIT });
      const wanted = new Set(storeHrefs.filter(Boolean));
      const result = new Map();
      let sawField = false;
      for (const row of rowsOf(report)) {
        if (!Array.isArray(row.stockByStore)) continue;
        sawField = true;
        for (const store of row.stockByStore) {
          const href = hrefOf(store);
          if (!href || !wanted.has(href)) continue;
          result.set(href, (result.get(href) || 0) + stockValue(store));
        }
      }
      // Пустой ответ законен (остатка нет ни на одном складе), поэтому отличаем его
      // от отказа по отсутствию самого поля: без `rows` или без единого `stockByStore`
      // в непустом ответе считаем отчёт недоступным и откатываемся на `stockOf`.
      // Иначе смена схемы отчёта молча давала бы «остаток 0» и ложное «недостаточно товара».
      if (!Array.isArray(report && report.rows)) return null;
      if (report.rows.length > 0 && !sawField) return null;
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status === 400) return null;
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * Остатки на паре складов перемещения: один запрос, при отказе `bystore` — по одному.
   *
   * `report/stock/bystore` — единственный отчёт, где фильтр по двум складам заменён полем
   * `stockByStore` в строке товара. Если сервер этот отчёт не отдал (старая версия API,
   * отсутствует право), `stockByStores` возвращает `null` и мы откатываемся на два отдельных
   * запроса `report/stock/all` — как было раньше, только медленнее.
   *
   * @returns {Promise<{source: number, target: number}>} остаток на исходном и целевом складе.
   */
  async stockPair(metaType, productHref, sourceHref, targetHref) {
    const both = await this.stockByStores(metaType, productHref, [sourceHref, targetHref]);
    if (both) {
      return {
        source: both.get(sourceHref) || 0,
        target: targetHref ? both.get(targetHref) || 0 : 0,
      };
    }
    const source = await this.stockOf(metaType, productHref, sourceHref);
    const target = targetHref ? await this.stockOf(metaType, productHref, targetHref) : 0;
    return { source, target };
  }

  /** Остаток товара на складе (с учётом модификаций — через groupBy). */
  async stockOf(metaType, productHref, storeHref) {
    const key = metaType === 'variant' ? 'variant' : 'product';
    const report = await this.api.stock({
      filter: `${key}=${productHref};store=${storeHref}`,
      groupBy: metaType === 'variant' ? 'variant' : undefined,
      limit: 100,
    });
    return rowsOf(report).reduce((sum, row) => sum + (typeof row.stock === 'number' ? row.stock : 0), 0);
  }

  /**
   * Остатки одного товара на нескольких складах на заданный момент — точечно.
   *
   * Гибридному циклу нужны единицы товаров, а не весь склад: полный отчёт по
   * складу (страницами по 1000 строк) — это и есть та самая долгая загрузка,
   * которую режим обходит. Один запрос на склад, как в `stockOf`.
   */
  async hybridStock(metaType, productHref, storeHrefs, moment = '') {
    const key = metaType === 'variant' ? 'variant' : 'product';
    const result = new Map();
    for (const storeHref of storeHrefs.filter(Boolean)) {
      const filter = moment
        ? `${key}=${productHref};store=${storeHref};moment=${moment}`
        : `${key}=${productHref};store=${storeHref}`;
      const report = await this.api.stock({
        filter,
        groupBy: metaType === 'variant' ? 'variant' : undefined,
        limit: LIMITS.ID_BATCH * 2,
      });
      result.set(storeHref, rowsOf(report).reduce((sum, row) => sum + stockValue(row), 0));
    }
    return result;
  }

  /**
   * Остатки по одному складу, странично, с суммированием по товару.
   *
   * В результат попадают ТОЛЬКО строки с положительным остатком: нулевые и
   * отрицательные (пересорт) в офлайн-снимок не копируются. Полную
   * номенклатуру не догружаем ни при каких условиях — в рабочей базе тысячи
   * товаров и много складов.
   */
  async stockRows(storeHref, moment = '') {
    const result = new Map();
    const filter = moment ? `store=${storeHref};moment=${moment}` : `store=${storeHref}`;
    let offset = 0;
    for (;;) {
      const report = await this.api.stock({
        filter,
        offset,
        limit: LIMITS.PAGE_LIMIT,
      });
      const rows = rowsOf(report);
      for (const row of rows) {
        // Строка отчёта описывает товар напрямую: href в meta.href, полей
        // assortment в ответе нет. Пока читали только assortment, все строки
        // пропускались и остатки приходили нулевыми.
        const href = hrefOf(objOf(row, 'assortment')) || hrefOf(row);
        if (!href) continue;
        const previous = result.get(href);
        result.set(href, {
          name: strOf(row, 'name') || (previous ? previous.name : ''),
          code: strOf(row, 'code') || (previous ? previous.code : ''),
          article: strOf(row, 'article') || (previous ? previous.article : ''),
          uom: (await this.uomName(objOf(row, 'uom'))) || (previous ? previous.uom : ''),
          qty: (previous ? previous.qty : 0) + stockValue(row),
        });
      }
      if (rows.length < LIMITS.PAGE_LIMIT) break;
      offset += LIMITS.PAGE_LIMIT;
      if (offset >= LIMITS.MAX_PAGES * LIMITS.PAGE_LIMIT) break;
    }
    const positive = new Map();
    for (const [href, row] of result) {
      if (row.qty > EPS) positive.set(href, row);
    }
    return positive;
  }

  /** Позиции документа как карта href → количество. */
  async documentPositions(type, id) {
    let doc;
    try {
      doc = await this.api.document(DOC[type].apiName, id, 'positions.assortment');
    } catch (error) {
      if (error instanceof ApiError && error.status === 400) {
        doc = await this.api.document(DOC[type].apiName, id, 'positions');
      } else {
        throw error;
      }
    }
    const result = new Map();
    for (const position of rowsOf(objOf(doc, 'positions'))) {
      const href = hrefOf(objOf(position, 'assortment'));
      if (!href) continue;
      const qty = typeof position.quantity === 'number' ? position.quantity : 0;
      result.set(href, (result.get(href) || 0) + qty);
    }
    return result;
  }

  /** Название, код, артикул, штрихкод и единица измерения по ссылкам на товары. */
  async assortmentInfo(hrefs) {
    if (hrefs.length === 0) return new Map();
    const info = new Map();
    for (let i = 0; i < hrefs.length; i += LIMITS.ID_BATCH) {
      const chunk = hrefs.slice(i, i + LIMITS.ID_BATCH);
      // Только UUID, условия разделяются «;» (через «,» и с полным href API отвечает 400).
      const filter = chunk.map((href) => `id=${uuidOf(href)}`).join(';');
      let rows;
      try {
        rows = rowsOf(await this.api.assortment(filter, LIMITS.ID_BATCH));
      } catch (error) {
        if (error instanceof ApiError && error.status === 400) continue;
        throw error;
      }
      for (const row of rows) {
        const href = hrefOf(row);
        if (!href) continue;
        info.set(href, {
          name: strOf(row, 'name') || '',
          code: strOf(row, 'code') || '',
          article: strOf(row, 'article') || '',
          barcode: barcodeOf(row),
          uom: await this.uomName(objOf(row, 'uom')),
        });
      }
    }
    return info;
  }

  // -------- офлайн-снимок

  /**
   * Собирает локальную копию остатков для работы без сети.
   *
   * Остатки берём только по двум складам перемещения — источнику и цели, и на дату документа, а не на
   * текущий момент. Даты у складов разные: источник — на момент корректировок (`correctionMoment`),
   * цель — на момент перемещения.
   *
   * `options.momentMode = 'move'` возвращает поведение до 2.0.0: обе стороны на дату перемещения. Это для
   * тех, кому после проведения перемещения книга нужна пустой, — настройка `stockMomentMode`.
   */
  async loadSnapshot(move, supply, loss, options = {}) {
    const target = move.target;
    if (!target) throw new ApiError('В перемещении не указан целевой склад');

    const moveMoment = await this.moveMoment(move);
    const byCorrections = options.momentMode !== 'move';
    // Книга, которую правят сканы, — остаток источника на момент списания и оприходования (00:58).
    // Проведённое перемещение (01:00) в отчёт на 00:58 не попадает, поэтому факт, уехавший на целевой
    // склад, не вычитается из книги: оставшийся товар можно списывать и дальше.
    const correction = byCorrections ? await this.correctionMoment(supply, loss) : '';
    const sourceMoment = correction || moveMoment;
    const sourceRows = await this.stockRows(move.store.href, sourceMoment);
    const targetRows = await this.stockRows(target.href, moveMoment);
    // Корректировки позже перемещения: остаток на их момент включает перемещение, и книга обнулится.
    const reversed = Boolean(correction && moveMoment && correction > moveMoment);

    // Позиции документов корректировки тоже держим в индексе: товар может быть
    // в документе, но уже отсутствовать в остатках склада.
    const docRows = new Map();
    for (const doc of [supply, loss].filter(Boolean)) {
      let positions;
      try {
        positions = await this.documentPositions(doc.type, doc.id);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) positions = new Map();
        else throw error;
      }
      for (const [href, qty] of positions) docRows.set(href, (docRows.get(href) || 0) + qty);
    }

    const hrefs = new Set([...sourceRows.keys(), ...targetRows.keys(), ...docRows.keys()]);
    const info = await this.assortmentInfo([...hrefs]);

    const items = [];
    for (const href of hrefs) {
      const source = sourceRows.get(href);
      const targetRow = targetRows.get(href);
      // В снимок идёт товар с положительным остатком хотя бы на одном из двух
      // складов либо позиция документа корректировки.
      const hasDoc = docRows.has(href);
      if (!hasDoc && (source ? source.qty : 0) <= EPS && (targetRow ? targetRow.qty : 0) <= EPS) {
        continue;
      }
      const known = info.get(href);
      const article = firstNonBlank(known && known.article, source && source.article, targetRow && targetRow.article);
      items.push({
        href,
        name: firstNonBlank(known && known.name, source && source.name, targetRow && targetRow.name),
        code: firstNonBlank(known && known.code, source && source.code, targetRow && targetRow.code),
        article,
        // Ключ сверки с бухгалтерским учётом — артикул без пробелов: `БП-0000 1235` → `БП-00001235`.
        buhCode: normalizeCode(article),
        barcode: (known && known.barcode) || '',
        uom: firstNonBlank(known && known.uom, source && source.uom, targetRow && targetRow.uom),
        sourceQty: source ? source.qty : 0,
        targetQty: targetRow ? targetRow.qty : 0,
      });
    }

    return {
      moveId: move.id,
      moveName: move.name,
      savedAt: Date.now(),
      stockMoment: sourceMoment,
      stockMomentKind: correction ? 'corrections' : moveMoment ? 'move' : '',
      momentWarning: reversed ? 'reversed' : '',
      sourceName: move.store.name,
      targetName: target.name,
      sourceHref: move.store.href,
      targetHref: target.href,
      sourceCount: items.filter((item) => item.sourceQty > EPS).length,
      sourceTotal: items.reduce((sum, item) => sum + item.sourceQty, 0),
      targetCount: items.filter((item) => item.targetQty > EPS).length,
      targetTotal: items.reduce((sum, item) => sum + item.targetQty, 0),
      items,
      pending: [],
    };
  }

  /**
   * Дата документов корректировки — списания и оприходования: самая ранняя из двух, либо пустая строка.
   *
   * В схеме инвентаризации они датированы раньше перемещения (00:58 против 01:00), и остатки на 00:58 —
   * это та книга, к которой применяются сканы. Перемещение её не касается: оно проведено на 01:00.
   * Если корректировок нет или у них нет даты — книга берётся на дату перемещения, как раньше.
   */
  async correctionMoment(supply, loss) {
    const moments = [];
    for (const doc of [loss, supply].filter(Boolean)) {
      const moment = await this.docMoment(doc);
      if (moment) moments.push(moment);
    }
    if (moments.length === 0) return '';
    // `ГГГГ-ММ-ДД чч:мм:сс` сравнивается как строка, поэтому сортировка даёт самую раннюю дату.
    return moments.sort()[0];
  }

  /**
   * Дата документа с сервера: документ перечитывается, т.к. дату могли поменять после открытия, а
   * сохранённые ранее `docs` поля `moment` не содержат. Если перечитать не удалось — известная дата.
   */
  async docMoment(doc) {
    const apiName = DOC[doc.type] && DOC[doc.type].apiName;
    if (!apiName) return momentFilter(doc.moment);
    try {
      const fresh = await this.api.document(apiName, doc.id, undefined);
      const moment = momentFilter(strOf(fresh, 'moment'));
      if (moment) return moment;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
    }
    return momentFilter(doc.moment);
  }

  /** Актуальная дата перемещения — через общий `docMoment`. */
  async moveMoment(move) {
    return this.docMoment({ ...move, type: move.type || DocumentType.MOVE });
  }

  // -------- выгрузка очереди

  /**
   * Отправляет накопленные в офлайне позиции в документы в порядке
   * оприходование → списание → перемещение.
   *
   * Ошибка конкретной строки (недостаточно товара, товар удалён) не прерывает
   * выгрузку — строка попадает в `failed` и остаётся в очереди. Прерывают
   * только потеря связи, отказ авторизации и перезагрузка сервера: уже
   * отправленные строки к этому моменту сняты через `onSent`, повтор продолжит
   * с оставшихся. На 429 делаем паузу и повторяем строку.
   */
  /**
   * Выгрузка очереди в документы.
   *
   * Гарантия: строка уходит из очереди только тогда, когда сервер подтвердил, что позиция
   * действительно есть в документе. Отсюда три исхода на строку:
   *
   * - `sent` — запись прошла и подтверждена ответом на запись (позиция есть в документе);
   * - `failed` — отказ по существу (нет товара, не хватает остатка, 4xx) или 200 без позиции:
   *   строка остаётся в очереди с причиной и уйдёт при следующей синхронизации;
   * - `unconfirmed` — исход неизвестен (таймаут/5xx на записи или документ не прочитан):
   *   строка остаётся в очереди с меткой `delivery`, и следующая синхронизация сначала сверяет
   *   документ, а не отправляет повторно — иначе товар задвоится.
   */
  async pushPending(docs, pending, hooks = {}) {
    const onProgress = hooks.onProgress || (() => {});
    const onSent = hooks.onSent || (() => {});
    const onRetained = hooks.onRetained || (() => {});
    const onUnconfirmed = hooks.onUnconfirmed || (() => {});
    let sent = 0;
    const skipped = [];
    const failed = [];
    const unconfirmed = [];
    // Подряд идущие «неизвестные исходы»: каждый стоит одного таймаута записи,
    // поэтому мёртвая сеть без счётчика перемалывала бы очередь по минуте на строку,
    // ничего не отправляя. Дойдя до `SYNC_STALL_LIMIT`, останавливаем прогон.
    let stalled = 0;
    let stopped = '';
    const bumpStall = () => {
      stalled += 1;
      return stalled >= LIMITS.SYNC_STALL_LIMIT;
    };

    this.docCache = new Map();
    this.stockProvider = typeof hooks.stockOf === 'function' ? hooks.stockOf : null;
    try {
      // Документы читаем заранее и параллельно: пакетной записи нужна база по каждому
      // документу, и первая же строка не должна ждать три `GET` подряд.
      await Promise.all(
        Object.values(DocumentType)
          .map((type) => docs[type])
          .filter(Boolean)
          .map((doc) => this.documentJson(doc).catch(() => null)),
      );
      perType: for (const type of SYNC_ORDER) {
        const lines = pending.filter((line) => line.type === type);
        if (lines.length === 0) continue;
        const doc = docs[type];
        if (!doc) {
          skipped.push(...lines);
          continue;
        }

        // Остатки строк, у которых прошлая запись применилась частично. Метка снята,
        // поэтому дальше они пойдут обычной пакетной записью вместе с остальными.
        const rescued = [];
        // Строки с неизвестным исходом прошлой записи сначала сверяются с документом:
        // без этого не понять, какая часть количества уже стоит в позиции.
        for (const line of lines.filter((item) => item.delivery)) {
          onProgress(line);
          const settled = await this.settleDelivery(doc, line);
          if (!settled) {
            unconfirmed.push({ line, reason: M.deliveryInFlight(1) });
            onUnconfirmed(line);
            if (bumpStall()) {
              stopped = M.syncStopped(stalled);
              break perType;
            }
            continue;
          }
          stalled = 0;
          if (settled.delivered > EPS) {
            onSent({ ...line, quantity: settled.delivered });
            sent += 1;
          }
          if (settled.remaining <= EPS) continue;
          // Подтверждённую часть запекаем, метку снимаем, остаток пойдёт пакетной записью.
          // `absolute` — сколько товара должно оказаться в позиции по замыслу прошлой записи.
          // Без него остаток считался бы приращением к тому, что сейчас в документе, и при
          // частично применённой записи (или чужой правке) количество задвоилось бы.
          const rest = {
            ...line,
            quantity: settled.remaining,
            delivery: undefined,
            absolute: settled.expect,
          };
          onRetained(rest);
          rescued.push(rest);
        }

        // Строки без ссылки на товар — старый формат очереди. Их приходится искать по
        // коду и писать по одной: склеить такие строки можно только после поиска.
        for (const line of lines.filter((item) => !item.delivery && !item.productHref)) {
          onProgress(line);
          const outcome = await this.pushSingleLine(doc, line);
          if (outcome.status === 'sent') {
            onSent(line);
            sent += 1;
            stalled = 0;
            continue;
          }
          if (outcome.status === 'unconfirmed') {
            const marked = { ...line, delivery: outcome.delivery };
            unconfirmed.push({ line: marked, reason: outcome.reason });
            onUnconfirmed(marked);
            if (bumpStall()) {
              stopped = M.syncStopped(stalled);
              break perType;
            }
            continue;
          }
          if (outcome.status === 'aborted') throw new ApiError(outcome.reason);
          failed.push({ line, reason: outcome.reason });
          stalled = 0;
        }

        // Пакетная часть: один товар — одна адресная запись, сколько бы раз его ни
        // отсканировали. Это и есть основная экономия запросов.
        const batched = lines.filter((item) => !item.delivery && item.productHref);
        const groups = batch.aggregate([...rescued, ...batched]);
        if (groups.length === 0) continue;
        const docJson = await this.documentJson(doc);
        const rows = batch.rowsOfPositions(rowsOf(objOf(docJson, 'positions')));
        const { actions, rejects } = batch.plan(rows, groups);

        for (const reject of rejects) {
          for (const line of reject.group.lines) {
            onProgress(line);
            failed.push({ line, reason: M.duplicatePosition(line.name || line.code || '') });
          }
        }

        for (const action of actions) {
          for (const line of action.group.lines) onProgress(line);
          // Остаток для расхода и перемещения сверяем по локальному снимку: запрос
          // `report/stock/*` на каждую строку — это как раз то, что растягивало
          // выгрузку на минуты.
          const shortage = this.stockGuard(doc, action.group);
          if (shortage) {
            for (const line of action.group.lines) failed.push({ line, reason: shortage });
            continue;
          }
          const outcome = await this.writeGroup(doc, docJson, action);
          if (outcome.status === 'sent') {
            for (const line of action.group.lines) {
              onSent(line);
              sent += 1;
            }
            stalled = 0;
            continue;
          }
          if (outcome.status === 'unconfirmed') {
            for (const line of action.group.lines) {
              const marked = { ...line, delivery: outcome.delivery };
              unconfirmed.push({ line: marked, reason: outcome.reason });
              onUnconfirmed(marked);
            }
            if (bumpStall()) {
              stopped = M.syncStopped(stalled);
              break perType;
            }
            continue;
          }
          if (outcome.status === 'aborted') throw new ApiError(outcome.reason);
          for (const line of action.group.lines) failed.push({ line, reason: outcome.reason });
          stalled = 0;
        }
      }
    } finally {
      this.docCache = null;
      this.stockProvider = null;
    }
    return { sent, skipped, failed, unconfirmed, stopped };
  }

  /**
   * Одна строка по старинке: поиск товара и `PUT` всего документа.
   *
   * Осталась для двух случаев, где пакетная запись невозможна: строка без ссылки на
   * товар (старый формат очереди) и остаток после неизвестного исхода. Оба редки,
   * поэтому лишние запросы здесь уже не влияют на скорость выгрузки.
   *
   * @returns {Promise<{status: string, reason?: string, delivery?: object}>}
   */
  async pushSingleLine(doc, line) {
    let attempt = 0;
    for (;;) {
      try {
        const result = line.productHref
          ? await this.addItemByHref(doc, line.productHref, line.quantity)
          : await this.addItem(doc, line.code, line.quantity);
        if (result && result.confirmed === false) {
          return {
            status: 'failed',
            reason: M.deliveryNotConfirmed(result.productName || line.name || line.code),
          };
        }
        return { status: 'sent' };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.rateLimited && attempt < LIMITS.RATE_RETRIES) {
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, LIMITS.RATE_PAUSE_MS * attempt));
          continue;
        }
        if (error.delivery) return { status: 'unconfirmed', delivery: error.delivery, reason: error.message };
        if (error.abortsBatch) return { status: 'aborted', reason: error.message };
        return { status: 'failed', reason: error.message };
      }
    }
  }

  /**
   * Проверка остатка перед расходом и перемещением.
   *
   * Считается по локальному снимку, без сети. База снимка — это ровно то, что уже
   * лежит в МойСкладе: подтверждённые строки переносятся в базу по мере выгрузки
   * (`baked`), поэтому цифра честная. Если товара в снимке нет, проверку пропускаем —
   * последнее слово за сервером, а отказ по строке вернётся причиной в отчёт.
   *
   * @returns {string} текст причины или пустая строка, если писать можно
   */
  stockGuard(doc, group) {
    if (!this.stockProvider) return '';
    // Книга ведётся по складу-источнику пары, и списание с оприходованием — документы того же склада,
    // на котором идёт инвентаризация. Документ на другом складе писал бы чужую книгу: сервер увёл бы
    // товар со своего склада, а локальные остатки сдвинулись бы на источнике. Такую строку не пишем —
    // и приход тоже, хотя ему отрицательный остаток не грозит.
    const docStore = doc.store && doc.store.href;
    const bookHref = this.stockProvider.sourceHref;
    if (bookHref && docStore && offline.plainHref(docStore) !== offline.plainHref(bookHref)) {
      return M.storeMismatch(
        DOC[doc.type].genitive,
        (doc.store && doc.store.name) || '',
        this.stockProvider.sourceName || '',
      );
    }
    if (doc.type === DocumentType.SUPPLY) return '';
    const stock = this.stockProvider(doc, group.productHref);
    if (!stock) return '';
    const available = Number(stock.source) || 0;
    if (group.quantity <= available + EPS) return '';
    return M.insufficient(formatQuantity(Math.max(available, 0)));
  }

  /**
   * Запись одной позиции документа.
   *
   * Количество абсолютное: сервер получает готовое значение, поэтому повтор после
   * обрыва не удваивает товар. Ответ проверяем по количеству в позиции — это и есть
   * подтверждение доставки, отдельный `GET` документа не нужен.
   *
   * @returns {Promise<{status: string, reason?: string, delivery?: object}>}
   */
  async writeGroup(doc, docJson, action) {
    if (action.kind === 'keep') return { status: 'sent' };
    const apiName = DOC[doc.type].apiName;
    // Маркер доставки: `before` — сколько было до записи, `expect` — сколько должно стать.
    const delivery = {
      before: Math.max(action.target - action.quantity, 0),
      expect: action.target,
    };
    let attempt = 0;
    for (;;) {
      try {
        const response =
          action.kind === 'create'
            ? await this.api.positionPost(apiName, doc.id, {
                assortment: assortmentLink(action.group.productHref),
                quantity: action.target,
              })
            : await this.api.positionPut(apiName, doc.id, action.positionId, {
                quantity: action.target,
              });
        // 200 с `errors` внутри — не успех: иначе строка уйдёт в «отправлено» молча.
        const errorText = errorTextOf(response);
        if (errorText) return { status: 'failed', reason: errorText };
        const confirmed = batch.delivered(response, action.target);
        if (confirmed === false) {
          const name = (action.group.lines[0] || {}).name || '';
          return { status: 'failed', reason: M.deliveryNotConfirmed(name) };
        }
        if (confirmed === null) {
          // Количество в ответе не пришло — сверить нечем, исход неизвестен.
          this.cacheDocument(doc, null);
          return { status: 'unconfirmed', reason: M.deliveryInFlight(1), delivery };
        }
        this.cacheDocument(
          doc,
          withPositions(docJson, updatedPositions(docJson, action, action.target, response)),
        );
        return { status: 'sent' };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.rateLimited && attempt < LIMITS.RATE_RETRIES) {
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, LIMITS.RATE_PAUSE_MS * attempt));
          continue;
        }
        // Исход записи неизвестен: строка живёт до следующей сверки с документом.
        if (error.unknown) {
          this.cacheDocument(doc, null);
          return { status: 'unconfirmed', reason: error.message, delivery };
        }
        if (error.abortsBatch) return { status: 'aborted', reason: error.message };
        this.cacheDocument(doc, null);
        return { status: 'failed', reason: error.message };
      }
    }
  }

  /**
   * Сверка с документом строки, чья прошлая запись закончилась неизвестно.
   *
   * `delivery.expect` — сколько товара должно было стать в документе после той записи,
   * `delivery.before` — сколько было до неё. Если сервер отдаёт не меньше `expect`, запись
   * применилась: доставленным считаем `expect - before`, остальное (дописанное уже после)
   * уйдёт отдельной записью.
   *
   * @returns {Promise<{delivered: number, remaining: number}|null>} `null` — документ не прочитан.
   */
  async settleDelivery(doc, line) {
    const before = Number(line.delivery && line.delivery.before) || 0;
    const expect = Number(line.delivery && line.delivery.expect) || 0;
    let have;
    try {
      const docJson = await this.documentJson(doc);
      have = quantityInDocument(docJson, line.productHref);
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
    const delivered =
      have + EPS >= expect ? Math.min(Math.max(expect - before, 0), line.quantity) : 0;
    return { delivered, remaining: line.quantity - delivered, expect };
  }

  // -------- единицы измерения

  /**
   * Единица измерения товара. В API `uom` — meta-ссылка без имени, поэтому имя
   * берём из раскрытого объекта, иначе из справочника `entity/uom`. Если
   * единицы нет вовсе, возвращаем базовую `шт` — иначе в строке осталось бы
   * только число.
   */
  async uomName(element) {
    if (!element) return DEFAULT_UOM;
    const expanded = strOf(element, 'name');
    if (expanded && expanded.trim()) return expanded.trim();
    const href = hrefOf(element);
    if (!href) return DEFAULT_UOM;
    const dictionary = await this.uomDictionary();
    return dictionary.get(uuidOf(href)) || DEFAULT_UOM;
  }

  async uomDictionary() {
    if (this.uomCache) return this.uomCache;
    const map = new Map();
    try {
      for (const row of rowsOf(await this.api.uoms(LIMITS.UOM_LIMIT))) {
        const id = strOf(row, 'id');
        if (id) map.set(id, strOf(row, 'name') || '');
      }
    } catch {
      // Справочник недоступен — работаем без единиц измерения, не ломая сканирование.
    }
    if (map.size > 0) this.uomCache = map;
    return map;
  }

  // -------- тексты ошибок

  notFound(type) {
    return `Документ «${DOC[type].title}» с таким номером или ID не найден`;
  }

  emptyMessage(type) {
    return `Укажите номер или ID документа «${DOC[type].title}» в настройках`;
  }
}

function firstNonBlank(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number') return String(value);
  }
  return '';
}

function barcodeOf(row) {
  const barcodes = row && row.barcodes;
  if (!Array.isArray(barcodes)) return '';
  for (const entry of barcodes) {
    if (!entry || typeof entry !== 'object') continue;
    for (const field of BARCODE_FIELDS) {
      const value = strOf(entry, field);
      if (value && value.trim()) return value.trim();
    }
  }
  return '';
}

module.exports = {
  DocumentRepository,
  // чистые хелперы — используются тестами
  uuidOf,
  momentFilter,
  hrefOf,
  metaTypeOf,
  objOf,
  strOf,
  rowsOf,
  stockValue,
  quantityInDocument,
  mergePosition,
  barcodeOf,
  firstNonBlank,
  SEARCH_FIELDS,
};
