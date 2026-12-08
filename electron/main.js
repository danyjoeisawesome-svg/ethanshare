// Electron main process: hosts the EthanShareCore server in-process and bridges it to the
// PC UI over IPC. The renderer is sandboxed and only sees the narrow API in preload.cjs.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, Menu, Notification, app, clipboard, dialog, ipcMain, nativeImage, nativeTheme, shell } from 'electron';
import { createCore } from '../server/core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DEV_URL = process.env.ES_DEV_URL || null; // set by scripts/dev.js for hot reload

let win = null;
let core = null;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(boot).catch((err) => {
    dialog.showErrorBox('EthanShare could not start', String(err?.stack || err));
    app.exit(1);
  });
}

/** Thumbnails for the phone's "From PC" list. Uses the OS thumbnail cache where available. */
async function thumbnailer(filePath, size) {
  let img = null;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      img = await nativeImage.createThumbnailFromPath(filePath, { width: size, height: size });
    } catch {
      img = null;
    }
  }
  if (!img || img.isEmpty()) {
    // Linux fallback: decode common image formats directly (sync, so keep it to sane sizes).
    const { size: bytes } = await fsp.stat(filePath);
    if (bytes > 25 * 1024 * 1024) return null;
    const full = nativeImage.createFromPath(filePath);
    if (full.isEmpty()) return null;
    const { width, height } = full.getSize();
    const scale = Math.min(1, size / Math.max(width, height));
    img = full.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' });
  }
  return img.toJPEG(80);
}

async function boot() {
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  core = await createCore({
    dataDir: app.getPath('userData'),
    defaultReceiveDir: path.join(app.getPath('downloads'), 'EthanShare'),
    thumbnailer,
    version: app.getVersion(),
  });
  await core.start();

  core.on('state', (state) => send('es:state', state));
  core.on('history', (history) => send('es:history', history));
  core.uploads.on('completed', (u) => {
    if (win?.isFocused() || !Notification.isSupported()) return;
    const n = new Notification({ title: `Received from ${u.deviceName}`, body: u.savedRel, silent: true });
    n.on('click', () => shell.showItemInFolder(u.savedPath));
    n.show();
  });

  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (!win) createWindow();
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1000,
    minHeight: 660,
    title: 'EthanShare',
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0c0e14' : '#f4f5f9',
    icon: path.join(ROOT, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    win = null;
  });
  // New phones can pair only while this window (with its QR code and PIN) is on screen.
  win.on('minimize', () => core.setPairingOpen(false));
  win.on('hide', () => core.setPairingOpen(false));
  win.on('restore', () => core.setPairingOpen(true));
  win.on('show', () => core.setPairingOpen(true));
  // Never navigate away from the app or open new windows (dropped files, links, etc.).
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  if (DEV_URL) win.loadURL(DEV_URL);
  else win.loadFile(path.join(ROOT, 'dist', 'pc', 'index.html'));
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function isTrustedSender(event) {
  const url = event.senderFrame?.url || '';
  return DEV_URL ? url.startsWith(DEV_URL) : url.startsWith('file://');
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted IPC sender');
    return fn(...args);
  });
}

const isId = (v) => typeof v === 'string' && v.length > 0 && v.length < 200;

function registerIpc() {
  handle('es:getState', () => core.getState());
  handle('es:getHistory', () => core.getHistory());

  handle('es:addPaths', async (paths) => {
    if (!Array.isArray(paths)) return 0;
    const clean = paths.filter((p) => typeof p === 'string' && path.isAbsolute(p)).slice(0, 10_000);
    return (await core.addShared(clean)).length;
  });
  handle('es:pickFiles', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Share files with your phone', properties: ['openFile', 'multiSelections'] });
    return r.canceled ? 0 : (await core.addShared(r.filePaths)).length;
  });
  handle('es:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Share a folder with your phone', properties: ['openDirectory', 'multiSelections'] });
    return r.canceled ? 0 : (await core.addShared(r.filePaths)).length;
  });
  handle('es:removeShared', (id) => isId(id) && core.removeShared(id));
  handle('es:clearShared', () => core.clearShared());

  handle('es:disconnect', (handleId) => isId(handleId) && core.disconnectSession(handleId));
  handle('es:rejectPairing', (id) => isId(id) && core.rejectPairing(id));
  handle('es:regenerateQr', () => core.regenerateQr());
  handle('es:setSharing', (on) => core.setSharing(on === true));
  handle('es:cancelTransfer', (id) => isId(id) && core.cancelTransfer(id));

  handle('es:updateSettings', (patch) => {
    if (!patch || typeof patch !== 'object') throw new Error('Invalid settings');
    const { receiveDir, ...rest } = patch; // the folder can only be changed through the native picker
    return core.updateSettings(rest);
  });
  handle('es:chooseReceiveDir', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Save received files to…',
      defaultPath: core.receiveDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return core.getState().settings;
    return core.updateSettings({ receiveDir: r.filePaths[0] });
  });
  handle('es:openReceiveDir', () => shell.openPath(core.receiveDir));
  handle('es:showHistoryItem', (id) => {
    const entry = isId(id) ? core.historyEntry(id) : null;
    if (entry?.path) shell.showItemInFolder(entry.path);
  });
  handle('es:clearHistory', () => core.clearHistory());
  handle('es:copyText', (text) => {
    if (typeof text === 'string' && text.length < 10_000) clipboard.writeText(text);
  });
  handle('es:openHotspotSettings', () => {
    if (process.platform === 'win32') return shell.openExternal('ms-settings:network-mobilehotspot');
    if (process.platform === 'darwin') return shell.openExternal('x-apple.systempreferences:com.apple.preference.sharing');
    return false;
  });
}

app.on('window-all-closed', () => app.quit());

app.on('before-quit', (event) => {
  if (quitting || !core) return;
  event.preventDefault();
  quitting = true;
  core
    .stop()
    .catch(() => {})
    .finally(() => app.quit());
});
