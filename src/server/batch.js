'use strict';

/**
 * Пакетная выгрузка очереди — порт `BatchPlanner` из Android-версии сканера.
 *
 * Логика вынесена из сетевого слоя, чтобы её можно было проверить тестами без сети
 * и без МойСклада: ошибка в слиянии количеств — это испорченная накладная на реальном
 * складе, а не «неудобство интерфейса».
 *
 * Три правила, на которых держится выгрузка:
 *
 * 1. **Один товар — одна запись.** Десять сканов одного и того же товара дают одну
 *    позицию с суммарным количеством, а не десять запросов подряд. Раньше каждая
 *    строка очереди стоила отдельного `PUT`, и очередь из сотни позиций упиралась
 *    в лимит МойСклада «2 запроса в секунду».
 * 2. **Целевое количество считается от базы, а не приращением.** База — то, что уже
 *    лежит в документе на сервере. Повторная отправка того же товара даёт то же самое
 *    число: сеть и ретраи не могут удвоить количество.
 * 3. **Запись адресная.** Меняется ровно одна позиция товара; чужие правки, сделанные
 *    из веб-интерфейса или со второго терминала, остаются целыми.
 *
 * Всё здесь — чистые функции: принимают состояние, возвращают новое. Ни таймеров,
 * ни сети, ни файлов.
 */

const { LIMITS } = require('./model');

const EPS = LIMITS.EPSILON;

/**
 * Слияние строк очереди по товару.
 *
 * Порядок товаров — как в очереди: первая встреченная строка задаёт место группы,
 * поэтому выгрузка идёт в том порядке, в котором кладовщик сканировал.
 *
 * @param {Array<object>} lines строки очереди (`{type, productHref, quantity, ...}`)
 * @returns {Array<{productHref: string, quantity: number, lines: Array<object>}>}
 */
function aggregate(lines) {
  const groups = [];
  const index = new Map();
  for (const line of Array.isArray(lines) ? lines : []) {
    if (!line) continue;
    const href = typeof line.productHref === 'string' ? line.productHref : '';
    if (!href) continue;
    let group = index.get(href);
    if (!group) {
      group = { productHref: href, quantity: 0, openQuantity: 0, lines: [] };
      index.set(href, group);
      groups.push(group);
    }
    const quantity = Number(line.quantity) || 0;
    group.quantity += quantity;
    // Строка, у которой прошлая запись уже пыталась лечь в документ, несёт готовое
    // абсолютное значение (`absolute`): сколько товара должно оказаться в позиции.
    // Такую строку нельзя считать приращением — иначе остаток прибавится к тому,
    // что уже стоит в документе, и количество задвоится.
    const absolute = Number(line.absolute);
    if (Number.isFinite(absolute) && absolute >= 0 && line.absolute !== undefined) {
      group.absolute = group.absolute === undefined ? absolute : Math.max(group.absolute, absolute);
    } else {
      group.openQuantity = (group.openQuantity || 0) + quantity;
    }
    group.lines.push(line);
  }
  return groups;
}

/**
 * Строки позиций документа в том виде, в котором их понимает планировщик.
 *
 * `id` нужен для адресной записи (`PUT .../positions/{id}`), `quantity` — база,
 * от которой считается целевое количество.
 *
 * @param {Array<object>} rows позиции из ответа МойСклада
 */
function rowsOfPositions(rows) {
  const result = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const assortment = row.assortment && row.assortment.meta ? row.assortment.meta : null;
    const href = assortment && typeof assortment.href === 'string' ? assortment.href : '';
    result.push({
      id: row.id ? String(row.id) : '',
      href,
      quantity: typeof row.quantity === 'number' ? row.quantity : 0,
    });
  }
  return result;
}

/**
 * План записи: что именно уйдёт в МойСклад.
 *
 * Действия:
 * - `create` — товара в документе ещё нет (`POST .../positions`);
 * - `update` — позиция есть, количество меняется (`PUT .../positions/{id}`);
 * - `keep` — писать нечего: количество уже такое, каким должно быть (повтор после
 *   сбоя), строка просто подтверждается;
 * - `reject` — писать нельзя, нужен человек.
 *
 * @param {Array<{id: string, href: string, quantity: number}>} rows позиции документа
 * @param {Array<{productHref: string, quantity: number, lines: Array<object>}>} groups
 * @returns {{actions: Array<object>, rejects: Array<object>}}
 */
function plan(rows, groups) {
  const byProduct = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.href) continue;
    const list = byProduct.get(row.href);
    if (list) list.push(row);
    else byProduct.set(row.href, [row]);
  }

  const actions = [];
  const rejects = [];

  for (const group of Array.isArray(groups) ? groups : []) {
    const existing = byProduct.get(group.productHref) || [];
    const quantity = Number(group.quantity) || 0;

    // Нечего писать: строка обнулилась, пока лежала в очереди. Подтверждаем молча.
    if (quantity <= EPS) {
      actions.push({ kind: 'keep', group, quantity: 0, target: sumOf(existing) });
      continue;
    }

    // В документе уже несколько строк одного товара. Свести их сами мы не имеем права:
    // удаление чужой строки — это потерянная позиция, а сложение — двойной расход.
    if (existing.length > 1) {
      rejects.push({ group, reason: 'duplicates', positionCount: existing.length });
      continue;
    }

    const base = sumOf(existing);
    // Абсолютная строка задаёт итог позиции сама; новые (немаркированные) сканы того же
    // товара в той же пачке — это приращение к нему.
    const absolute = typeof group.absolute === 'number' ? group.absolute : null;
    const target =
      absolute === null ? base + quantity : absolute + (Number(group.openQuantity) || 0);

    if (existing.length === 0) {
      actions.push({ kind: 'create', group, quantity, target, positionId: '' });
      continue;
    }

    const position = existing[0];
    if (Math.abs(position.quantity - target) <= EPS) {
      actions.push({ kind: 'keep', group, quantity, target, positionId: position.id });
      continue;
    }

    actions.push({
      kind: 'update',
      group,
      quantity,
      target,
      positionId: position.id,
      before: position.quantity,
    });
  }

  return { actions, rejects };
}

function sumOf(rows) {
  let sum = 0;
  for (const row of rows) sum += Number(row.quantity) || 0;
  return sum;
}

/**
 * Пришло ли количество в ответе на запись до целевого.
 *
 * `true` — запись применилась, `false` — сервер ответил, но число другое,
 * `null` — в ответе нет количества, сверить нечем (считать доставку неизвестной).
 *
 * @param {object} response ответ МойСклада на запись позиции
 * @param {number} expected целевое количество
 */
function delivered(response, expected) {
  const position = positionOf(response);
  if (!position || typeof position.quantity !== 'number') return null;
  return Math.abs(position.quantity - expected) <= EPS;
}

/**
 * Позиция из ответа на запись в одном виде.
 *
 * МойСклад отвечает по-разному: `POST entity/{type}/{id}/positions` возвращает массив
 * с созданной позицией, `PUT entity/{type}/{id}/positions/{id}` — саму позицию. Без этой
 * нормализации создание новой позиции выглядело как «сервер не подтвердил количество»:
 * строка уходила в `unconfirmed`, а после `SYNC_STALL_LIMIT` подряд прогон вообще
 * останавливался, не выгрузив очередь. Проверено на живом аккаунте — до исправления
 * из 40 строк не подтвердилась ни одна, и выгрузка вставала на третьем товаре.
 *
 * @returns {object|null} позиция либо `null`, если в ответе её нет
 */
function positionOf(response) {
  if (Array.isArray(response)) return response.length > 0 ? positionOf(response[0]) : null;
  if (!response || typeof response !== 'object') return null;
  return response;
}

/** Сколько товара уже стоит в документе по этой позиции — для маркера доставки. */
function positionQuantity(rows, productHref) {
  let sum = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && row.href === productHref) sum += Number(row.quantity) || 0;
  }
  return sum;
}

module.exports = {
  EPS,
  aggregate,
  plan,
  rowsOfPositions,
  delivered,
  positionOf,
  positionQuantity,
};
