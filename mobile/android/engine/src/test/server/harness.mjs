// Test PC for the engine's JVM tests: EthanShare's real server core (HTTPS, self-signed cert,
// QR token + PIN pairing) from this repository, sharing one random file, plus a small plain-HTTP
// control port on 127.0.0.1 that lets a test read what a person would see on the PC screen.
//
//   node harness.mjs <repo root> <work dir> <shared file MiB>
// Prints one JSON line: { "control": <port> }. Control endpoints (GET):
//   /qr        the current QR link            /pin       the PIN of the newest pending pairing
//   /shared    { id, name, size, sha256 }     /received  [{ name, size, sha256 }] in the receive folder
//   /drop      cut every running PC -> phone download's connection mid-stream
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [repo, work, mib = '64'] = process.argv.slice(2);
const { startCore } = await import(pathToFileURL(path.join(repo, 'test', 'helpers.js')).href);

await fsp.mkdir(work, { recursive: true });
const sharedPath = path.join(work, 'from-pc.bin');
{
  const out = fs.createWriteStream(sharedPath);
  for (let i = 0; i < Number(mib); i++) out.write(crypto.randomBytes(1 << 20));
  await new Promise((r) => out.end(r));
}

const { core, tmp } = await startCore({ overrides: {} });
const [item] = await core.addShared([sharedPath]);
while (core.shared.get(item.id).hashState !== 'done') await new Promise((r) => setTimeout(r, 100));
const receiveDir = path.join(tmp, 'received');

const sha256File = (p) =>
  new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });

const routes = {
  // The core listens on 127.0.0.1 here (its own QR would carry the machine's LAN address).
  '/qr': () => ({ url: `https://127.0.0.1:${core.port}/#t=${core.pairing.token.value}&fp=${core.tls.fingerprintB64}` }),
  '/pin': () => {
    const pending = core.getState().pairing.pending;
    return { pin: pending.length ? pending[pending.length - 1].pin : null };
  },
  '/shared': () => {
    const s = core.shared.get(item.id);
    return { id: s.id, name: s.name, size: s.size, sha256: s.sha256 };
  },
  '/received': async () => {
    const names = await fsp.readdir(receiveDir).catch(() => []);
    const files = [];
    for (const name of names) {
      const p = path.join(receiveDir, name);
      const st = await fsp.stat(p);
      if (st.isFile()) files.push({ name, size: st.size, sha256: await sha256File(p) });
    }
    return files;
  },
  '/drop': () => {
    let n = 0;
    for (const t of core.transfers.map.values()) {
      if (t.status === 'active' && t.direction === 'outgoing' && t.abort) {
        t.abort();
        n++;
      }
    }
    return { dropped: n };
  },
};

const control = http.createServer(async (req, res) => {
  const fn = routes[new URL(req.url, 'http://x').pathname];
  if (!fn) return void res.writeHead(404).end();
  try {
    const body = JSON.stringify(await fn());
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
await new Promise((r) => control.listen(0, '127.0.0.1', r));
console.log(JSON.stringify({ control: control.address().port }));

const stop = async () => {
  control.close();
  await core.stop().catch(() => {});
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.rm(work, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGTERM', stop);
process.stdin.on('end', stop); // the test JVM went away
process.stdin.resume();
