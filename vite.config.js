// One config, two apps:
//   vite build --mode pc      -> dist/pc      (Electron renderer, loaded from file://)
//   vite build --mode mobile  -> dist/mobile  (served to phones by the PC's HTTPS server)
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const PC_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// Dev server (HMR) needs inline scripts, so the CSP meta tag is only added to production builds.
const pcCsp = () => ({
  name: 'ethanshare-pc-csp',
  apply: 'build',
  transformIndexHtml: () => [
    { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: PC_CSP }, injectTo: 'head-prepend' },
  ],
});

export default defineConfig(({ mode }) => {
  const target = mode === 'mobile' ? 'mobile' : 'pc';
  const root = fileURLToPath(new URL(`./ui/${target}`, import.meta.url));
  return {
    root,
    base: target === 'pc' ? './' : '/',
    publicDir: fileURLToPath(new URL(`./ui/${target}/public`, import.meta.url)),
    plugins: [react(), target === 'pc' && pcCsp()].filter(Boolean),
    build: {
      outDir: fileURLToPath(new URL(`./dist/${target}`, import.meta.url)),
      emptyOutDir: true,
      target: 'es2020',
      sourcemap: false,
    },
    server: {
      port: 5173,
      fs: { allow: [fileURLToPath(new URL('./ui', import.meta.url)), fileURLToPath(new URL('./server/util', import.meta.url))] },
    },
  };
});
