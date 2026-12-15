'use strict';

/**
 * Клиент JSON API 1.2 МойСклад: Basic auth, ограничение темпа, разбор ошибок.
 *
 * Работает через встроенный в Node `fetch` (Node 18+), поэтому отдельных
 * зависимостей не нужно. МойСклад требует заголовок Accept-Encoding — его
 * `fetch` выставляет сам, отдельно добавляем Accept и User-Agent.
 */

const { LIMITS, M } = require('./model');

const API_BASE = 'https://api.moysklad.ru/api/remap/1.2/';
const USER_AGENT = 'msklad-portable/1.0 (+https://github.com/alexyalt/mskladwin)';

/** Ошибка запроса к МойСклад с уже готовым русским текстом для интерфейса. */
class ApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = options.status || 0;
    this.cause = options.cause;
    this.detail = options.detail || '';
  }

  /**
   * Ошибка, при которой продолжать пакетную выгрузку бессмысленно: нет связи,
   * сервер перегружен (429/5xx) или не принимает учётные данные (401/403).
   * Остальные ошибки относятся к конкретной строке — очередь продолжается.
   */
  get abortsBatch() {
    if (!this.status) return true; // сеть недоступна
    return this.status === 429 || this.status === 401 || this.status === 403 || this.status >= 500;
  }

  get rateLimited() {
    return this.status === 429;
  }

  /**
   * Исход запроса неизвестен: связь оборвалась, ответ не пришёл или сервер ответил 5xx.
   * Такую строку очереди нельзя ни выбрасывать, ни отправлять повторно «вслепую» —
   * следующая синхронизация сначала спрашивает сервер, не применилась ли позиция.
   */
  get unknown() {
    return !this.status || this.status >= 500;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Очередь не более `max` запросов за `windowMs` — лимит МойСклад 2 запроса/сек. */
class RateLimiter {
  constructor(max = LIMITS.RATE_MAX, windowMs = LIMITS.RATE_WINDOW_MS) {
    this.max = max;
    this.windowMs = windowMs;
    this.starts = [];
    this.chain = Promise.resolve();
  }

  acquire() {
    const run = this.chain.then(() => this._wait());
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async _wait() {
    for (;;) {
      const now = Date.now();
      while (this.starts.length > 0 && now - this.starts[0] >= this.windowMs) this.starts.shift();
      if (this.starts.length < this.max) {
        this.starts.push(now);
        return;
      }
      await sleep(this.starts[0] + this.windowMs - now + 1);
    }
  }
}

/** Текст ошибки по коду ответа + первой ошибке из тела ответа МойСклад. */
function httpMessage(status, body) {
  let detail = '';
  try {
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    const first = parsed && Array.isArray(parsed.errors) ? parsed.errors[0] : null;
    if (first && typeof first.error === 'string') detail = first.error;
  } catch {
    detail = '';
  }
  let base;
  switch (status) {
    case 401:
    case 403:
      base = 'Неверный логин или пароль, либо нет прав доступа';
      break;
    case 404:
      base = 'Объект не найден';
      break;
    case 429:
      base = 'Слишком много запросов, повторите чуть позже';
      break;
    default:
      base = `Ошибка API (${status})`;
  }
  return detail ? `${base}: ${detail}` : base;
}

/**
 * Общий ограничитель темпа на процесс.
 *
 * Раньше `RateLimiter` создавался в каждом клиенте, а клиенты плодятся: открытие документов,
 * поиск этикетки, печать. Две независимые цепочки дают 4 запроса в секунду вместо двух —
 * сервер отвечает 429, клиент ждёт и повторяет, и со стороны это выглядит как «долго идёт
 * соединение». Общий ограничитель держит суммарный темп по всем клиентам процесса.
 */
const sharedLimiter = new RateLimiter();

/** `fetch` без таймаута висит бесконечно — ставим свой. */
function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

const isTimeout = (error) =>
  Boolean(error) && (error.name === 'TimeoutError' || error.name === 'AbortError');

/**
 * @param {{login: string, password: string, baseUrl?: string, limiter?: object, timeoutMs?: number}} options
 */
function createClient(options) {
  const login = String(options.login || '');
  const password = String(options.password || '');
  const baseUrl = options.baseUrl || API_BASE;
  const limiter = options.limiter || sharedLimiter;
  const auth =
    'Basic ' + Buffer.from(`${login}:${password}`, 'utf8').toString('base64');

  async function request(method, pathName, { query, body } = {}) {
    const url = new URL(pathName, baseUrl);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue;
        url.searchParams.set(key, String(value));
      }
    }

    const startedAt = Date.now();
    /** Один запрос — одна строка журнала. Ошибка журнала не должна ломать запрос. */
    const notify = (status, errorText) => {
      if (typeof options.onEvent !== 'function') return;
      try {
        options.onEvent({
          method,
          path: pathName,
          status,
          ms: Date.now() - startedAt,
          error: errorText || '',
        });
      } catch {
        // журнал не участвует в обмене
      }
    };

    await limiter.acquire();

    const headers = {
      Accept: 'application/json;charset=utf-8',
      Authorization: auth,
      'User-Agent': USER_AGENT,
    };
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json;charset=utf-8';
      payload = JSON.stringify(body);
    }

    // Таймаут покрывает и чтение тела ответа: зависший сокет больше не держит очередь операций.
    const timeoutMs =
      options.timeoutMs || (method === 'GET' ? LIMITS.REQUEST_TIMEOUT_MS : LIMITS.WRITE_TIMEOUT_MS);
    const timeoutMessage = () => M.requestTimeout(Math.round(timeoutMs / 1000));

    let response;
    try {
      response = await fetch(url, { method, headers, body: payload, signal: timeoutSignal(timeoutMs) });
    } catch (error) {
      notify(0, isTimeout(error) ? 'таймаут' : 'нет связи');
      throw new ApiError(isTimeout(error) ? timeoutMessage() : M.noConnection, { cause: error });
    }

    let text;
    try {
      text = await response.text();
    } catch (error) {
      notify(response.status, 'тело ответа не прочиталось');
      throw new ApiError(isTimeout(error) ? timeoutMessage() : M.noConnection, { cause: error });
    }
    notify(response.status, response.ok ? '' : text.slice(0, 120));
    if (!response.ok) {
      throw new ApiError(httpMessage(response.status, text), {
        status: response.status,
        detail: text.slice(0, 400),
      });
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new ApiError(`Некорректный ответ API (${response.status})`, {
        status: response.status,
        cause: error,
        detail: text.slice(0, 400),
      });
    }
  }

  return {
    get: (pathName, query) => request('GET', pathName, { query }),
    put: (pathName, body) => request('PUT', pathName, { body }),

    /** Справочник номенклатуры с точным фильтром. */
    assortment: (filter, limit = 1) =>
      request('GET', 'entity/assortment', { query: { filter, limit } }),

    /** Один документ; `expand` раскрывает склады (поддерживается не везде). */
    document: (type, id, expand) =>
      request('GET', `entity/${type}/${id}`, { query: { expand } }),

    /** Список документов по фильтру (поиск по номеру). */
    documents: (type, filter, expand) =>
      request('GET', `entity/${type}`, { query: { filter, expand } }),

    /**
     * Запись позиций документа целиком.
     *
     * `PUT` всего документа заменяет набор позиций полностью, поэтому при выгрузке
     * очереди он не используется: им стирается всё, что успели добавить из
     * веб-интерфейса или со второго терминала. Оставлен для ручных операций.
     */
    updateDocument: (type, id, body) => request('PUT', `entity/${type}/${id}`, { body }),

    /**
     * Адресная запись одной позиции: `PUT entity/{type}/{id}/positions/{positionId}`.
     *
     * Меняется ровно одна строка документа, остальные не трогаются. Количество
     * абсолютное — сервер получает готовое значение, а не приращение, поэтому
     * повторная отправка той же пачки не меняет результат.
     */
    positionPut: (type, id, positionId, body) =>
      request('PUT', `entity/${type}/${id}/positions/${positionId}`, { body }),

    /** Новая позиция документа: `POST entity/{type}/{id}/positions`. */
    positionPost: (type, id, body) => request('POST', `entity/${type}/${id}/positions`, { body }),

    /** Отчёт об остатках: странично, с фильтром по складу или товару. */
    stock: ({ filter, groupBy, offset = 0, limit = LIMITS.PAGE_LIMIT }) =>
      request('GET', 'report/stock/all', {
        query: { filter, groupBy, offset, limit },
      }),

    /** Справочник единиц измерения: `uom` у товара приходит только meta-ссылкой. */
    uoms: (limit = LIMITS.UOM_LIMIT) => request('GET', 'entity/uom', { query: { limit } }),

    /**
     * Отчёт об остатках по складам: одна строка на товар и массив `stockByStore`.
     * Единственный способ узнать остаток сразу на двух складах одним запросом —
     * фильтр `report/stock/all` по двум складам не поддерживает.
     */
    bystore: ({ filter, moment, offset = 0, limit = LIMITS.STOCK_BATCH_LIMIT }) =>
      request('GET', 'report/stock/bystore', {
        query: { filter, moment, offset, limit },
      }),

    store: (id) => request('GET', `entity/store/${id}`),
  };
}

module.exports = { createClient, ApiError, RateLimiter, httpMessage, API_BASE, sharedLimiter };
