// End-to-end tests of the phone-facing HTTPS API: pairing, auth, uploads (parallel,
// resumable, integrity-checked), downloads (Range + ZIP), sessions and hardening.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { parseRange } from '../server/http/downloads.js';
import { sanitizeRelativePath } from '../server/util/sanitize.js';
import { CookieJar, pair, request, sha256, startCore, upload, waitFor } from './helpers.js';

let env;
let core;
before(async () => {
  env = await startCore();
  core = env.core;
});
after(() => env.cleanup());

describe('pairing', () => {
  test('info is public but reveals nothing before pairing', async () => {
    const r = await request(core, 'GET', '/api/info');
    assert.equal(r.status, 200);
    assert.equal(r.json.paired, false);
    assert.equal(r.json.pcName, undefined);
  });

  test('protected endpoints require a session', async () => {
    const r = await request(core, 'GET', '/api/shared');
    assert.equal(r.status, 401);
    assert.equal(r.json.error, 'not_paired');
  });

  test('a bad QR token is refused', async () => {
    const r = await request(core, 'POST', '/api/pair/start', { body: { token: 'nope', deviceName: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'invalid_token');
  });

  test('QR token is single-use, PIN is required, wrong PINs are counted', async () => {
    const jar = new CookieJar();
    const token = core.pairing.token.value;
    const start = await request(core, 'POST', '/api/pair/start', { body: { token, deviceName: 'Pixel' }, jar });
    assert.equal(start.status, 200);
    assert.ok(start.json.pairingId);

    const reuse = await request(core, 'POST', '/api/pair/start', { body: { token, deviceName: 'Thief' } });
    assert.equal(reuse.status, 403, 'token must not be reusable');

    const pending = core.getState().pairing.pending.find((p) => p.id === start.json.pairingId);
    assert.match(pending.pin, /^\d{6}$/);
    const wrong = pending.pin === '000000' ? '111111' : '000000';
    const bad = await request(core, 'POST', '/api/pair/verify', { body: { pairingId: start.json.pairingId, pin: wrong }, jar });
    assert.equal(bad.status, 401);
    assert.equal(bad.json.attemptsLeft, 4);

    // Same pairing id + correct PIN from a *different* browser (no device cookie) must fail.
    const stranger = await request(core, 'POST', '/api/pair/verify', { body: { pairingId: start.json.pairingId, pin: pending.pin } });
    assert.equal(stranger.status, 401);

    const ok = await request(core, 'POST', '/api/pair/verify', { body: { pairingId: start.json.pairingId, pin: pending.pin }, jar });
    assert.equal(ok.status, 200);
    assert.ok([...jar.map.keys()].includes('__Host-es_sid'));
    const setCookie = ok.headers['set-cookie'].join('\n');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Strict/);

    const info = await request(core, 'GET', '/api/info', { jar });
    assert.equal(info.json.paired, true);
    assert.equal(info.json.deviceName, 'Pixel');
  });

  test('five wrong PINs lock the pairing', async () => {
    const jar = new CookieJar();
    const start = await request(core, 'POST', '/api/pair/start', { body: { token: core.pairing.token.value, deviceName: 'X' }, jar });
    const real = core.getState().pairing.pending.find((p) => p.id === start.json.pairingId).pin;
    const wrong = real === '123456' ? '654321' : '123456';
    let last;
    for (let i = 0; i < 5; i++) {
      last = await request(core, 'POST', '/api/pair/verify', { body: { pairingId: start.json.pairingId, pin: wrong }, jar });
    }
    assert.equal(last.status, 429);
    const after = await request(core, 'POST', '/api/pair/verify', { body: { pairingId: start.json.pairingId, pin: real }, jar });
    assert.equal(after.status, 429, 'correct PIN after lockout must still fail');
  });

  test('PC can reject a pending pairing', async () => {
    const jar = new CookieJar();
    const start = await request(core, 'POST', '/api/pair/start', { body: { token: core.pairing.token.value, deviceName: 'Y' }, jar });
    const pin = core.getState().pairing.pending.find((p) => p.id === start.json.pairingId).pin;
    core.rejectPairing(start.json.pairingId);
    const r = await request(core, 'POST', '/api/pair/verify', { body: { pairingId: start.json.pairingId, pin }, jar });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'pairing_rejected');
  });
});

describe('hardening', () => {
  test('state-changing requests need the CSRF header', async () => {
    const r = await request(core, 'POST', '/api/pair/start', {
      body: { token: core.pairing.token.value },
      headers: { 'x-ethanshare': '' },
    });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'csrf');
  });

  test('cross-site requests are blocked', async () => {
    const r = await request(core, 'POST', '/api/pair/start', {
      body: { token: core.pairing.token.value },
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(r.status, 403);
  });

  test('non-IP Host headers are refused (DNS rebinding)', async () => {
    const r = await request(core, 'GET', '/api/info', { host: 'evil.example.com' });
    assert.equal(r.status, 421);
  });

  test('security headers are present', async () => {
    const r = await request(core, 'GET', '/api/info');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal(r.headers['cache-control'], 'no-store');
  });

  test('client paths are sanitized', () => {
    assert.deepEqual(sanitizeRelativePath('../../etc/passwd'), ['etc', 'passwd']);
    assert.deepEqual(sanitizeRelativePath('C:\\Windows\\System32\\evil.dll'), ['C_', 'Windows', 'System32', 'evil.dll']);
    assert.deepEqual(sanitizeRelativePath('a/./b/../c.txt'), ['a', 'b', 'c.txt']);
    assert.deepEqual(sanitizeRelativePath('CON.txt'), ['_CON.txt']);
    assert.deepEqual(sanitizeRelativePath('trailing. '), ['trailing']);
    assert.deepEqual(sanitizeRelativePath('', 'fallback.jpg'), ['fallback.jpg']);
  });

  test('range parsing', () => {
    assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
    assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
    assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
    assert.equal(parseRange('bytes=0-1,5-6', 100), null);
    assert.equal(parseRange(undefined, 100), null);
  });
});

describe('uploads (phone -> PC)', () => {
  let jar;
  before(async () => {
    jar = await pair(core, 'Uploader');
  });

  test('parallel chunked upload lands intact with a verified SHA-256', async () => {
    const buf = crypto.randomBytes(3.5 * 1024 * 1024); // 4 chunks of 1 MiB (last is partial)
    const up = await upload(core, jar, buf, { name: 'holiday.mp4' });
    assert.equal(up.init.chunkCount, 4);
    assert.ok(up.results.every((r) => r.status === 200), 'all chunks accepted');
    const done = await request(core, 'POST', `/api/uploads/${up.id}/complete`, { jar, body: { root: up.root } });
    assert.equal(done.status, 200);
    const final = await waitFor(async () => {
      const r = await request(core, 'GET', `/api/uploads/${up.id}`, { jar });
      return r.json.status === 'done' && r.json;
    });
    assert.equal(final.sha256, sha256(buf));
    const saved = await fsp.readFile(path.join(core.receiveDir, final.savedAs));
    assert.ok(saved.equals(buf));
    assert.equal(core.getHistory()[0].sha256, sha256(buf));
  });

  test('a corrupted chunk is rejected', async () => {
    const buf = crypto.randomBytes(1024 * 1024 + 10);
    const init = await request(core, 'POST', '/api/uploads', { jar, body: { name: 'c.bin', size: buf.length, lastModified: 1 } });
    const chunk = buf.subarray(0, 1024 * 1024);
    const r = await request(core, 'PUT', `/api/uploads/${init.json.id}/chunks/0`, {
      jar,
      body: chunk,
      headers: { 'x-chunk-sha256': sha256(Buffer.from('something else')) },
    });
    assert.equal(r.status, 422);
    assert.equal(r.json.error, 'chunk_hash_mismatch');
    const status = await request(core, 'GET', `/api/uploads/${init.json.id}`, { jar });
    assert.equal(status.json.receivedBytes, 0);
  });

  test('wrong manifest root and missing chunks are refused', async () => {
    const buf = crypto.randomBytes(2 * 1024 * 1024 + 1);
    const partial = await upload(core, jar, buf, { name: 'm.bin', lastModified: 2 }, { onlyChunks: [0, 1] });
    const missing = await request(core, 'POST', `/api/uploads/${partial.id}/complete`, { jar, body: { root: partial.root } });
    assert.equal(missing.status, 409);
    assert.deepEqual(missing.json.missing, [2]);
    const full = await upload(core, jar, buf, { name: 'm.bin', lastModified: 2 });
    const bad = await request(core, 'POST', `/api/uploads/${full.id}/complete`, { jar, body: { root: '0'.repeat(64) } });
    assert.equal(bad.status, 422);
  });

  test('re-initialising the same file resumes and reports received chunks', async () => {
    const buf = crypto.randomBytes(3 * 1024 * 1024);
    const meta = { name: 'resume.bin', lastModified: 3, relativePath: 'Trip/resume.bin' };
    const first = await upload(core, jar, buf, meta, { onlyChunks: [0, 2] });
    const second = await upload(core, jar, buf, meta);
    assert.equal(second.id, first.id, 'same upload id');
    assert.deepEqual(Object.keys(second.init.received).sort(), ['0', '2']);
    assert.equal(second.results.length, 1, 'only the missing chunk was sent');
    await request(core, 'POST', `/api/uploads/${second.id}/complete`, { jar, body: { root: second.root } });
    const final = await waitFor(async () => {
      const r = await request(core, 'GET', `/api/uploads/${second.id}`, { jar });
      return r.json.status === 'done' && r.json;
    });
    assert.equal(final.savedAs, 'Trip/resume.bin');
  });

  test('traversal in names stays inside the receive folder, collisions get a suffix', async () => {
    const buf = Buffer.from('hello');
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const up = await upload(core, jar, buf, { name: '../../escape.txt', relativePath: '../../escape.txt', lastModified: 10 + i });
      await request(core, 'POST', `/api/uploads/${up.id}/complete`, { jar, body: { root: up.root } });
      ids.push(up.id);
    }
    const saved = [];
    for (const id of ids) {
      saved.push(
        await waitFor(async () => {
          const r = await request(core, 'GET', `/api/uploads/${id}`, { jar });
          return r.json.status === 'done' && r.json.savedAs;
        }),
      );
    }
    assert.deepEqual(saved.sort(), ['escape (1).txt', 'escape.txt']);
  });

  test('empty files work', async () => {
    const up = await upload(core, jar, Buffer.alloc(0), { name: 'empty.txt', lastModified: 20 });
    assert.equal(up.init.chunkCount, 0);
    const done = await request(core, 'POST', `/api/uploads/${up.id}/complete`, { jar, body: { root: up.root } });
    assert.equal(done.status, 200);
  });

  test('the PC can cancel an upload; further chunks get 410', async () => {
    const buf = crypto.randomBytes(2 * 1024 * 1024);
    const up = await upload(core, jar, buf, { name: 'cancel.bin', lastModified: 30 }, { onlyChunks: [0] });
    await core.cancelTransfer(`up:${up.id}`);
    const r = await request(core, 'PUT', `/api/uploads/${up.id}/chunks/1`, {
      jar,
      body: buf.subarray(1024 * 1024),
      headers: { 'x-chunk-sha256': up.hashes[1] },
    });
    assert.equal(r.status, 410);
    assert.equal(r.json.cancelledBy, 'pc');
  });

  test('another paired device cannot touch my upload', async () => {
    const buf = crypto.randomBytes(1024);
    const mine = await upload(core, jar, buf, { name: 'private.bin', lastModified: 40 }, { onlyChunks: [] });
    const other = await pair(core, 'Other phone');
    const r = await request(core, 'GET', `/api/uploads/${mine.id}`, { jar: other });
    assert.equal(r.status, 404);
  });
});

describe('downloads (PC -> phone)', () => {
  let jar;
  let fileItem;
  let folderItem;
  let content;
  before(async () => {
    jar = await pair(core, 'Downloader');
    const dir = path.join(env.tmp, 'outbox');
    await fsp.mkdir(path.join(dir, 'Album', 'Sub'), { recursive: true });
    content = crypto.randomBytes(200_000);
    await fsp.writeFile(path.join(dir, 'report.pdf'), content);
    await fsp.writeFile(path.join(dir, 'Album', 'a.jpg'), 'aaa');
    await fsp.writeFile(path.join(dir, 'Album', 'Sub', 'b.txt'), 'bbb');
    [fileItem, folderItem] = await core.addShared([path.join(dir, 'report.pdf'), path.join(dir, 'Album')]);
    await waitFor(() => core.shared.get(fileItem.id).hashState === 'done' && !core.shared.get(folderItem.id).scanning);
  });

  test('listing hides local paths', async () => {
    const r = await request(core, 'GET', '/api/shared', { jar });
    assert.equal(r.status, 200);
    const names = r.json.items.map((i) => i.name).sort();
    assert.deepEqual(names, ['Album', 'report.pdf']);
    assert.ok(r.json.items.every((i) => !('path' in i)));
    const folder = r.json.items.find((i) => i.kind === 'folder');
    assert.equal(folder.fileCount, 2);
  });

  test('full download carries the SHA-256 digest', async () => {
    const r = await request(core, 'GET', `/api/shared/${fileItem.id}/download`, { jar });
    assert.equal(r.status, 200);
    assert.ok(r.body.equals(content));
    assert.equal(r.headers['accept-ranges'], 'bytes');
    assert.match(r.headers['content-disposition'], /attachment; filename="report.pdf"/);
    assert.equal(r.headers['repr-digest'], `sha-256=:${Buffer.from(sha256(content), 'hex').toString('base64')}:`);
    await waitFor(() => core.getHistory().some((h) => h.direction === 'outgoing' && h.name === 'report.pdf'));
  });

  test('range requests resume mid-file', async () => {
    const r = await request(core, 'GET', `/api/shared/${fileItem.id}/download`, { jar, headers: { range: 'bytes=1000-1999' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers['content-range'], `bytes 1000-1999/${content.length}`);
    assert.ok(r.body.equals(content.subarray(1000, 2000)));
    const bad = await request(core, 'GET', `/api/shared/${fileItem.id}/download`, { jar, headers: { range: 'bytes=999999999-' } });
    assert.equal(bad.status, 416);
  });

  test('folders stream as a ZIP', async () => {
    const r = await request(core, 'GET', `/api/shared/${folderItem.id}/download`, { jar });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/zip');
    assert.equal(r.body.subarray(0, 2).toString(), 'PK');
    const text = r.body.toString('latin1');
    assert.ok(text.includes('Album/a.jpg') && text.includes('Album/Sub/b.txt'));
  });

  test('unshared ids are unknown and paths cannot be requested', async () => {
    const r = await request(core, 'GET', '/api/shared/..%2F..%2Fsecret/download', { jar });
    assert.equal(r.status, 404);
  });

  test('user files cannot execute script in the app origin', async () => {
    const r = await request(core, 'GET', `/api/shared/${fileItem.id}/download?inline=1`, { jar });
    assert.match(r.headers['content-security-policy'], /sandbox/);
    assert.match(r.headers['content-disposition'], /^attachment/, 'PDF is not an inline-previewable type');
  });
});

describe('sessions', () => {
  test('phone can disconnect itself', async () => {
    const jar = await pair(core, 'Leaver');
    const r = await request(core, 'POST', '/api/session/disconnect', { jar });
    assert.equal(r.status, 200);
    const after = await request(core, 'GET', '/api/shared', { jar });
    assert.equal(after.status, 401);
  });

  test('PC can disconnect a phone', async () => {
    const jar = await pair(core, 'Kicked');
    const s = core.getState().sessions.find((x) => x.deviceName === 'Kicked');
    core.disconnectSession(s.handle);
    const r = await request(core, 'GET', '/api/shared', { jar });
    assert.equal(r.status, 401);
  });

  test('disconnecting a phone cuts off its running download', async () => {
    const jar = await pair(core, 'Mid-download');
    const file = path.join(env.tmp, 'long.bin');
    await fsp.writeFile(file, crypto.randomBytes(64 * 1024 * 1024));
    const [item] = await core.addShared([file]);
    const s = core.getState().sessions.find((x) => x.deviceName === 'Mid-download');
    const complete = await new Promise((resolve) => {
      const req = https.get(
        { host: '127.0.0.1', port: core.port, path: `/api/shared/${item.id}/download`, ca: core.tls.cert, agent: false, headers: { cookie: jar.header() } },
        (res) => {
          res.on('error', () => {});
          res.once('data', () => {
            core.disconnectSession(s.handle);
            res.resume();
          });
          res.on('close', () => resolve(res.complete));
        },
      );
      req.on('error', () => resolve(false));
    });
    assert.equal(complete, false, 'the download must stop when the phone is disconnected');
  });

  test('idle sessions expire', async () => {
    const jar = await pair(core, 'Sleepy');
    core.sessions.idleTimeoutMs = 50;
    await new Promise((r) => setTimeout(r, 80));
    core.sessions.sweep(() => false);
    core.sessions.idleTimeoutMs = 15 * 60_000;
    const r = await request(core, 'GET', '/api/shared', { jar });
    assert.equal(r.status, 401);
  });
});
