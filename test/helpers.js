// Test helpers: a tiny HTTPS client that trusts the server's own self-signed certificate
// (so TLS is verified for real, not disabled), plus a cookie jar.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../server/core.js';

export const quietLog = { info() {}, warn() {}, error() {} };
export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export class CookieJar {
  constructor() {
    this.map = new Map();
  }
  store(setCookies = []) {
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(';');
      const idx = pair.indexOf('=');
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === '') this.map.delete(name);
      else this.map.set(name, value);
    }
  }
  header() {
    return [...this.map].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

export function request(core, method, urlPath, { body, headers = {}, jar, host } = {}) {
  return new Promise((resolve, reject) => {
    const isBuf = Buffer.isBuffer(body);
    const data = body === undefined ? null : isBuf ? body : Buffer.from(JSON.stringify(body));
    const h = { 'x-ethanshare': '1', ...headers };
    if (data && !isBuf) h['content-type'] = 'application/json';
    if (data && isBuf) h['content-type'] = h['content-type'] || 'application/octet-stream';
    if (data) h['content-length'] = data.length;
    if (jar && jar.map.size) h.cookie = jar.header();
    if (host) h.host = host;
    const opts = { host: '127.0.0.1', port: core.port, method, path: urlPath, headers: h, ca: core.tls.cert, agent: false };
    // A spoofed Host header would also be used for the certificate name check; the chain is
    // still verified against our CA, only the name check is skipped for that case.
    if (host) opts.checkServerIdentity = () => undefined;
    const req = https.request(
      opts,
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          jar?.store(res.headers['set-cookie']);
          let json = null;
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

export async function startCore(extra = {}) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ethanshare-test-'));
  const core = await createCore({
    dataDir: path.join(tmp, 'data'),
    defaultReceiveDir: path.join(tmp, 'received'),
    port: 0,
    host: '127.0.0.1', // tests talk to loopback; pass host: null to bind like the app does
    detectNetworkCategory: false,
    log: quietLog,
    overrides: { chunkSizeMB: 1 },
    ...extra,
  });
  await core.start();
  return {
    core,
    tmp,
    async cleanup() {
      await core.stop();
      await fsp.rm(tmp, { recursive: true, force: true });
    },
  };
}

/** Full QR + PIN pairing. Returns the phone's cookie jar. */
export async function pair(core, deviceName = 'Test Phone') {
  const jar = new CookieJar();
  const start = await request(core, 'POST', '/api/pair/start', { body: { token: core.pairing.token.value, deviceName }, jar });
  if (start.status !== 200) throw new Error(`pair/start failed: ${start.status} ${start.body}`);
  const pin = core.getState().pairing.pending.find((p) => p.id === start.json.pairingId).pin;
  const verify = await request(core, 'POST', '/api/pair/verify', { body: { pairingId: start.json.pairingId, pin }, jar });
  if (verify.status !== 200) throw new Error(`pair/verify failed: ${verify.status} ${verify.body}`);
  return jar;
}

/** Upload `buf` the way the mobile client does: per-chunk hashes, parallel chunks, manifest root. */
export async function upload(core, jar, buf, meta = {}, { onlyChunks } = {}) {
  const init = await request(core, 'POST', '/api/uploads', {
    jar,
    body: { name: 'file.bin', size: buf.length, lastModified: 1_700_000_000_000, ...meta },
  });
  if (init.status !== 201) throw new Error(`init failed: ${init.status} ${init.body}`);
  const { id, chunkSize, chunkCount, received } = init.json;
  const hashes = [];
  const tasks = [];
  for (let i = 0; i < chunkCount; i++) {
    const chunk = buf.subarray(i * chunkSize, Math.min(buf.length, (i + 1) * chunkSize));
    hashes.push(sha256(chunk));
    if (received[i] === hashes[i]) continue;
    if (onlyChunks && !onlyChunks.includes(i)) continue;
    tasks.push(
      request(core, 'PUT', `/api/uploads/${id}/chunks/${i}`, { jar, body: chunk, headers: { 'x-chunk-sha256': hashes[i] } }),
    );
  }
  const results = await Promise.all(tasks);
  const root = sha256(Buffer.concat(hashes.map((h) => Buffer.from(h, 'hex'))));
  return { id, init: init.json, results, root, hashes };
}

export async function waitFor(fn, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}
