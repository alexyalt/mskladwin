'use strict';

/**
 * SVG-рендер этикетки — предпросмотр без печати.
 *
 * Рисует те же примитивы, что уходят в печать, поэтому расхождение макета видно
 * сразу: файл открывается в браузере, размер задан в миллиметрах, масштаб 1:1.
 * Заодно это способ проверить этикетку на машине без принтера.
 */

const esc = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const num = (value) => Number(value.toFixed(2));

function rect(item) {
  const radius = item.radius ? ` rx="${num(item.radius)}" ry="${num(item.radius)}"` : '';
  const fill = item.fill || 'none';
  const stroke = item.stroke || 'none';
  const width = item.strokeWidth || 0;
  return (
    `<rect x="${num(item.x)}" y="${num(item.y)}" width="${num(item.w)}" height="${num(item.h)}"` +
    `${radius} fill="${fill}" stroke="${stroke}" stroke-width="${num(width)}"/>`
  );
}

function text(item) {
  const anchor = item.align === 'center' ? 'middle' : item.align === 'right' ? 'end' : 'start';
  const baseline = item.vertical === 'middle' ? 'dominant-baseline="central"' : '';
  const family = item.mono ? 'Helvetica, Arial, sans-serif' : "'PT Sans','Segoe UI',Arial,sans-serif";
  const weight = item.bold ? ' font-weight="700"' : '';
  const rotate = item.rotate ? ` transform="rotate(${num(item.rotate)} ${num(item.x)} ${num(item.y)})"` : '';
  return (
    `<text x="${num(item.x)}" y="${num(item.y)}" font-size="${num(item.size)}" ` +
    `font-family="${family}"${weight} fill="${item.color || '#000'}" asymmetric="false" ` +
    `text-anchor="${anchor}" ${baseline}${rotate}>${esc(item.text)}</text>`
  );
}

/**
 * Полосы раскладываются в прямоугольники: SVG остаётся векторным, поэтому
 * предпросмотр на экране выходит резче печати — так и должно быть.
 */
function barcodeRects(item) {
  const guards = new Set(item.guards);
  const rects = [];
  let start = -1;
  const flush = (end) => {
    if (start < 0) return;
    const height = guards.has(start) ? item.guardHeight : item.dataHeight;
    rects.push(
      `<rect x="${num(item.x + start * item.moduleW)}" y="${num(item.y)}" ` +
        `width="${num((end - start) * item.moduleW)}" height="${num(height)}" fill="#000"/>`,
    );
  };
  for (let i = 0; i < item.modules.length; i += 1) {
    if (item.modules[i] === '1') {
      if (start < 0) start = i;
    } else {
      flush(i);
      start = -1;
    }
  }
  flush(item.modules.length);
  return rects.join('');
}

/** @param {{page: {widthMm: number, heightMm: number}, items: object[]}} label */
function renderSvg(label) {
  const { widthMm, heightMm } = label.page;
  const widthPt = (widthMm / 25.4) * 72;
  const heightPt = (heightMm / 25.4) * 72;
  const body = label.items
    .map((item) => {
      if (item.type === 'rect') return rect(item);
      if (item.type === 'barcode') return barcodeRects(item);
      return text(item);
    })
    .join('');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${widthMm}mm" height="${heightMm}mm" ` +
    `viewBox="0 0 ${num(widthPt)} ${num(heightPt)}">` +
    `<rect x="0" y="0" width="${num(widthPt)}" height="${num(heightPt)}" fill="#ffffff"/>` +
    `${body}</svg>`
  );
}

module.exports = { renderSvg };
