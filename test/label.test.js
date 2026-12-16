'use strict';

const test = require('node:test');
const assert = require('node:assert');

const barcode = require('../src/server/label-barcode');
const { buildLabel, wrapText, formatDate } = require('../src/server/label-spec');
const { renderSvg } = require('../src/server/label-svg');
const { renderHtml } = require('../src/server/label-html');
const { findItems } = require('../src/server/label-data');
const { barcodePng } = require('../src/server/label-png');

// Таблицы для обратной расшифровки написаны здесь заново, а не взяты из модуля:
// иначе тест проверял бы кодировщик его же таблицами. Это независимая сверка.
const L = {
  0: '0001101', 1: '0011001', 2: '0010011', 3: '0111101', 4: '0100011',
  5: '0110001', 6: '0101111', 7: '0111011', 8: '0110111', 9: '0001011',
};
const R = Object.fromEntries(Object.entries(L).map(([d, bits]) => [d, bits.replace(/[01]/g, (b) => (b === '0' ? '1' : '0'))]));
const G = Object.fromEntries(Object.entries(R).map(([d, bits]) => [d, [...bits].reverse().join('')]));
const PARITY = {
  LLLLLL: '0', LLGLGG: '1', LLGGLG: '2', LLGGGL: '3', LGLLGG: '4',
  LGGLLG: '5', LGGGLL: '6', LGLGLG: '7', LGLGGL: '8', LGGLGL: '9',
};

/** Расшифровывает строку модулей обратно в 13 цифр. */
function decodeEan13(modules) {
  assert.strictEqual(modules.slice(0, 3), '101', 'стартовый страж');
  assert.strictEqual(modules.slice(45, 50), '01010', 'разделитель');
  assert.strictEqual(modules.slice(92), '101', 'стоповый страж');

  let parity = '';
  let digits = '';
  for (let i = 0; i < 6; i += 1) {
    const chunk = modules.slice(3 + i * 7, 10 + i * 7);
    const lMatch = Object.keys(L).find((d) => L[d] === chunk);
    const gMatch = Object.keys(G).find((d) => G[d] === chunk);
    assert.ok(lMatch || gMatch, `левая группа ${i}: полосы не по таблице`);
    parity += lMatch ? 'L' : 'G';
    digits += lMatch || gMatch;
  }
  let right = '';
  for (let i = 0; i < 6; i += 1) {
    const chunk = modules.slice(50 + i * 7, 57 + i * 7);
    const match = Object.keys(R).find((d) => R[d] === chunk);
    assert.ok(match, `правая группа ${i}: полосы не по таблице`);
    right += match;
  }
  const first = PARITY[parity];
  assert.ok(first, `неизвестная чётность ${parity}`);
  return first + digits + right;
}

test('EAN-13: контрольная цифра считается по весам 1 и 3', () => {
  assert.strictEqual(barcode.ean13CheckDigit('342590100303'), '0');
  assert.strictEqual(barcode.ean13CheckDigit('590123412345'), '7');
  assert.strictEqual(barcode.ean13CheckDigit('400638133393'), '1');
});

test('EAN-13: 95 модулей, стражи на местах, цифры читаются обратно', () => {
  for (const code of ['3425901003030', '5901234123457', '4006381333931', '2000000000001']) {
    const modules = barcode.ean13Modules(code);
    assert.strictEqual(modules.length, 95, `${code}: длина`);
    assert.strictEqual(decodeEan13(modules), code, `${code}: расшифровка`);
  }
});

test('EAN-8: 67 модулей и верная контрольная цифра', () => {
  assert.strictEqual(barcode.ean8CheckDigit('2000000'), String((10 - (2 * 3) % 10) % 10));
  const modules = barcode.ean8Modules('20000006');
  assert.strictEqual(modules.length, 67);
  assert.strictEqual(modules.slice(0, 3), '101');
  assert.strictEqual(modules.slice(31, 36), '01010');
  assert.strictEqual(modules.slice(64), '101');
});

test('resolve: 12 цифр дополняются контрольной, 13 с ошибкой исправляются', () => {
  const short = barcode.resolve('342590100303');
  assert.strictEqual(short.type, 'ean13');
  assert.strictEqual(short.value, '3425901003030');
  assert.strictEqual(short.fixed, false);

  const good = barcode.resolve('3425901003030');
  assert.strictEqual(good.fixed, false);

  const wrong = barcode.resolve('3425901003039');
  assert.strictEqual(wrong.fixed, true, 'неверная контрольная должна быть замечена');
  assert.strictEqual(wrong.value, '3425901003030');

  assert.strictEqual(barcode.resolve('АБВ-123'), null, 'буквенный код не печатается полосами');
  assert.strictEqual(barcode.resolve(''), null);
  assert.strictEqual(barcode.resolve('123456789012345'), null, '15 цифр — не EAN');
});

test('человекочитаемые цифры разложены как в EAN-13', () => {
  const resolved = barcode.resolve('3425901003030');
  const groups = resolved.groups.map((group) => group.text);
  assert.deepStrictEqual(groups, ['3', '425901', '003030']);
  assert.strictEqual(resolved.guards.length, 11);
});

/** Разбирает наш же PNG обратно в пиксели — проверка кодировщика без библиотек. */
function decodePng(buffer) {
  assert.deepStrictEqual([...buffer.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'сигнатура PNG');
  const zlib = require('node:zlib');
  let offset = 8;
  let width = 0;
  let height = 0;
  const parts = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const data = buffer.slice(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.strictEqual(data[8], 8, 'глубина 8 бит');
      assert.strictEqual(data[9], 0, 'тип цвета: серый');
    } else if (type === 'IDAT') {
      parts.push(data);
    }
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const pixel = (x, y) => raw[y * (width + 1) + 1 + x];
  return { width, height, pixel };
}

test('PNG штрихкода: полосы совпадают с модулями', () => {
  const resolved = barcode.resolve('3425901003030');
  const png = barcodePng({
    modules: resolved.modules,
    guards: resolved.guards,
    guardHeight: 141,
    dataHeight: 121,
  });
  const image = decodePng(png);
  assert.strictEqual(image.width, 95 * 12, '12 пикселей на модуль');
  assert.strictEqual(image.height, 141);

  // Каждая колонка модуля должна быть того же цвета, что и модуль.
  for (let module = 0; module < 95; module += 1) {
    const x = module * 12 + 6;
    const expected = resolved.modules[module] === '1' ? 0 : 255;
    assert.strictEqual(image.pixel(x, 10), expected, `модуль ${module}`);
  }
  // Стражи выше данных: на 130-й строке первая полоса ещё есть, а данные уже нет.
  assert.strictEqual(image.pixel(0, 130), 0, 'стражи во всю высоту');
  assert.strictEqual(image.pixel(4 * 12 + 6, 130), 255, 'данные короче стражей');
});

test('перенос наименования: не больше четырёх строк, длинное обрезается', () => {
  const lines = wrapText(
    '/// Смазка консистентная, 400 мл.Total multis EP2, для подъемника',
    127.6,
    11,
    4,
  );
  assert.ok(lines.length <= 4);
  assert.ok(lines.length > 1);
  for (const line of lines) assert.ok(!line.includes('\n'));

  const long = wrapText('а '.repeat(400), 127.6, 11, 4);
  assert.strictEqual(long.length, 4);
  assert.ok(long[3].length < 200, 'последняя строка обрезана');
});

test('дата печатается как ДД.ММ.ГГГГ', () => {
  assert.strictEqual(formatDate(new Date(2026, 11, 15)), '15.12.2026');
  assert.strictEqual(formatDate(new Date(2026, 0, 1)), '01.01.2026');
});

test('макет: поля на местах, плашка кода повёрнута', () => {
  const label = buildLabel(
    { name: 'Смазка', code: '00158', article: 'A1', barcode: '3425901003030' },
    { qty: 12, date: new Date(2026, 11, 15) },
  );
  assert.deepStrictEqual(label.page, { widthMm: 58, heightMm: 40 });

  const texts = label.items.filter((item) => item.type === 'text');
  const date = texts.find((item) => item.text === '15.12.2026');
  assert.ok(date, 'дата на этикетке');
  const qty = texts.find((item) => item.text === '12');
  assert.ok(qty && qty.align === 'center', 'количество по центру плашки');
  const article = texts.find((item) => item.text === 'A1');
  assert.ok(article && article.align === 'right', 'артикул прижат вправо');
  const code = texts.find((item) => item.text === '00158');
  assert.ok(code && code.rotate === -90, 'код повёрнут на -90°');
  assert.strictEqual(code.color, '#fff', 'код белым по чёрному');

  const strip = label.items.find((item) => item.type === 'barcode');
  assert.ok(strip, 'штрихкод на месте');
  assert.strictEqual(strip.x, 22.9, 'левый край полос');
  assert.strictEqual(strip.h, 15.3, 'высота длинных полос');
  assert.strictEqual(strip.w, 95 * 1.3, 'ширина: 95 модулей по 1.3 пт');
  assert.ok(strip.x + strip.w <= 147.4, 'полосы не вылезают из рамки');
  assert.strictEqual(strip.modules.length, 95);
  assert.deepStrictEqual(label.warnings, []);
});

test('макет: без штрихкода полос нет, но остальное печатается', () => {
  const label = buildLabel({ name: 'Товар', code: '7', barcode: '' }, { qty: 1 });
  assert.strictEqual(label.items.filter((item) => item.type === 'barcode').length, 0);
  assert.ok(label.warnings.some((warning) => warning.includes('нет штрихкода')));
  assert.strictEqual(label.items.filter((item) => item.type === 'text' && item.text === 'Товар').length, 1);
});

test('рендеры собираются и не теряют поля', () => {
  const label = buildLabel({ name: 'Смазка & фильтр', code: '00158', barcode: '3425901003030' }, { qty: 3 });
  const svg = renderSvg(label);
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('58mm') && svg.includes('40mm'));
  assert.ok(svg.includes('Смазка &amp; фильтр'), 'спецсимволы экранированы');
  assert.ok(!svg.includes('NaN'));

  const html = renderHtml(label);
  assert.ok(html.includes('@page'));
  assert.ok(html.includes('58mm 40mm'));
  assert.ok(html.includes('Смазка &amp; фильтр'));
  assert.ok(!html.includes('NaN'));
});

test('поиск товара: точное совпадение важнее части названия', () => {
  const items = [
    { code: '00158', name: 'Смазка' },
    { code: '2', name: 'Смазка консистентная 00158' },
    { code: '3', name: 'Фильтр' },
  ];
  assert.deepStrictEqual(findItems(items, '00158').map((item) => item.code), ['00158']);
  assert.deepStrictEqual(findItems(items, 'смазка').map((item) => item.code), ['00158', '2']);
  assert.strictEqual(findItems(items, 'нет такого').length, 0);
});
