// HTTP(S) surface used by the phone: pairing, session, events, shared files, uploads,
// and the static mobile web app. The PC UI never talks to this; it uses Electron IPC.
import net from 'node:net';
import express from 'express';
import { HttpError, RateLimiter, cleanLabel, httpError, parseCookies, randomId } from '../util/common.js';
import { mediaKind, previewKind } from '../util/mime.js';
import { sendSharedFile, sendZip } from './downloads.js';

const MOBILE_CSP = [
  "default-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');
const THUMB_CSP = "sandbox; default-src 'none'";
const MAX_INLINE_THUMB_BYTES = 15 * 1024 * 1024;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{22,64}$/;

export function createApp(core) {
  const app = express();
  const secure = !core.devHttp;
  // __Host- cookies: Secure, host-only, Path=/ — cannot be set or overwritten by other origins.
  const SID = secure ? '__Host-es_sid' : 'es_sid';
  const DID = secure ? '__Host-es_dev' : 'es_dev';
  const startLimiter = new RateLimiter(20, 60_000);
  const verifyLimiter = new RateLimiter(30, 60_000);

  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('trust proxy', false);

  // Only accept requests addressed to an IP literal or localhost (defeats DNS rebinding).
  app.use((req, res, next) => {
    const host = String(req.headers.host || '');
    const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
    if (!net.isIP(hostname) && hostname !== 'localhost') {
      res.status(421).type('text/plain').send('Misdirected request');
      return;
    }
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
    });
    next();
  });

  const cookie = (res, name, value, maxAgeSeconds) => {
    const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
    if (secure) parts.push('Secure');
    if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${maxAgeSeconds}`);
    res.append('Set-Cookie', parts.join('; '));
  };
  const sessionFrom = (req) => core.sessions.get(parseCookies(req.headers.cookie)[SID]);
  const ip = (req) => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');

  // Opt-in diagnostics (ES_DEBUG_HTTP=1): logs page loads, pairing and downloads. Never logs cookies or tokens.
  if (process.env.ES_DEBUG_HTTP) {
    app.use((req, res, next) => {
      if (/\/(download|archive)$/.test(req.path) || req.path === '/' || req.path.startsWith('/api/pair/')) {
        const started = Date.now();
        const path = req.path;
        console.log(`[http] -> ${req.method} ${path} session=${sessionFrom(req) ? 'yes' : 'no'} range=${req.headers.range || '-'} ua=${req.headers['user-agent']}`);
        res.on('close', () =>
          console.log(`[http] <- ${res.statusCode} ${path} finished=${res.writableFinished} length=${res.getHeader('content-length') || '?'} after ${Date.now() - started}ms`),
        );
      }
      next();
    });
  }

  const api = express.Router();
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // CSRF: state-changing calls must carry a custom header (forces a CORS preflight that we never
    // grant) and, where the browser reports it, must be same-origin.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.get('x-ethanshare') !== '1') return next(httpError(403, 'csrf', 'Missing X-EthanShare header.'));
      const site = req.get('sec-fetch-site');
      if (site && site !== 'same-origin') return next(httpError(403, 'csrf', 'Cross-site request blocked.'));
    }
    next();
  });
  api.use(express.json({ limit: '64kb' }));

  // ---------- public ----------
  api.get('/info', (req, res) => {
    const s = sessionFrom(req);
    res.json({
      app: 'EthanShare',
      version: core.version,
      debug: !!process.env.ES_DEBUG_HTTP,
      paired: !!s,
      ...(s ? { pcName: core.pcName, deviceName: s.deviceName, config: core.clientConfig() } : {}),
    });
  });

  api.post('/pair/start', (req, res) => {
    if (!startLimiter.take(ip(req))) throw httpError(429, 'rate_limited', 'Too many attempts. Wait a minute and try again.');
    const { token, deviceName } = req.body || {};
    let deviceId = parseCookies(req.headers.cookie)[DID];
    if (!DEVICE_ID_RE.test(deviceId || '')) deviceId = randomId(24);
    const p = core.pairing.start(token, { deviceName, deviceId, ip: ip(req), userAgent: req.get('user-agent') });
    cookie(res, DID, deviceId, 400 * 24 * 3600);
    res.json({ pairingId: p.id, expiresAt: p.expiresAt, pcName: core.pcName, maxAttempts: core.pairing.maxAttempts });
  });

  api.post('/pair/verify', (req, res) => {
    if (!verifyLimiter.take(ip(req))) throw httpError(429, 'rate_limited', 'Too many attempts. Wait a minute and try again.');
    const { pairingId, pin } = req.body || {};
    const deviceId = parseCookies(req.headers.cookie)[DID];
    const p = core.pairing.verify(String(pairingId || ''), String(pin ?? ''), deviceId);
    const session = core.sessions.create({ deviceId: p.deviceId, deviceName: p.deviceName, ip: p.ip, userAgent: p.userAgent });
    cookie(res, SID, session.id);
    res.json({ ok: true, ...core.sessionInfo(session) });
  });

  // Diagnostics mode only: the phone reports its own errors here so they show up in the PC's log.
  if (process.env.ES_DEBUG_HTTP) {
    const logLimiter = new RateLimiter(60, 60_000);
    api.post('/client-log', (req, res) => {
      if (logLimiter.take(ip(req))) {
        const { event, message } = req.body || {};
        console.log(`[phone] ${ip(req)} ${cleanLabel(event, 40, '?')}: ${cleanLabel(message, 400, '')}`);
      }
      res.status(204).end();
    });
  }

  // ---------- authenticated ----------
  api.use((req, res, next) => {
    const s = sessionFrom(req);
    if (!s) return next(httpError(401, 'not_paired', 'Not connected. Scan the QR code on your PC.'));
    req.esSession = s;
    if (req.path !== '/events') core.sessions.touch(s);
    next();
  });

  api.get('/session', (req, res) => res.json(core.sessionInfo(req.esSession)));

  api.post('/session/disconnect', (req, res) => {
    core.sessions.revoke(req.esSession.id, 'phone');
    cookie(res, SID, '', 0);
    res.json({ ok: true });
  });

  api.get('/events', (req, res) => {
    const s = req.esSession;
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    core.sessions.attachStream(s, res);
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('hello', core.sessionInfo(s));
    send('shared', { items: core.shared.publicList() });
    send('transfers', { items: core.transfersFor(s) });
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(ping);
      core.sessions.detachStream(s, res);
    });
  });

  api.get('/shared', (req, res) => res.json({ items: core.shared.publicList() }));

  const downloadCtx = (req, extra) => ({
    session: req.esSession,
    transfers: core.transfers,
    history: core.history,
    shared: core.shared,
    ...extra,
  });

  api.get('/shared/archive', async (req, res) => {
    const ids = String(req.query.ids || '').split(',').filter(Boolean);
    const items = ids.length ? ids.map((id) => core.shared.get(id)).filter(Boolean) : core.shared.all();
    if (!items.length) throw httpError(404, 'nothing_to_zip', 'There are no shared files.');
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}-${pad(now.getMinutes())}`; // local time
    const zipName = items.length === 1 ? `${items[0].name}.zip` : `EthanShare-${stamp}.zip`;
    await sendZip(req, res, downloadCtx(req, { items, zipName }));
  });

  api.get('/shared/:id/download', async (req, res) => {
    const item = core.shared.get(req.params.id);
    if (!item) throw httpError(404, 'not_shared', 'This file is no longer shared.');
    if (item.kind === 'folder') {
      await sendZip(req, res, downloadCtx(req, { items: [item], zipName: `${item.name}.zip` }));
    } else {
      await sendSharedFile(req, res, downloadCtx(req, { item, inline: req.query.inline === '1' }));
    }
  });

  api.get('/shared/:id/thumb', async (req, res) => {
    const item = core.shared.get(req.params.id);
    if (!item || item.kind !== 'file') throw httpError(404, 'not_shared', 'Not shared.');
    const kind = mediaKind(item.mime);
    if (core.thumbnailer && (kind === 'image' || kind === 'video')) {
      const jpeg = await core.getThumbnail(item);
      if (jpeg) {
        res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600', 'Content-Security-Policy': THUMB_CSP });
        res.end(jpeg);
        return;
      }
    }
    if (previewKind(item.mime) === 'image' && item.size <= MAX_INLINE_THUMB_BYTES) {
      await sendSharedFile(req, res, downloadCtx(req, { item, inline: true }));
      return;
    }
    throw httpError(404, 'no_thumbnail', 'No thumbnail available.');
  });

  api.post('/uploads', async (req, res) => {
    res.status(201).json(await core.uploads.init(req.esSession, req.body || {}));
  });

  api.get('/uploads/:id', (req, res) => res.json(core.uploads.status(req.esSession, req.params.id)));

  api.put('/uploads/:id/chunks/:index', async (req, res) => {
    const index = Number(req.params.index);
    res.json(await core.uploads.writeChunk(req.esSession, req.params.id, index, req.get('x-chunk-sha256'), req));
  });

  api.post('/uploads/:id/pause', (req, res) => {
    res.json(core.uploads.setPaused(req.esSession, req.params.id, req.body?.paused === true));
  });

  api.post('/uploads/:id/complete', async (req, res) => {
    res.json(await core.uploads.complete(req.esSession, req.params.id, String(req.body?.root || '')));
  });

  api.delete('/uploads/:id', async (req, res) => {
    await core.uploads.cancelOwned(req.esSession, req.params.id);
    res.json({ ok: true });
  });

  api.use((req, res, next) => next(httpError(404, 'not_found', 'Unknown API endpoint.')));

  app.use('/api', api);

  // ---------- mobile web app ----------
  app.use(
    express.static(core.mobileDir, {
      index: 'index.html',
      dotfiles: 'ignore',
      setHeaders(res, filePath) {
        res.set('Content-Security-Policy', MOBILE_CSP);
        res.set('Cache-Control', /[\\/]assets[\\/]/.test(filePath) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    }),
  );
  app.use((req, res) => {
    res
      .status(404)
      .type('text/plain')
      .send(req.path === '/' ? 'The mobile web app has not been built yet. Run "npm run build:ui" on the PC.' : 'Not found');
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const known = err instanceof HttpError;
    const status = known ? err.status : err.status || err.statusCode || 500;
    if (status >= 500) core.log.error?.('[http]', req.method, req.originalUrl, err);
    res.status(status).json({
      error: known ? err.code : err.type || 'server_error',
      message: known || status < 500 ? err.message : 'Internal error on the PC.',
      ...(known && err.extra ? err.extra : {}),
    });
  });

  return app;
}
