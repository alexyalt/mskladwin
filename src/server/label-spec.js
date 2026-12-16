'use strict';

/**
 * Макет этикетки 58×40 мм — общий для всех рендеров.
 *
 * Геометрия снята с настоящей печати МойСклада (та, что приходит на принтер): это
 * страница ровно 58×40 мм, холст шаблона 4 px/мм, отсюда все числа ниже. Модуль
 * ничего не рисует сам — он отдаёт список примитивов в пунктах (1/72 дюйма), а
 * HTML- и SVG-рендер только раскладывают их по местам. Так у предпросмотра и у
 * печати не может разойтись геометрия.
 *
 * Координаты — от левого верхнего угла страницы, ось Y вниз (как в CSS и SVG).
 */

const barcode = require('./label-barcode');

const PAGE = Object.freeze({ widthMm: 58, heightMm: 40 });

// Все числа — в пунктах.
const FRAME = Object.freeze({ x: 7.09, y: 7.09, w: 148.81, h: 99.2, stroke: 1 });
const NAME = Object.freeze({ x: 28.3, y: 19.64, w: 127.6, h: 52, size: 11, line: 13, maxLines: 4 });
const DATE = Object.freeze({ x: 9, y: 80.64, size: 9 });
const QTY = Object.freeze({ x: 56.7, y: 78.7, w: 28.3, h: 9.9, r: 4.95, size: 9 });
const ARTICLE = Object.freeze({ x: 28.3, y: 80.64, w: 127.6, size: 9 });
const BARS = Object.freeze({
  x: 22.9,
  y: 89.3,
  moduleW: 1.3,
  guardH: 15.3,
  dataH: 13.1,
  digitsY: 103.34,
  digitsSize: 4.38,
});
const CODE = Object.freeze({ x: 9.2, y: 9.2, w: 23.4, h: 67.3, size: 21.3, inner: 61 });

/**
 * Ширина строки без шрифтового движка — оценка по средним метрикам sans-шрифта.
 *
 * Точных метрик тут быть не может: в песочнице и на машине разные шрифты, а
 * тянуть в portable-сборку парсер TTF ради переноса строк — перебор. Оценка
 * завышена намеренно: лучше перенести строку раньше, чем уронить текст на рамку.
 */
const NARROW = new Set([' ', '.', ',', ':', ';', '!', "'", '|', 'i', 'j', 'l', 'I', '1', '(', ')', '[', ']', '-', '/']);
const WIDE = new Set(['Ж', 'Ш', 'Щ', 'М', 'Ю', 'Ф', 'Ы', 'W', 'M', 'm', 'w', 'ф', 'ш', 'щ', 'ю', 'ж']);

function textWidth(text, size) {
  let units = 0;
  for (const char of String(text)) {
    if (NARROW.has(char)) units += 0.34;
    else if (WIDE.has(char)) units += 0.82;
    else if (char === char.toUpperCase() && char !== char.toLowerCase()) units += 0.68;
    else units += 0.56;
  }
  return units * size;
}

/** Перенос по словам с обрезкой лишнего: возвращает не больше `maxLines` строк. */
function wrapText(text, width, size, maxLines) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let current = '';
  for (let i = 0; i < words.length; i += 1) {
    const candidate = current ? `${current} ${words[i]}` : words[i];
    if (textWidth(candidate, size) <= width || !current) {
      current = candidate;
      continue;
    }
    lines.push(current);
    current = words[i];
    if (lines.length === maxLines - 1) {
      // Последняя строка забирает остаток и обрезается по ширине — так на
      // этикетке видно, что наименование не влезло, а не пропадает хвост молча.
      current = [current, ...words.slice(i + 1)].join(' ');
      i = words.length;
      break;
    }
  }
  if (current) lines.push(current);

  const trimmed = lines.slice(0, maxLines);
  if (lines.length > maxLines || (trimmed.length && textWidth(trimmed[trimmed.length - 1], size) > width)) {
    const last = trimmed.length - 1;
    let line = trimmed[last];
    while (line.length > 1 && textWidth(`${line}…`, size) > width) line = line.slice(0, -1);
    trimmed[last] = `${line}…`;
  }
  return trimmed;
}

/** Дата этикетки в формате МойСклада: ДД.ММ.ГГГГ. */
function formatDate(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;
}

/**
 * Примитивы кода товара на повёрнутой чёрной плашке.
 *
 * Плашка идёт вдоль левого края и читается снизу вверх, поэтому кегль подбирается
 * под её высоту, а не под ширину: длинный код иначе вылезет за пределы плашки.
 */
function codePlate(text) {
  const value = String(text || '').trim();
  const items = [{ type: 'rect', ...CODE, fill: '#000' }];
  if (!value) return items;
  const width = textWidth(value, 1) || 1;
  const size = Math.min(CODE.size, CODE.inner / width);
  items.push({
    type: 'text',
    x: CODE.x + CODE.w / 2,
    y: CODE.y + CODE.h / 2,
    size,
    text: value,
    color: '#fff',
    bold: true,
    align: 'center',
    vertical: 'middle',
    rotate: -90,
  });
  return items;
}

/**
 * Полосы и человекочитаемые цифры под ними.
 *
 * Полосы отдаются одним примитивом `barcode`, а не набором прямоугольников:
 * рендер вправе нарисовать их картинкой, чтобы браузер не округлял каждую полосу
 * по отдельности (см. label-png.js).
 */
function barcodeItems(resolved) {
  if (!resolved) return [];
  const items = [
    {
      type: 'barcode',
      x: BARS.x,
      y: BARS.y,
      w: resolved.modules.length * BARS.moduleW,
      h: BARS.guardH,
      moduleW: BARS.moduleW,
      modules: resolved.modules,
      guards: resolved.guards,
      guardHeight: BARS.guardH,
      dataHeight: BARS.dataH,
    },
  ];

  for (const group of resolved.groups) {
    const from = BARS.x + group.from * BARS.moduleW;
    const to = BARS.x + group.to * BARS.moduleW;
    items.push({
      type: 'text',
      x: group.align === 'right' ? from : (from + to) / 2,
      y: BARS.digitsY,
      size: BARS.digitsSize,
      text: group.text,
      color: '#000',
      align: group.align,
      mono: true,
    });
  }
  return items;
}

/**
 * Собирает макет из позиции снимка.
 *
 * @param {{name?: string, code?: string, article?: string, barcode?: string}} item
 * @param {{qty?: number|string, date?: Date}} options
 * @returns {{page: object, items: object[], warnings: string[], barcode: object|null}}
 */
function buildLabel(item, options = {}) {
  const source = item || {};
  const warnings = [];
  const name = String(source.name || '').trim();
  const code = String(source.code || '').trim();
  const article = String(source.article || '').trim();
  const qty = options.qty == null ? '' : String(options.qty).trim();
  const date = options.date instanceof Date ? options.date : new Date();

  if (!name) warnings.push('нет наименования');
  if (!qty) warnings.push('не указано количество');
  if (!code) warnings.push('нет кода товара');

  const resolved = barcode.resolve(source.barcode);
  if (!resolved) {
    if (String(source.barcode || '').trim()) {
      warnings.push(`штрихкод «${source.barcode}» не EAN-13/EAN-8 — полосы не печатаются`);
    } else {
      warnings.push('у товара нет штрихкода — полосы не печатаются');
    }
  } else if (resolved.fixed) {
    warnings.push(`контрольная цифра штрихкода исправлена: ${resolved.value}`);
  }

  const lines = wrapText(name, NAME.w, NAME.size, NAME.maxLines);
  if (lines.length && lines[lines.length - 1].endsWith('…')) warnings.push('наименование обрезано');

  const items = [];
  items.push({ type: 'rect', x: FRAME.x, y: FRAME.y, w: FRAME.w, h: FRAME.h, stroke: '#000', strokeWidth: FRAME.stroke });

  // Блок наименования центрируется вертикально в своей зоне: одна строка встаёт
  // по центру, четыре занимают всю зону — как в исходном шаблоне.
  const blockHeight = lines.length * NAME.line;
  const top = NAME.y + (NAME.h - blockHeight) / 2;
  lines.forEach((line, index) => {
    items.push({
      type: 'text',
      x: NAME.x + NAME.w / 2,
      y: top + index * NAME.line + NAME.line / 2,
      size: NAME.size,
      text: line,
      color: '#000',
      align: 'center',
      vertical: 'middle',
      lineHeight: NAME.line,
    });
  });

  items.push({
    type: 'text',
    x: DATE.x,
    y: DATE.y,
    size: DATE.size,
    text: formatDate(date),
    color: '#000',
    align: 'left',
  });

  items.push({ type: 'rect', x: QTY.x, y: QTY.y, w: QTY.w, h: QTY.h, stroke: '#000', strokeWidth: 1, radius: QTY.r });
  if (qty) {
    items.push({
      type: 'text',
      x: QTY.x + QTY.w / 2,
      y: QTY.y + QTY.h / 2,
      size: QTY.size,
      text: qty,
      color: '#000',
      align: 'center',
      vertical: 'middle',
    });
  }

  if (article) {
    items.push({
      type: 'text',
      x: ARTICLE.x + ARTICLE.w,
      y: ARTICLE.y,
      size: ARTICLE.size,
      text: article,
      color: '#000',
      align: 'right',
    });
  }

  items.push(...barcodeItems(resolved));
  items.push(...codePlate(code));

  return { page: PAGE, items, warnings, barcode: resolved };
}

module.exports = {
  PAGE,
  FRAME,
  NAME,
  BARS,
  CODE,
  buildLabel,
  wrapText,
  textWidth,
  formatDate,
};
