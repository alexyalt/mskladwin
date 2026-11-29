'use strict';

/**
 * Сверка с бухгалтерским учётом «по факту наличия».
 *
 * В отличие от `buh.js`, который считает количества, здесь важен только сам факт:
 * есть ли артикул товара в перечне кодов бухгалтерии. Файл учёта в этом режиме
 * не изменяется — приложение в него ничего не пишет.
 *
 * Три исхода (озвучиваются после кода и остатка):
 *
 *   БРАВО         — артикул товара из МойСклад найден в перечне БУ, коды совпали;
 *   СИГМА         — у карточки нет артикула БП: сверять нечего, товар «не размечен»;
 *   ОШИБКА БРАВО  — артикул БП у товара есть, но такого кода нет в перечне БУ.
 *
 * Сравнение идёт по нормализованному артикулу (`БП-0000 1235` → `БП-00001235`),
 * потому что в бухгалтерии код пишется слитно, а в карточке — с пробелом.
 *
 * Модуль намеренно чистый: ни файлов, ни сессии. Список кодов передаётся
 * функцией `exists`, поэтому логику можно покрыть тестами без CSV.
 */

const { normalizeCode } = require('./buh');

/** Маркеры. Строки озвучиваются как есть, поэтому они же — голосовые подсказки. */
const MARKS = Object.freeze({
  match: 'БРАВО',
  noArticle: 'СИГМА',
  orphan: 'ОШИБКА БРАВО',
});

/**
 * Код исхода сверки — без текста, чтобы интерфейс красил строку, не сравнивая
 * строки с настраиваемым текстом маркера.
 * @param {string} article
 * @param {(code: string) => boolean} exists
 * @returns {'match'|'noArticle'|'orphan'|''} '' — сверка недоступна
 */
function presenceKind(article, exists) {
  if (typeof exists !== 'function') return '';
  const code = normalizeCode(article);
  // Артикул пуст или состоит из одних пробелов — в карточке нет кода БП.
  if (!code) return 'noArticle';
  return exists(code) ? 'match' : 'orphan';
}

/**
 * Текст маркера по коду исхода: свой текст из настроек, иначе значение по умолчанию.
 * @param {string} kind
 * @param {object} [texts] {match, noArticle, orphan}
 * @returns {string}
 */
function markText(kind, texts) {
  if (!kind) return '';
  const custom = texts && typeof texts === 'object' ? String(texts[kind] == null ? '' : texts[kind]).trim() : '';
  return custom || MARKS[kind] || '';
}

/**
 * Маркер сверки для отсканированного товара.
 * @param {string} article артикул товара в МойСклад (`ms_art`), может быть пустым
 * @param {(code: string) => boolean} exists есть ли нормализованный код в перечне БУ
 * @param {object} [texts] свои тексты маркеров (иначе `MARKS`)
 * @returns {string} '' — сверка выключена или проверить нечего (нет артикула — СИГМА,
 *   поэтому '' возвращается только при отключённой сверке; см. `markFor`)
 */
function presenceMark(article, exists, texts) {
  return markText(presenceKind(article, exists), texts);
}

/**
 * Маркер для результата скана: null, если сверка недоступна (нет файла/книги).
 * @param {string} article
 * @param {{has: (code: string) => boolean}|null} book
 * @param {object} [texts] свои тексты маркеров из настроек
 * @returns {string}
 */
function markFor(article, book, texts) {
  if (!book || typeof book.has !== 'function') return '';
  try {
    return presenceMark(article, (code) => book.has(code), texts);
  } catch {
    // Битая таблица не должна мешать сканированию — просто молчим маркером.
    return '';
  }
}

module.exports = { MARKS, presenceKind, markText, presenceMark, markFor };
