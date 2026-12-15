'use strict';

/**
 * Встроенный HTTP-сервер: REST API для веб-интерфейса + статика из `src/web`.
 *
 * Безопасность:
 * - слушает только 127.0.0.1 (не 0.0.0.0) — с других машин сервер недоступен;
 * - проверка заголовка Host (127.0.0.1/localhost + наш порт) — защита от DNS rebinding;
 * - на каждый запуск генерируется случайный ключ. Окно приложения открывает
 *   `/?key=<ключ>`, сервер ставит HttpOnly-cookie `SameSite=Strict`, без неё API
 *   отвечает 401. Чужие страницы в браузере (CSRF) и другие локальные пользователи
 *   без ключа к API не попадут;
 * - изменяющие запросы принимаются только с JSON-телом и своим Origin.
 *
 * Без внешних зависимостей: только `node:http`.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { ApiError } = require('./moysklad');
const { M } = require('./model');
const labels = require('./labels');
const { DocumentRepository } = require('./documents');
const { messageOf } = require('./session');

const HOST = '127.0.0.1';
const COOKIE = 'msklad_key';
const MAX_BODY = 1024 * 1024;
const WEB_ROOT = path.resolve(__dirname, '..', 'web');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function parseCookies(header) {
  const result = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': typeof body === 'string' || Buffer.isBuffer(body) ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers['content-type'] || '');
    if (!type.startsWith('application/json')) {
      reject(Object.assign(new Error('Ожидается application/json'), { status: 415 }));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Слишком большой запрос'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('Некорректный JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(WEB_ROOT, relative);
  if (!file.startsWith(WEB_ROOT + path.sep)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (error, data) => {
    if (error) return send(res, 404, 'Not found');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    });
    res.end(data);
  });
}

/**
 * @param {object} options
 * @param {import('./session').Session} options.session
 * @param {import('./settings').SettingsStore} options.settings
 * @param {object} options.info сведения о приложении (версия, каталог данных)
 * @param {(settings: object) => object} [options.clientFactory]
 * @param {string} [options.key] ключ доступа (по умолчанию случайный)
 * @param {Function} [options.printImpl]
 */
function createApp(options) {
  const { session, settings } = options;
  const key = options.key || crypto.randomBytes(24).toString('hex');
  const printImpl = options.printImpl || labels.print;
  // Голосовые подсказки необязательны: без них (тесты, старый bootstrap) — просто тишина.
  const voice = options.voice || null;
  const voiceStatus = () => (voice ? voice.status() : { enabled: false });
  let port = 0;

  const routes = {
    'GET /api/info': () => ({ ...options.info, dataDir: options.info.dataDir }),
    'GET /api/state': () => session.state(),
    'GET /api/summary': () => ({
      lines: session.summary(),
      settings: settings.publicView(),
      buh: session.buhStatus(settings.load()),
      voice: voiceStatus(),
    }),
    'POST /api/start': async (body) => {
      const outcome = await session.start(body || {});
      return { ...session.state(), warnings: outcome.warnings };
    },
    'POST /api/stop': async () => {
      await session.stop();
      return session.state();
    },
    'POST /api/doctype': (body) => {
      session.setDocType(body.type);
      return session.state();
    },
    'POST /api/scan': async (body) => {
      // Новый код обрывает звучащую фразу сразу, не дожидаясь ответа: старое название
      // не должно договариваться поверх новой подсказки.
      if (voice) voice.cancel();
      const result = await session.submit(body.code, body.quantity, body.docType);
      const state = session.state();
      // Готовая фраза для озвучки; интерфейс отдаёт её в /api/voice/say после звука успеха.
      // `speech` — текст для экрана, `speechSegments` — он же с режимом чтения цифр
      // (код товара читается по группам, количество — числом).
      state.speech = voice && result ? voice.speechFor(result) : '';
      state.speechSegments = voice && result ? voice.segmentsFor(result) : [];
      return state;
    },
    'POST /api/voice/say': (body) => {
      // Интерфейс присылает либо готовые сегменты (с режимом чтения цифр), либо текст.
      const text = String(body.text || '').trim();
      const segments = Array.isArray(body.segments) ? body.segments : [];
      const input = segments.length ? segments : text;
      const spoken = voice && input ? voice.say(input) : false;
      return { spoken, voice: voiceStatus() };
    },
    // Ручная остановка озвучки: тем же путём интерфейс гасит фразу, начатую до скана.
    'POST /api/voice/stop': () => ({ cancelled: voice ? voice.cancel() : false, voice: voiceStatus() }),
    'GET /api/voice': () => voiceStatus(),
    'POST /api/buh/check': () => session.buhStatus(settings.load()),
    'POST /api/remove': async (body) => {
      await session.remove(body.seq);
      return session.state();
    },
    'POST /api/journal/clear': async () => {
      await session.clearJournal();
      return session.state();
    },
    'POST /api/offline': async (body) => {
      await session.setOffline(body.enabled === true);
      return session.state();
    },
    // Режим работы: online | offline | hybrid. Гибрид — локальный снимок плюс
    // фоновая выгрузка и сверка остатков; см. `session.setMode`.
    'POST /api/mode': async (body) => {
      await session.setMode(String(body.mode || 'online'));
      return session.state();
    },
    'POST /api/alerts/clear': () => {
      session.clearAlerts();
      return session.state();
    },
    // Остатки склада из локальной копии — окно подбора товара по названию в офлайне.
    'POST /api/offline/stock': (body) => session.stockPicker(body.side),
    'POST /api/sync': async () => {
      await session.sync();
      return session.state();
    },
    'GET /api/export': () => {
      const text = session.exportText();
      return { text, empty: !text, emptyMessage: M.exportEmpty };
    },
    'POST /api/settings': (body) => {
      const current = settings.load();
      const next = { ...current };
      for (const field of ['login', 'moveInput', 'supplyInput', 'lossInput', 'printServer']) {
        if (typeof body[field] === 'string') next[field] = body[field].trim();
      }
      if (typeof body.password === 'string' && body.password) next.password = body.password;
      if (typeof body.internalBarcodesOnly === 'boolean') next.internalBarcodesOnly = body.internalBarcodesOnly;
      if (typeof body.buhEnabled === 'boolean') next.buhEnabled = body.buhEnabled;
      for (const field of ['buhFile', 'voicePython', 'voiceModel', 'voiceSpeaker']) {
        if (typeof body[field] === 'string') next[field] = body[field].trim();
      }
      if (Array.isArray(body.voiceScenarios)) next.voiceScenarios = body.voiceScenarios;
      if (body.voiceNameLength !== undefined) next.voiceNameLength = body.voiceNameLength;
      if (body.journalLimit !== undefined) next.journalLimit = body.journalLimit;
      if (body.voiceRates !== undefined) next.voiceRates = body.voiceRates;
      if (body.voiceOrder !== undefined) next.voiceOrder = body.voiceOrder;
      if (body.voiceSpeakers !== undefined) next.voiceSpeakers = body.voiceSpeakers;
      if (body.markTexts !== undefined) next.markTexts = body.markTexts;
      if (body.stockMomentMode !== undefined) next.stockMomentMode = body.stockMomentMode;
      settings.save(next);
      // Режим даты снимка действует со следующего снимка: переснимать остатки по смене поля не будем —
      // это запросы к серверу, а работающий склад не должен ждать. Какая дата в снимке сейчас, видно в
      // итоге загрузки.
      // Лимит журнала применяется сразу: если его уменьшили, лишние записи уходят из памяти и с диска.
      session.applyJournalLimit();
      if (voice) {
        try {
          voice.apply(settings.load());
        } catch (error) {
          console.error('[voice]', error.message);
        }
      }
      return { ...settings.publicView(), buh: session.buhStatus(settings.load()), voice: voiceStatus() };
    },
    'POST /api/label/lookup': async (body) => {
      const code = String(body.code || '').trim();
      if (!code) throw new ApiError(M.codeRequired);
      const current = settings.load();
      if (!current.login || !current.password) throw new ApiError(M.needLogin);
      const factory = options.clientFactory || session.clientFactory;
      const repository = new DocumentRepository(factory(current));
      return repository.lookupProduct(code);
    },
    'POST /api/label/print': async (body) => {
      const code = String(body.code || '').trim();
      if (!code) throw new ApiError(M.codeRequired);
      const count = labels.parseCount(body.count);
      if (count === null) throw new ApiError('Количество: целое число не меньше 1');
      const address = settings.load().printServer;
      if (!address) throw new ApiError(M.labelNoServer);
      const result = await printImpl(address, code, count);
      return { ...result, message: M.labelPrinted(result.name || code, result.printed) };
    },
  };

  function hostAllowed(req) {
    const host = String(req.headers.host || '').toLowerCase();
    return host === `${HOST}:${port}` || host === `localhost:${port}`;
  }

  function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // запросы не из браузера (тесты, curl) — защищены ключом
    return origin === `http://${HOST}:${port}` || origin === `http://localhost:${port}`;
  }

  async function handle(req, res) {
    if (!hostAllowed(req)) return send(res, 421, 'Misdirected request');
    const url = new URL(req.url, `http://${HOST}:${port}`);
    const cookies = parseCookies(req.headers.cookie);
    const authorized = safeEqual(cookies[COOKIE], key) || safeEqual(req.headers['x-msklad-key'], key);

    // Первый вход: ключ в адресе → cookie и редирект на чистый адрес.
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('key')) {
      if (!safeEqual(url.searchParams.get('key'), key)) return send(res, 403, 'Неверный ключ доступа');
      res.writeHead(303, {
        ...SECURITY_HEADERS,
        'Set-Cookie': `${COOKIE}=${key}; HttpOnly; SameSite=Strict; Path=/`,
        Location: '/',
      });
      return res.end();
    }

    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      if (!authorized && (url.pathname === '/' || url.pathname.endsWith('.html'))) {
        return send(res, 401, 'Откройте приложение через msklad-portable.exe');
      }
      return serveStatic(res, url.pathname);
    }

    if (!authorized) return send(res, 401, { error: 'Нет доступа' });
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(res, 404, { error: 'Не найдено' });

    try {
      let body = {};
      if (req.method === 'POST') {
        if (!originAllowed(req)) return send(res, 403, { error: 'Чужой Origin' });
        body = await readJson(req);
      }
      const result = await route(body || {});
      return send(res, 200, result);
    } catch (error) {
      if (error && error.status && !(error instanceof ApiError)) {
        return send(res, error.status, { error: error.message });
      }
      const message = messageOf(error);
      if (!(error instanceof ApiError)) console.error('[server]', error);
      return send(res, error instanceof ApiError ? 400 : 500, {
        error: message,
        state: safeState(session),
      });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error('[server] необработанная ошибка', error);
      if (!res.headersSent) send(res, 500, { error: 'Внутренняя ошибка' });
    });
  });

  return {
    server,
    key,
    /** Запуск: сначала предпочтительный порт, при занятости — любой свободный. */
    listen(preferredPort = 0) {
      return new Promise((resolve, reject) => {
        const tryPort = (candidate, fallback) => {
          const onError = (error) => {
            server.off('listening', onListening);
            if (fallback && error.code === 'EADDRINUSE') tryPort(0, false);
            else reject(error);
          };
          const onListening = () => {
            server.off('error', onError);
            port = server.address().port;
            resolve({ port, url: `http://${HOST}:${port}/`, entry: `http://${HOST}:${port}/?key=${key}` });
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(candidate, HOST);
        };
        tryPort(preferredPort, preferredPort !== 0);
      });
    },
    close() {
      if (voice) voice.stop();
      return new Promise((resolve) => server.close(() => resolve()));
    },
    get port() {
      return port;
    },
  };
}

function safeState(session) {
  try {
    return session.state();
  } catch {
    return null;
  }
}

module.exports = { createApp, HOST, COOKIE, parseCookies };
