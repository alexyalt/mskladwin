'use strict';

/**
 * Консольный режим без Electron: `npm run server` (или `node src/server/standalone.js`).
 * Удобен для отладки и для запуска на машине, где Electron не нужен. Печатает адрес
 * со ключом доступа и, если не задан `--no-open`, открывает его в браузере по умолчанию.
 */

const { spawn } = require('node:child_process');
const { bootstrap } = require('./bootstrap');
const { version } = require('../../package.json');

function openBrowser(url) {
  const platform = process.platform;
  const command = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '""', url] : [url];
  try {
    spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (error) {
    console.error('[standalone] не удалось открыть браузер:', error.message);
  }
}

async function main() {
  const portArg = process.argv.find((a) => a.startsWith('--port='));
  const port = portArg ? Number(portArg.split('=')[1]) : Number(process.env.MSKLAD_PORT) || 17850;
  const { app } = bootstrap({ version, isPackaged: false });
  const { entry } = await app.listen(port);
  console.log(`[standalone] откройте ${entry}`);
  if (!process.argv.includes('--no-open')) openBrowser(entry);
  const stop = () => app.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
