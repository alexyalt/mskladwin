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
- [x] paths.js — каталог данных (PORTABLE_EXECUTABLE_DIR → data/)
- [x] session.js — порт MainViewModel (онлайн/офлайн, синхронизация, журнал, удаление, экспорт)
- [x] labels.js — клиент сервера печати этикеток
- [x] app.js — HTTP-сервер (только 127.0.0.1, защита Host/Origin), REST API + статика
- [x] Веб-интерфейс: настройки, рабочий экран, печать этикеток; логика сканера (Enter / Tab)
- [x] Electron main.js: portable-пути, окно, single instance
- [x] Тесты: сканер, форматирование количеств, офлайн-очередь (`node --test`, 36 проверок)
- [ ] Тесты: сессия на фейковом API, HTTP-сервер (код доступа, Host, CSP)
- [ ] Отладка на тестовом аккаунте МойСклад
- [x] GitHub Actions: windows-latest, electron-builder --win portable, artifact + Release
- [x] ARCHITECTURE.md, README.md, WORKBOOK.md (этот файл), package-lock.json
- [x] Merge в main, релиз v1.0.0

## Журнал

- Ветка найдена существующей (последний коммит f2d1f16 — каркас). В рабочей копии были
  незакоммиченные серверные модули — проверены `node --check`, закоммичены (44fa48a).
- paths.js — 85 строк с проверкой записи пробным файлом, а не по флагам ОС: EXE может
  лежать на read-only носителе, и это выясняется только попыткой записи (b7f94af).
- session.js (721 строка) — перенос MainViewModel: состояние экрана одним JSON, операция
  возвращает всё состояние целиком, чтобы экран не расходился с сервером при ошибке (03306df).
- app.js — сервер только на 127.0.0.1, но этого мало: к порту может обратиться любая
  страница в браузере. Поэтому случайный ключ на запуск + HttpOnly-cookie, проверка Host
  (DNS rebinding), требование JSON и своего Origin на изменяющие запросы, CSP (adecc23).
- web — три экрана, `scanner.js` без DOM (потому и покрыт тестами). main.js — перенос
  профиля Chromium в data/electron, иначе Chromium создаёт свой каталог в %APPDATA%
  при первом запуске (0f6f4a2, c9f31f6, c5d94d3).
- `.github/workflows/build.yml` — проверка и тесты на ubuntu (дешевле), сборка EXE на
  windows-latest, артефакт на каждый пуш, Release на тег `v*` с SHA256SUMS.txt и сверкой
  версии тега с package.json. Для `npm ci` добавлен package-lock.json (`npm install
  --package-lock-only`, без скачивания бинарников Electron).
- Документация: ARCHITECTURE.md (слои, модули, поток скана, офлайн, модель угроз,
  раскладка data/, сборка, ограничения), README.md (установка, настройки, работа со
  сканером, офлайн, команды).
- Ограничение окружения: portable-таргет собирается только на Windows или под Wine —
  локально на Linux проверены лишь `npm run lint` и `npm test` (36/36), сам EXE
  проверяется первой сборкой в Actions.

## Итог итерации

- Ветка влита в `main` (fast-forward, 2340cf4), тег `v1.0.0`, релиз
  https://github.com/alexyalt/mskladwin/releases/tag/v1.0.0 с
  `msklad-1.0.0-portable.exe` (67,98 МиБ) и `SHA256SUMS.txt`.
- Сборка в Actions проверена не только по статусу джобы: EXE распакован (NSIS → `app-64.7z`
  → `app.asar`), внутри ровно `src/**` и `package.json`, манифест `Msklad Scanner.exe` —
  `requestedExecutionLevel level="asInvoker"`, то есть без UAC. Скачанный из релиза файл
  сверен с приложенными контрольными суммами.
- Первая сборка на `windows-latest` заняла ~7 минут; отчёт о шагах — в Actions.

## Перенос на следующую итерацию

- Тест сессии на фейковом клиенте МойСклад и тест HTTP-сервера (401 без ключа, 421 на
  чужой Host, 415 без JSON).
- Отладка на тестовом аккаунте: сверка полей, которые API отдаёт не так, как ожидается
  (уже зафиксировано в комментарии documents.js).
- Подпись EXE сертификатом — сейчас SmartScreen будет предупреждать при первом запуске.
