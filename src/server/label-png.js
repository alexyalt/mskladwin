'use strict';

/**
 * Штрихкод в виде PNG — чтобы полосы не «разъезжались» при печати через браузер.
 *
 * Зачем именно растр. Chromium раскладывает страницу в целых CSS-пикселях (сетка
 * 0.75 пт), и каждый прямоугольник полосы округляется отдельно: модуль 1.3 пт
 * превращается то в 0.75, то в 1.5 пт. Одиночная полоса худеет на 40%, и сканер
 * читает такое через раз. Картинка же масштабируется целиком: пропорции полос
 * сохраняются, а квантование остаётся только на растеризации принтера — ровно то
 * же, что происходит с любой векторной картинкой при выводе.
 *
 * PNG собирается вручную: нужен один-единственный формат — 8-битный серый без
 * прозрачности, а zlib уже есть в Node. Тянуть ради этого sharp или canvas в
 * portable-сборку незачем.
 */

const zlib = require('node:zlib');

/** CRC32 по таблице — обязателен для каждого блока PNG. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/**
 * @param {{width: number, height: number, pixels: Uint8Array}} image — 8-битный серый
 * @returns {Buffer}
 */
function encodePng(image) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header[8] = 8; // глубина цвета
  header[9] = 0; // тип цвета: серый
  header[10] = 0; // сжатие
  header[11] = 0; // фильтр
  header[12] = 0; // без чередования

  // Каждая строка предваряется байтом фильтра 0 (без фильтрации).
  const raw = Buffer.alloc((image.width + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) {
    raw[y * (image.width + 1)] = 0;
    Buffer.from(image.pixels.buffer, y * image.width, image.width).copy(raw, y * (image.width + 1) + 1);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Рисует полосы штрихкода в растр.
 *
 * Высота коротких и длинных полос задаётся в пикселях пропорционально так, чтобы
 * соотношение стражей и данных сохранилось.
 *
 * @param {{modules: string, guards: number[], guardHeight: number, dataHeight: number,
 *          modulePx?: number}} barcode
 * @returns {Buffer} PNG
 */
function barcodePng(barcode) {
  const modulePx = Math.max(2, Math.trunc(barcode.modulePx || 12));
  const width = barcode.modules.length * modulePx;
  const height = Math.round(barcode.guardHeight);
  const pixels = new Uint8Array(width * height).fill(255);

  const guards = new Set(barcode.guards);
  for (let i = 0; i < barcode.modules.length; i += 1) {
    if (barcode.modules[i] !== '1') continue;
    const barHeight = Math.round(guards.has(i) ? barcode.guardHeight : barcode.dataHeight);
    for (let y = 0; y < barHeight; y += 1) {
      pixels.fill(0, y * width + i * modulePx, y * width + (i + 1) * modulePx);
    }
  }

  return encodePng({ width, height, pixels });
}

module.exports = { barcodePng, encodePng };
