# workbook — feat/1.0.0-windows-portable

Рабочая ветка первой версии portable Windows-клиента (порт Android-приложения
[alexyalt/msklad](https://github.com/alexyalt/msklad) v1.7.0).

## Цель итерации

Portable EXE `msklad-<версия>-portable.exe`: Electron + встроенный HTTP-сервер на `127.0.0.1`,
данные в `<PORTABLE_EXECUTABLE_DIR>/data/`. Функциональность Android-версии, кроме режимов
«сканирование» и «комбинированный» (камеры нет). Ввод — вручную или сканером-клавиатурой.

## План

- [x] Каркас: package.json, electron-builder.yml (target portable), model/format/offline + тесты
- [x] Серверные модули: moysklad.js, documents.js, settings.js, journal.js, store.js
- [ ] paths.js — каталог данных (PORTABLE_EXECUTABLE_DIR → data/)
- [ ] session.js — порт MainViewModel (онлайн/офлайн, синхронизация, журнал, удаление, экспорт)
- [ ] labels.js — клиент сервера печати этикеток
- [ ] app.js — HTTP-сервер (только 127.0.0.1, защита Host/Origin), REST API + статика
- [ ] Веб-интерфейс: настройки, рабочий экран, печать этикеток; логика сканера (Enter / Tab)
- [ ] Electron main.js: portable-пути, окно, single instance
- [ ] Тесты: сканер, сессия (на фейковом API), HTTP-сервер
- [ ] Отладка на тестовом аккаунте МойСклад
- [ ] GitHub Actions: windows-latest, electron-builder --win portable, artifact + Release
- [ ] ARCHITECTURE.md, README.md, WORKBOOK.md
- [ ] Merge в main, релиз v1.0.0

## Журнал

- Ветка найдена существующей (последний коммит f2d1f16 — каркас). В рабочей копии были
  незакоммиченные серверные модули — проверены `node --check`, закоммичены (44fa48a).

## Перенос на следующую итерацию

(заполняется по ходу)
