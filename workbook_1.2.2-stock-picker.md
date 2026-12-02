# Workbook: feat/1.2.2-stock-picker

## Задача
В офлайн-режиме нажатие на название исходного или целевого склада в шапке открывает
окно остатков склада из локальной копии: `код — наименование — остаток с учётом очереди — ед. изм.`
Вверху поле поиска по любой части наименования (фильтр по мере ввода), клик по позиции
подставляет код в поле ввода, закрытие — крестик справа вверху, ширина окна на всё окно.

## Сделано
- `src/server/offline.js` — `stockRows(snapshot, side)`: живые остатки, без нулей, сортировка по наименованию.
- `src/server/session.js` — `offlineStock(side)`: проверка офлайн-режима и наличия снимка.
- `src/server/app.js` — маршрут `POST /api/offline/stock`.
- `src/server/model.js` — текст `offlineStockOnlyOffline`.
- `src/web/index.html`, `app.js`, `app.css` — кнопки складов в офлайне, диалог `stock-dialog`.
- `test/offline-stock.test.js` — 6 тестов (очередь, перемещение, сортировка, пустые позиции).
- Версия 1.2.2 (`package.json`, `package-lock.json`), README, ARCHITECTURE.md.

## Проверки
- `node --test test/` — 110/110.
- `node scripts/check-syntax.js` — 39 файлов.

## Перенос на следующую итерацию
- Нет.
