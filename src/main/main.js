'use strict';

/**
 * Electron-оболочка portable-версии.
 *
 * 1. Каталог данных: `<PORTABLE_EXECUTABLE_DIR>/data/` (см. src/server/paths.js). Туда же
 *    перенаправляется профиль Chromium (`userData`, `sessionData`, `logs`, `crashDumps`) —
 *    иначе Electron сам создал бы `%APPDATA%\Msklad Scanner`. Делается ДО `ready`.
 * 2. Встроенный HTTP-сервер на 127.0.0.1 (порт 17850, при занятости — любой свободный).
 * 3. Окно приложения открывает `http://127.0.0.1:<порт>/?key=<ключ>`. По флагу `--browser`
 *    (или из меню) тот же адрес открывается в системном браузере.
 *
 * Ничего не пишется в реестр: не вызываются setAsDefaultProtocolClient, setLoginItemSettings,
 * ассоциации файлов и ярлыки не создаются. Права администратора не нужны.
 */

const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, Menu, shell, dialog, safeStorage, clipboard } = require('electron');

const { resolveDataDir, dataFiles } = require('../server/paths');
const { bootstrap } = require('../server/bootstrap');

const PREFERRED_PORT = Number(process.env.MSKLAD_PORT) || 17850;
const useSystemBrowser = process.argv.includes('--browser');

// ---------------------------------------------------------------- portable-пути (до ready)

const resolved = resolveDataDir({ isPackaged: app.isPackaged });
const files = dataFiles(resolved.dataDir);
fs.mkdirSync(files.electron, { recursive: true });
app.setPath('userData', files.electron);
app.setPath('sessionData', files.electron);
app.setPath('logs', path.join(files.logs, 'electron'));
app.setPath('crashDumps', path.join(files.electron, 'crashes'));
// Без телеметрии и фоновых сетевых запросов Chromium.
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('no-pings');

// ---------------------------------------------------------------- один экземпляр

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let mainWindow = null;
  let server = null;
  let entryUrl = '';

  app.on('second-instance', () => {
    if (useSystemBrowser && entryUrl) {
      shell.openExternal(entryUrl);
      return;
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  /** Шифрование пароля через DPAPI (safeStorage). Ключ лежит в data/electron/Local State. */
  function cipher() {
    try {
      if (!safeStorage.isEncryptionAvailable()) return null;
    } catch {
      return null;
    }
    return {
      encrypt: (text) => safeStorage.encryptString(text).toString('base64'),
      decrypt: (text) => safeStorage.decryptString(Buffer.from(text, 'base64')),
    };
  }

  function buildMenu() {
    const template = [
      {
        label: 'Файл',
        submenu: [
          { label: 'Открыть в браузере', click: () => shell.openExternal(entryUrl) },
          {
            label: 'Скопировать адрес для браузера',
            click: () => clipboard.writeText(entryUrl),
          },
          { label: 'Открыть папку данных', click: () => shell.openPath(resolved.dataDir) },
          { type: 'separator' },
          { label: 'Выход', role: 'quit' },
        ],
      },
      {
        label: 'Вид',
        submenu: [
          { label: 'Обновить', role: 'reload' },
          { label: 'Крупнее', role: 'zoomIn' },
          { label: 'Мельче', role: 'zoomOut' },
          { label: 'Обычный размер', role: 'resetZoom' },
          { type: 'separator' },
          { label: 'Во весь экран', role: 'togglefullscreen' },
          { label: 'Инструменты разработчика', role: 'toggleDevTools' },
        ],
      },
      {
        label: 'Справка',
        submenu: [
          {
            label: 'О программе',
            click: () =>
              dialog.showMessageBox(mainWindow, {
                type: 'info',
                title: 'Msklad Scanner',
                message: `Msklad Scanner ${app.getVersion()} (portable)`,
                detail: `Данные: ${resolved.dataDir}\nСервер: ${entryUrl.split('?')[0]}`,
              }),
          },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  function createWindow(url) {
    const origin = new URL(url).origin;
    mainWindow = new BrowserWindow({
      width: 1180,
      height: 860,
      minWidth: 720,
      minHeight: 560,
      title: 'Msklad Scanner',
      show: false,
      autoHideMenuBar: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    // Только свой сервер: внешние ссылки — в системный браузер, остальное блокируется.
    mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
      if (/^https?:\/\//.test(target) && !target.startsWith(origin)) shell.openExternal(target);
      return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, target) => {
      if (!target.startsWith(origin)) event.preventDefault();
    });
    mainWindow.once('ready-to-show', () => mainWindow.show());
    mainWindow.on('closed', () => {
      mainWindow = null;
    });
    mainWindow.loadURL(url);
  }

  app.whenReady().then(async () => {
    try {
      const boot = bootstrap({
        version: app.getVersion(),
        isPackaged: app.isPackaged,
        cipher: cipher(),
        dataDir: resolved.dataDir,
        // папка EXE: там ищутся CSV сверки и sileroTTS (python, модель)
        baseDir: resolved.base,
      });
      server = boot.app;
      const { entry } = await server.listen(PREFERRED_PORT);
      entryUrl = entry;
      buildMenu();
      if (useSystemBrowser) shell.openExternal(entry);
      else createWindow(entry);
    } catch (error) {
      dialog.showErrorBox('Msklad Scanner', `Не удалось запустить встроенный сервер:\n${error.stack || error}`);
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    // В режиме --browser окна нет, приложение живёт до явного выхода.
    if (!useSystemBrowser) app.quit();
  });

  app.on('before-quit', () => {
    if (server) server.close();
  });
}
