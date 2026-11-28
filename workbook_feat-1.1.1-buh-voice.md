# workbook — feat/1.1.1-buh-voice

Ветка создана от `main` (ebf3720, v1.0.1). Ветка предыдущей итерации
`feat/1.0.0-windows-portable` полностью влита в `main` (0 коммитов впереди), поэтому
новая работа идёт поверх `main`.

## Цель итерации

Версия **1.1.1** (`msklad-1.1.1-portable.exe`).

1. **Сверка с бухгалтерским учётом по CSV** — переключатель в настройках, сверка по
   артикулу (без пробелов), вывод «БУХ {buh_left}» после строки результата, накопление
   `scan_qty` / `ms_stock` / `buh_left` обратно в CSV.
2. **Голосовые подсказки** — выпадающее меню с множественным выбором сценариев
   («Озвучка БУХ», «Озвучка остатка»), отдельный модуль, Silero TTS через python-воркер,
   который живёт в фоне и не глушится.

## План

- [ ] `src/server/buh.js` — парсинг/запись CSV, нормализация кода, `BuhBook`
- [ ] `src/server/voice.js` — модуль озвучки (спавн python-воркера, очередь текста)
- [ ] `src/tts/tts_worker.py` — воркер Silero TTS (stdin → озвучка), упаковка в EXE
- [ ] `settings.js` — новые поля (сверка, файл, сценарии озвучки, пути TTS)
- [ ] `offline.js` / `documents.js` — `buhCode` (артикул без пробелов) в офлайн-копии
- [ ] `session.js` — сверка при офлайн-скане, `buhLine`, текст для озвучки
- [ ] `app.js` (сервер) — `/api/speak`, `/api/buh/check`, поля настроек
- [ ] `bootstrap.js`, `main.js`, `standalone.js` — проброс путей, остановка воркера
- [ ] Веб-интерфейс — переключатель сверки, поле файла, меню озвучки, зона «БУХ»
- [ ] `electron-builder.yml` — `asarUnpack` для python-скрипта
- [ ] Тесты — `buh.test.js`, `voice.test.js`
- [ ] Документация — ARCHITECTURE.md, README.md
- [ ] Сборка на GitHub Actions, merge в main, релиз v1.1.1

## Журнал

- Ветки проверены: `origin/main` (ebf3720) впереди `origin/feat/1.0.0-windows-portable`
  на 2 коммита, вливание завершено. Работа — в новой ветке от `main`.
- Электрон-приложение: сервер `src/server/*`, интерфейс `src/web/*`, Electron-обёртка
  `src/main/main.js`. Сборка portable EXE уже настроена в `.github/workflows/build.yml`
  (тег `v*` → Release через `secrets.GITHUB_TOKEN`), менять workflow не требуется.
