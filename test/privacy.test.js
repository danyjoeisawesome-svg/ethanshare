// Privacy features: GPS removal, network binding, stop sharing, pairing lock, history modes,
// clearing shared files when the last phone leaves.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { findJpegGpsRanges, zeroRanges } from '../server/util/exif.js';
import { CookieJar, pair, request, sha256, startCore, upload, waitFor } from './helpers.js';

/** A small JPEG whose EXIF has orientation 6 and a GPS latitude of N 51° 30' 0". */
function jpegWithGps() {
  const t = Buffer.alloc(92); // TIFF block, little endian
  t.write('II', 0, 'latin1');
  t.writeUInt16LE(42, 2);
  t.writeUInt32LE(8, 4); // IFD0 at 8
  t.writeUInt16LE(2, 8); // 2 entries
  t.writeUInt16LE(0x0112, 10); // Orientation SHORT x1 = 6
  t.writeUInt16LE(3, 12);
  t.writeUInt32LE(1, 14);
  t.writeUInt16LE(6, 18);
  t.writeUInt16LE(0x8825, 22); // GPS IFD pointer LONG x1 = 38
  t.writeUInt16LE(4, 24);
  t.writeUInt32LE(1, 26);
  t.writeUInt32LE(38, 30);
  t.writeUInt16LE(2, 38); // GPS IFD: 2 entries
  t.writeUInt16LE(1, 40); // GPSLatitudeRef ASCII x2 "N" (inline)
  t.writeUInt16LE(2, 42);
  t.writeUInt32LE(2, 44);
  t.write('N', 48, 'latin1');
  t.writeUInt16LE(2, 52); // GPSLatitude RATIONAL x3 at 68
  t.writeUInt16LE(5, 54);
  t.writeUInt32LE(3, 56);
  t.writeUInt32LE(68, 60);
  [51, 1, 30, 1, 0, 1].forEach((v, i) => t.writeUInt32LE(v, 68 + i * 4));
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t]);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(exif.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), len, exif, Buffer.from([0xff, 0xda, 0, 2]), crypto.randomBytes(3000), Buffer.from([0xff, 0xd9])]);
}
const TIFF = 12; // SOI(2) + APP1 marker(2) + length(2) + "Exif\0\0"(6)
const gpsValues = (b) => b.subarray(TIFF + 68, TIFF + 92);

describe('GPS removal', () => {
  test('blanks GPS data but keeps orientation, image data and size', () => {
    const jpg = jpegWithGps();
    const ranges = findJpegGpsRanges(jpg);
    assert.ok(ranges.length >= 2);
    const out = zeroRanges(Buffer.from(jpg), 0, ranges);
    assert.equal(out.length, jpg.length);
    assert.ok(gpsValues(out).every((b) => b === 0), 'latitude values blanked');
    assert.equal(out[TIFF + 48], 0, 'latitude ref blanked');
    assert.equal(out.readUInt16LE(TIFF + 38), 0, 'GPS directory now empty');
    assert.equal(out.readUInt16LE(TIFF + 18), 6, 'orientation untouched');
    assert.ok(out.subarray(120).equals(jpg.subarray(120)), 'image data untouched');
  });

  test('patching chunk by chunk gives the same bytes', () => {
    const jpg = jpegWithGps();
    const ranges = findJpegGpsRanges(jpg);
    const whole = zeroRanges(Buffer.from(jpg), 0, ranges);
    const parts = [];
    for (let i = 0; i < jpg.length; i += 7) parts.push(zeroRanges(Buffer.from(jpg.subarray(i, i + 7)), i, ranges));
    assert.ok(Buffer.concat(parts).equals(whole));
  });

  test('leaves non-JPEG and JPEGs without GPS alone', () => {
    assert.deepEqual(findJpegGpsRanges(Buffer.from('not a jpeg')), []);
    assert.deepEqual(findJpegGpsRanges(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 3])), []);
    assert.deepEqual(findJpegGpsRanges(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff])), [], 'truncated segment');
  });
});

describe('privacy settings', () => {
  let env;
  let core;
  before(async () => {
    env = await startCore();
    core = env.core;
  });
  after(() => env.cleanup());

  test('shared JPEGs lose their location when the setting is on (file, range, ZIP)', async () => {
    const dir = path.join(env.tmp, 'photos');
    await fsp.mkdir(path.join(dir, 'Trip'), { recursive: true });
    const jpg = jpegWithGps();
    await fsp.writeFile(path.join(dir, 'IMG_1.jpg'), jpg);
    await fsp.writeFile(path.join(dir, 'Trip', 'IMG_2.jpg'), jpg);
    await core.updateSettings({ stripLocation: true });
    const jar = await pair(core, 'Viewer');
    const [file, folder] = await core.addShared([path.join(dir, 'IMG_1.jpg'), path.join(dir, 'Trip')]);
    await waitFor(() => core.shared.get(file.id).hashState === 'done');

    const r = await request(core, 'GET', `/api/shared/${file.id}/download`, { jar });
    assert.equal(r.body.length, jpg.length);
    assert.ok(gpsValues(r.body).every((b) => b === 0));
    assert.ok(r.body.subarray(120).equals(jpg.subarray(120)));
    assert.equal(r.headers['repr-digest'], `sha-256=:${Buffer.from(sha256(r.body), 'hex').toString('base64')}:`, 'checksum matches what was sent');

    const part = await request(core, 'GET', `/api/shared/${file.id}/download`, { jar, headers: { range: `bytes=${TIFF + 60}-${TIFF + 99}` } });
    assert.equal(part.status, 206);
    assert.ok(part.body.subarray(8, 32).every((b) => b === 0), 'ranged reads are blanked too');

    const zip = await request(core, 'GET', `/api/shared/${folder.id}/download`, { jar });
    assert.ok(zip.body.includes(jpg.subarray(200, 400)), 'photo is in the ZIP');
    assert.ok(!zip.body.includes(gpsValues(jpg)), 'GPS values are not');

    await core.updateSettings({ stripLocation: false });
    await waitFor(() => core.shared.get(file.id).hashState === 'done');
    const plain = await request(core, 'GET', `/api/shared/${file.id}/download`, { jar });
    assert.ok(plain.body.equals(jpg), 'setting off: original file');
    core.clearShared();
  });

  test('pairing is refused while the PC window is hidden', async () => {
    core.setPairingOpen(false);
    const r = await request(core, 'POST', '/api/pair/start', { body: { token: core.pairing.token.value, deviceName: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'pairing_closed');
    core.setPairingOpen(true);
    const ok = await request(core, 'POST', '/api/pair/start', { body: { token: core.pairing.token.value, deviceName: 'x' }, jar: new CookieJar() });
    assert.equal(ok.status, 200);
  });

  test('"Don\'t keep" history records nothing and removes the file', async () => {
    const jar = await pair(core, 'History phone');
    await upload(core, jar, Buffer.from('kept'), { name: 'a.txt', lastModified: 1 }).then((u) =>
      request(core, 'POST', `/api/uploads/${u.id}/complete`, { jar, body: { root: u.root } }),
    );
    await waitFor(() => core.getHistory().some((h) => h.name === 'a.txt'));
    await core.history.flush();
    const file = path.join(core.dataDir, 'history.json');
    await fsp.access(file);

    await core.updateSettings({ historyMode: 'off' });
    assert.equal(core.getHistory().length, 0);
    await waitFor(() => fsp.access(file).then(() => false, () => true));
    const u = await upload(core, jar, Buffer.from('not kept'), { name: 'b.txt', lastModified: 2 });
    await request(core, 'POST', `/api/uploads/${u.id}/complete`, { jar, body: { root: u.root } });
    await waitFor(async () => (await request(core, 'GET', `/api/uploads/${u.id}`, { jar })).json.status === 'done');
    assert.equal(core.getHistory().length, 0);

    await core.updateSettings({ historyMode: 'session' });
    const s = await upload(core, jar, Buffer.from('memory only'), { name: 'c.txt', lastModified: 3 });
    await request(core, 'POST', `/api/uploads/${s.id}/complete`, { jar, body: { root: s.root } });
    await waitFor(() => core.getHistory().some((h) => h.name === 'c.txt'));
    await core.history.flush();
    await assert.rejects(fsp.access(file), 'session history is never written to disk');
    await core.updateSettings({ historyMode: 'keep' });
  });

  test('stop sharing disconnects phones and closes the port; start reopens it', async () => {
    const jar = await pair(core, 'Stopper');
    await core.setSharing(false);
    assert.equal(core.getState().server.running, false);
    assert.equal(core.getState().sessions.length, 0);
    await assert.rejects(request(core, 'GET', '/api/info'), /ECONNREFUSED/);
    await core.setSharing(true);
    const r = await request(core, 'GET', '/api/shared', { jar });
    assert.equal(r.status, 401, 'old phones must pair again');
  });

  test('shared files are cleared when the last phone disconnects (and kept when the setting is off)', async () => {
    const f = path.join(env.tmp, 'doc.txt');
    await fsp.writeFile(f, 'x');
    for (const keep of [false, true]) {
      await core.updateSettings({ clearSharedOnDisconnect: !keep });
      await core.setSharing(false); // start from zero phones
      await core.setSharing(true);
      await pair(core, 'Only phone');
      await core.addShared([f]);
      const s = core.getState().sessions.find((x) => x.deviceName === 'Only phone');
      core.disconnectSession(s.handle);
      assert.equal(core.getState().shared.length, keep ? 1 : 0);
      core.clearShared();
    }
    await core.updateSettings({ clearSharedOnDisconnect: true });
  });
});

describe('network binding', () => {
  test('the app listens only on the chosen network address', async () => {
    const env = await startCore({ host: null });
    try {
      assert.equal(env.core.server.address().address, env.core.selectedAddress);
      assert.notEqual(env.core.server.address().address, '0.0.0.0');
    } finally {
      await env.cleanup();
    }
  });
});
