'use strict';

/**
 * Печать этикеток — порт `LabelClient` / `LabelViewModel`.
 *
 * Сервер печати (`labelserver/server.py` из Android-репозитория) принимает
 * `POST /print {"code": "...", "count": N}` и отвечает `{"ok": true, "name": ..., "printed": N}`.
 * Адрес — IP или имя, порт по умолчанию 5000. Обращение идёт с сервера приложения,
 * а не из браузера, поэтому CORS сервера печати не нужен.
 */

const { ApiError } = require('./moysklad');
const { M } = require('./model');

const DEFAULT_PORT = 5000;
const PATTERN = /^(?:https?:\/\/)?([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?\/?$/;
const TIMEOUT_MS = 120000;

/** `host[:port]` → `http://host:port`, либо null для некорректного адреса. */
function parseAddress(input) {
  const match = PATTERN.exec(String(input == null ? '' : input).trim());
  if (!match) return null;
  const port = match[2] ? Number(match[2]) : DEFAULT_PORT;
  if (!(port >= 1 && port <= 65535)) return null;
  return `http://${match[1]}:${port}`;
}

/** Количество этикеток: пусто → 1, иначе целое ≥ 1. */
function parseCount(text) {
  const trimmed = String(text == null ? '' : text).trim();
  if (!trimmed) return 1;
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 ? value : null;
}

async function print(address, code, count, fetchImpl = fetch) {
  const base = parseAddress(address);
  if (!base) throw new ApiError(M.labelWrongAddress);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response;
  let text;
  try {
    response = await fetchImpl(`${base}/print`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, count }),
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    throw new ApiError(`Сервер печати недоступен: ${error.message || error}`);
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!response.ok) {
    const detail = json && typeof json.error === 'string' ? json.error : null;
    throw new ApiError(detail || `Сервер печати вернул ошибку (HTTP ${response.status})`);
  }
  if (!json || json.ok !== true) throw new ApiError('Неожиданный ответ сервера печати');
  return {
    name: typeof json.name === 'string' ? json.name : '',
    printed: Number.isInteger(json.printed) ? json.printed : count,
  };
}

module.exports = { parseAddress, parseCount, print, DEFAULT_PORT };
