'use strict';

/**
 * Печать этикетки через драйвер Windows — без сети и без внешних программ.
 *
 * Скрытое окно Chromium печатает HTML с размером страницы, заданным в микронах,
 * поэтому масштаб не «подгоняется» драйвером: 58×40 мм остаются 58×40 мм. Это
 * важнее, чем кажется: усадка на 4% ломает чтение штрихкода сканером, хотя
 * на глаз этикетка выглядит нормально.
 *
 * Модуль требует Electron в режиме main-процесса; чистые функции рендера живут
 * отдельно (label-spec/label-html/label-svg) и от Electron не зависят.
 */

const MM_TO_MICRON = 1000;

/** Electron отдаёт список принтеров только из main-процесса. */
async function listPrinters(webContents) {
  const printers = await webContents.getPrintersAsync();
  return printers.map((printer) => ({
    name: printer.name,
    displayName: printer.displayName || printer.name,
    isDefault: printer.isDefault === true,
  }));
}

/**
 * Готовит скрытое окно с отрисованной этикеткой.
 *
 * Ждём двух кадров после загрузки: первый — разметка, второй — шрифты. Без этого
 * первый печатный оттиск иногда уходит с подставленным шрифтом.
 */
async function withLabelWindow(BrowserWindow, html, size, run) {
  const window = new BrowserWindow({
    show: false,
    width: Math.max(1, Math.ceil(size.widthPx)),
    height: Math.max(1, Math.ceil(size.heightPx)),
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  try {
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    await window.webContents.executeJavaScript(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    );
    return await run(window);
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

/**
 * Печатает этикетку.
 *
 * @param {object} deps — `{BrowserWindow}` из electron.
 * @param {string} html — готовая страница (label-html).
 * @param {{widthMm: number, heightMm: number, deviceName?: string, copies?: number,
 *          pixelRatio?: number}} options
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function printLabel(deps, html, options) {
  const { BrowserWindow } = deps;
  const widthMm = options.widthMm || 58;
  const heightMm = options.heightMm || 40;
  const copies = Math.max(1, Math.trunc(options.copies || 1));
  const scale = 96 / 25.4; // CSS-пикселей на миллиметр
  const size = { widthPx: widthMm * scale, heightPx: heightMm * scale };

  return withLabelWindow(BrowserWindow, html, size, (window) => {
    return new Promise((resolve) => {
      const printOptions = {
        silent: true,
        printBackground: true,
        copies,
        margins: { marginType: 'none' },
        pageSize: {
          width: Math.round(widthMm * MM_TO_MICRON),
          height: Math.round(heightMm * MM_TO_MICRON),
        },
        scaleFactor: 100,
      };
      if (options.deviceName) printOptions.deviceName = options.deviceName;

      window.webContents.print(printOptions, (success, failureReason) => {
        resolve({ ok: success === true, reason: failureReason || '' });
      });
    });
  });
}

/**
 * Правит `/MediaBox` в готовом PDF на точный размер этикетки.
 *
 * Chromium задаёт страницу с точностью до доли процента (57.83 мм вместо 58),
 * потому что округляет размер до целых пикселей устройства. На глаз это ничто,
 * но в печатном файле страница должна быть ровно 58×40. Правка идёт по месту,
 * без пересборки: числа подменяются строками той же длины, поэтому смещения
 * в xref-таблице остаются верными и файл не портится.
 *
 * @param {Buffer} buffer
 * @param {{widthMm: number, heightMm: number}} size
 * @returns {Buffer}
 */
function exactPageBox(buffer, size) {
  const ptPerMm = 72 / 25.4;
  const target = { width: size.widthMm * ptPerMm, height: size.heightMm * ptPerMm };
  const text = buffer.toString('latin1');

  /** Число ровно той же длины, что исходное, — иначе поедут смещения объектов. */
  const sameLength = (value, length) => {
    for (let digits = 6; digits >= 0; digits -= 1) {
      const candidate = value.toFixed(digits);
      if (candidate.length === length) return candidate;
    }
    return null;
  };

  const patched = text.replace(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g, (match, width, height) => {
    const w = sameLength(target.width, width.length);
    const h = sameLength(target.height, height.length);
    if (!w || !h) return match; // не тот формат — оставляем как было, файл важнее
    return `/MediaBox [0 0 ${w} ${h}]`;
  });

  return Buffer.from(patched, 'latin1');
}

/** PDF ровно в размер этикетки — для проверки макета и ручной печати. */
async function renderPdf(deps, html, options) {
  const { BrowserWindow } = deps;
  const widthMm = options.widthMm || 58;
  const heightMm = options.heightMm || 40;
  const scale = 96 / 25.4;
  const size = { widthPx: widthMm * scale, heightPx: heightMm * scale };

  const pdf = await withLabelWindow(BrowserWindow, html, size, (window) =>
    window.webContents.printToPDF({
      printBackground: true,
      scale: 1,
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      // Размер страницы берём из CSS (@page), а не из pageSize: Chromium
      // округляет pageSize до целых пикселей устройства, из-за чего содержимое
      // уезжает на доли процента. Остаток правки — в exactPageBox.
      preferCSSPageSize: true,
    }),
  );
  return exactPageBox(pdf, { widthMm, heightMm });
}

/** PNG этикетки в заданном dpi — предпросмотр и сверка с бумагой. */
async function renderPng(deps, html, options) {
  const { BrowserWindow } = deps;
  const widthMm = options.widthMm || 58;
  const heightMm = options.heightMm || 40;
  const dpi = Math.max(72, Math.trunc(options.dpi || 300));
  const zoom = dpi / 96;
  const cssWidth = widthMm * (96 / 25.4);
  const cssHeight = heightMm * (96 / 25.4);
  const size = { widthPx: Math.ceil(cssWidth * zoom), heightPx: Math.ceil(cssHeight * zoom) };

  return withLabelWindow(BrowserWindow, html, { widthPx: cssWidth, heightPx: cssHeight }, async (window) => {
    window.webContents.setZoomFactor(zoom);
    await window.webContents.executeJavaScript(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    );
    const image = await window.webContents.capturePage({
      x: 0,
      y: 0,
      width: Math.round(cssWidth),
      height: Math.round(cssHeight),
    });
    return image.resize({ width: size.widthPx, height: size.heightPx }).toPNG();
  });
}

module.exports = { printLabel, renderPdf, renderPng, listPrinters, exactPageBox };
