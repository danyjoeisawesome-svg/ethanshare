// `npm run dev`: PC UI with hot reload + mobile UI rebuilt on change + Electron.
import { spawn } from 'node:child_process';
import electronPath from 'electron';
import { build, createServer } from 'vite';

const configFile = new URL('../vite.config.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const pc = await createServer({ configFile, mode: 'pc' });
await pc.listen();
const url = pc.resolvedUrls.local[0];
console.log(`[dev] PC UI at ${url}`);

// Build the mobile app once, then keep rebuilding it in the background on change.
await build({ configFile, mode: 'mobile', logLevel: 'warn' });
const watcher = await build({ configFile, mode: 'mobile', logLevel: 'warn', build: { watch: {} } });
console.log('[dev] mobile UI built to dist/mobile (watching)');

const child = spawn(electronPath, ['.'], { stdio: 'inherit', env: { ...process.env, ES_DEV_URL: url } });
child.on('exit', async (code) => {
  await watcher.close?.();
  await pc.close();
  process.exit(code ?? 0);
});
