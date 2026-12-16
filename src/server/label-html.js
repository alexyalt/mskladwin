'use strict';

/**
 * HTML-рендер этикетки — то, что уходит в печать через драйвер Windows.
 *
 * Причина, по которой печать идёт через HTML и драйвер, а не сырым ZPL: наименование
 * товара на этих этикетках русское, а встроенные шрифты дешёвых этикеточных
 * принтеров кириллицу не содержат — вместо текста получаются квадраты. Драйвер
 * рисует системными шрифтами, поэтому работает на любом принтере без загрузки
 * TTF в память устройства.
 *
 * Геометрия та же, что в SVG, — оба рендера берут один список примитивов.
 */

const { barcodePng } = require('./label-png');

const esc = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const num = (value) => Number(value.toFixed(2));

/**
 * Полосы в виде PNG-картинки.
 *
 * Если рисовать их отдельными div, Chromium округлит каждую полосу до целого
 * CSS-пикселя, и одиночный модуль 1.3 пт станет то 0.75, то 1.5 — сканер такое
 * читает через раз. Картинка масштабируется целиком, пропорции сохраняются.
 */
function barcodeImage(item) {
  const png = barcodePng({
    modules: item.modules,
    guards: item.guards,
    guardHeight: Math.round((item.guardHeight / item.moduleW) * 12),
    dataHeight: Math.round((item.dataHeight / item.moduleW) * 12),
  });
  const style = [
    'position:absolute',
    `left:${num(item.x)}pt`,
    `top:${num(item.y)}pt`,
    `width:${num(item.w)}pt`,
    `height:${num(item.h)}pt`,
    // Без пиксельного масштабирования края полос размываются в серое, и узкий
    // модуль теряет до точки с каждой стороны — сканер видит полосы уже, чем они есть.
    'image-rendering:pixelated',
    '-webkit-optimize-contrast',
  ].join(';');
  return `<img alt="" src="data:image/png;base64,${png.toString('base64')}" style="${style}">`;
}

function rectCss(item) {
  const parts = [
    'position:absolute',
    `left:${num(item.x)}pt`,
    `top:${num(item.y)}pt`,
    `width:${num(item.w)}pt`,
    `height:${num(item.h)}pt`,
  ];
  if (item.fill) parts.push(`background:${item.fill}`);
  if (item.stroke) parts.push(`border:${num(item.strokeWidth || 1)}pt solid ${item.stroke}`);
  if (item.radius) parts.push(`border-radius:${num(item.radius)}pt`);
  return parts.join(';');
}

function textCss(item) {
  // Трансформации собираются списком и склеиваются как отдельные функции:
  // «translateX(-50%) translateY(-50%)». Одной строкой через запятую они бы
  // не сработали вовсе, и центрирование молча терялось.
  const transforms = [];
  if (item.align === 'center') transforms.push('translateX(-50%)');
  else if (item.align === 'right') transforms.push('translateX(-100%)');
  if (item.vertical === 'middle') transforms.push('translateY(-50%)');
  if (item.rotate) transforms.push(`rotate(${num(item.rotate)}deg)`);

  const parts = [
    'position:absolute',
    `left:${num(item.x)}pt`,
    `top:${num(item.y)}pt`,
    `font-size:${num(item.size)}pt`,
    'line-height:1',
    'white-space:nowrap',
    `color:${item.color || '#000'}`,
  ];
  if (item.mono) parts.push('font-family:Helvetica,Arial,sans-serif');
  else parts.push("font-family:'PT Sans','Segoe UI',Arial,sans-serif");
  if (item.bold) parts.push('font-weight:700');
  parts.push(`text-align:${item.align || 'left'}`);
  if (transforms.length) parts.push(`transform:${transforms.join(' ')}`);
  return parts.join(';');
}

/** @param {{page: {widthMm: number, heightMm: number}, items: object[]}} label */
function renderBody(label) {
  return label.items
    .map((item) => {
      if (item.type === 'rect') return `<div style="${rectCss(item)}"></div>`;
      if (item.type === 'barcode') return barcodeImage(item);
      return `<div style="${textCss(item)}">${esc(item.text)}</div>`;
    })
    .join('');
}

/** Полная страница для печати и для окна предпросмотра. */
function renderHtml(label, options = {}) {
  const { widthMm, heightMm } = label.page;
  const title = esc(options.title || 'Этикетка');
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>${title}</title>
<style>
  @page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
  html, body { margin: 0; padding: 0; background: #fff; }
  body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .label { position: relative; width: ${widthMm}mm; height: ${heightMm}mm; overflow: hidden; background: #fff; }
  @media screen { body { background: #e9e9e9; padding: 24px; } .label { outline: 1px dashed #bbb; } }
</style></head>
<body><div class="label">${renderBody(label)}</div></body></html>`;
}

module.exports = { renderHtml, renderBody };
