#!/usr/bin/env node
// Headless EthanShare: run the server without the desktop UI (Linux boxes, NAS, testing).
//
//   node server/standalone.js [--port 47474] [--receive-dir DIR] [--data-dir DIR]
//                             [--share PATH ...] [--dev-http]
//
// --dev-http serves plain HTTP on 127.0.0.1 only (for UI development in a desktop browser).
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import { createCore } from './core.js';

function parseArgs(argv) {
  const args = { share: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--port') args.port = Number(next());
    else if (a === '--receive-dir') args.receiveDir = path.resolve(next());
    else if (a === '--data-dir') args.dataDir = path.resolve(next());
    else if (a === '--share') args.share.push(path.resolve(next()));
    else if (a === '--dev-http') args.devHttp = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('Usage: node server/standalone.js [--port N] [--receive-dir DIR] [--data-dir DIR] [--share PATH]... [--dev-http]');
  process.exit(0);
}

const quiet = { info() {}, warn: console.warn, error: console.error };
const core = await createCore({
  dataDir: args.dataDir || path.join(os.homedir(), '.ethanshare'),
  defaultReceiveDir: path.join(os.homedir(), 'Downloads', 'EthanShare'),
  devHttp: args.devHttp,
  port: Number.isInteger(args.port) ? args.port : undefined,
  overrides: args.receiveDir ? { receiveDir: args.receiveDir } : undefined,
  log: quiet,
});
await core.start();
if (args.share.length) await core.addShared(args.share);

const state = core.getState();
console.log(`\nEthanShare is running  (${state.server.protocol.toUpperCase()}, port ${state.server.port})`);
console.log(`Receiving into: ${core.receiveDir}`);
if (state.server.fingerprint) console.log(`Certificate SHA-256: ${state.server.fingerprint}`);
console.log('Addresses:', state.server.addresses.map((a) => `${a.address} (${a.kind}, ${a.name})`).join(', ') || 'none');

let lastUrl = '';
const shownPins = new Set();
const announced = new Set();
async function report() {
  const s = core.getState();
  if (s.pairing.url && s.pairing.url !== lastUrl) {
    lastUrl = s.pairing.url;
    const qr = await QRCode.toString(lastUrl, { type: 'terminal', small: true });
    console.log(`\nScan with your phone camera (single-use code):\n${qr}${lastUrl}\n`);
  }
  for (const p of s.pairing.pending) {
    if (shownPins.has(p.id)) continue;
    shownPins.add(p.id);
    console.log(`>>> ${p.deviceName} wants to connect. Enter PIN on the phone:  ${p.pin.slice(0, 3)} ${p.pin.slice(3)}`);
  }
  for (const t of s.transfers.items) {
    const key = `${t.id}:${t.status}`;
    if (announced.has(key) || !['done', 'cancelled', 'error'].includes(t.status)) continue;
    announced.add(key);
    const arrow = t.direction === 'incoming' ? 'received from' : 'sent to';
    console.log(`[${t.status}] ${t.name} ${arrow} ${t.deviceName} (${(t.size / 1048576).toFixed(1)} MB)`);
  }
}
core.on('state', () => report().catch(() => {}));
await report();

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  console.log('\nStopping…');
  await core.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
