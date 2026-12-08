// Renders ui/mobile/public/icon.svg to the PNG sizes the app needs.
// Run with:  npx electron scripts/make-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, app } from 'electron';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const svg = fs.readFileSync(path.join(root, 'ui/mobile/public/icon.svg'));
const targets = [
  [512, 'build/icon.png'],
  [512, 'ui/mobile/public/icon-512.png'],
  [192, 'ui/mobile/public/icon-192.png'],
];

app.on('window-all-closed', () => {}); // keep running between renders

app.whenReady().then(async () => {
  for (const [size, out] of targets) {
    const win = new BrowserWindow({ width: size, height: size, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } });
    const html = `<html><body style="margin:0;background:transparent;overflow:hidden"><img src="data:image/svg+xml;base64,${svg.toString('base64')}" width="${size}" height="${size}"></body></html>`;
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    await new Promise((r) => setTimeout(r, 400));
    const shot = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
    const png = shot.resize({ width: size, height: size, quality: 'best' }).toPNG();
    fs.mkdirSync(path.dirname(path.join(root, out)), { recursive: true });
    fs.writeFileSync(path.join(root, out), png);
    console.log(`wrote ${out} (${size}x${size})`);
    win.destroy();
  }
  app.quit();
});
