'use strict';

/**
 * Форматирование количеств и времени.
 *
 * Повторяет `BigDecimal.valueOf(value).setScale(3, HALF_UP).stripTrailingZeros().toPlainString()`
 * из Android-версии: до трёх знаков после запятой, округление половины «вверх»
 * (от нуля), без хвостовых нулей. `toFixed` не годится напрямую — он даёт
 * двоичные артефакты вида 1.005 → 1.00, поэтому округляем вручную.
 */

const SCALE = 3;

function roundHalfUp(value, scale = SCALE) {
  const factor = 10 ** scale;
  const scaled = value * factor;
  // +1e-9 компенсирует представление чисел вроде 1.0005 * 1000 = 1000.4999999999999
  const rounded =
    scaled >= 0
      ? Math.floor(scaled + 0.5 + 1e-9)
      : Math.ceil(scaled - 0.5 - 1e-9);
  return rounded / factor;
}

/** Количество в виде строки без хвостовых нулей: 16 → "16", 2.50 → "2.5". */
function formatQuantity(value) {
  const number = typeof value === 'number' ? value : toNumber(value);
  if (!Number.isFinite(number)) return '0';
  if (Math.abs(number) >= 1e15) return String(number);
  const rounded = roundHalfUp(number, SCALE);
  if (rounded === 0) return '0';
  return rounded
    .toFixed(SCALE)
    .replace(/0+$/, '')
    .replace(/\.$/, '');
}

/** Количество с единицей измерения: «2 шт». Без единицы — только число. */
function withUom(value, uom) {
  const quantity = formatQuantity(value);
  const unit = (uom || '').trim();
  return unit ? `${quantity} ${unit}` : quantity;
}

/** Число из пользовательского ввода: запятая как десятичный разделитель. */
function toNumber(value) {
  if (typeof value === 'number') return value;
  const text = String(value == null ? '' : value).trim().replace(',', '.');
  if (text === '') return NaN;
  return Number(text);
}

/**
 * Количество из поля ввода: пустое поле — одна штука, иначе число > 0.
 * Возвращает `null`, если ввод некорректный.
 */
function parseQuantity(text) {
  const raw = String(text == null ? '' : text).trim();
  if (raw === '') return 1;
  const value = toNumber(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** Время синхронизации в формате «дд.ММ чч:мм». */
function formatTime(at, now = new Date()) {
  if (!at) return '—';
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  // `now` не используется в расчёте, параметр оставлен для предсказуемости тестов.
  void now;
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

module.exports = { formatQuantity, withUom, parseQuantity, toNumber, roundHalfUp, formatTime };
