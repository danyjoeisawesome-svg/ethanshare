// EthanShareCore: owns the HTTPS server and every subsystem, and exposes a small API
// for the host (Electron main process or the headless CLI). It emits:
//   'state'   (throttled) full dashboard snapshot for the PC UI
//   'history' when the transfer history changes
//   'qr'      when the pairing URL / QR changes
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { History } from './history.js';
import { createApp } from './http/app.js';
import { listAddresses, networkCategories, pickAddress } from './network.js';
import { Pairing } from './pairing.js';
import { Sessions } from './sessions.js';
import { Settings } from './settings.js';
import { SharedFiles } from './shared.js';
import { loadOrCreateCertificate } from './tls.js';
import { Transfers } from './transfers.js';
import { Uploads } from './uploads.js';
import { cleanLabel, throttle } from './util/common.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MB = 1024 * 1024;

export class EthanShareCore extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir            settings, certificate, history
   * @param {string} opts.defaultReceiveDir  where incoming files go (until changed in settings)
   * @param {boolean} [opts.devHttp]         plain HTTP bound to 127.0.0.1 only (UI development)
   * @param {number} [opts.port]             exact port (0 = random), overrides settings
   * @param {Function} [opts.thumbnailer]    async (filePath, maxSize) => Buffer(jpeg) | null
   * @param {object} [opts.overrides]        settings that win over stored ones (not persisted)
   */
  constructor(opts) {
    super();
    this.opts = opts;
    this.dataDir = opts.dataDir;
    this.devHttp = !!opts.devHttp;
    this.sharing = true;
    this.categories = {};
    this.mobileDir = opts.mobileDir || path.join(ROOT, 'dist', 'mobile');
    this.thumbnailer = opts.thumbnailer || null;
    this.log = opts.log || console;
    this.version = opts.version || '1.0.0';
    this.pcName = cleanLabel(opts.pcName || os.hostname(), 64, 'PC');
    this.server = null;
    this.port = null;
    this.addresses = [];
    this.selectedAddress = null;
    this.qr = { url: '', dataUrl: '' };
    this.thumbCache = new Map();
    this.timers = [];
    this.emitState = throttle(() => this.emit('state', this.getState()), 100);
  }

  get receiveDir() {
    return this.settings.get().receiveDir;
  }

  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    this.settings = new Settings(path.join(this.dataDir, 'settings.json'), { receiveDir: this.opts.defaultReceiveDir });
    await this.settings.load();
    Object.assign(this.settings.values, this.opts.overrides || {});
    await fsp.mkdir(this.receiveDir, { recursive: true });
    if (!this.devHttp) this.tls = await loadOrCreateCertificate(this.dataDir, this.log);

    const s = this.settings.get();
    this.history = new History(path.join(this.dataDir, 'history.json'), 1000, s.historyMode);
    await this.history.load();
    this.transfers = new Transfers();
    this.pairing = new Pairing(this.opts.pairingOptions);
    this.sessions = new Sessions({ idleTimeoutMs: s.idleTimeoutMinutes * 60_000, maxAgeMs: s.maxSessionHours * 3_600_000 });
    this.shared = new SharedFiles({ log: this.log, hasThumbnailer: !!this.thumbnailer, getStripLocation: () => this.settings.get().stripLocation });
    this.uploads = new Uploads({
      getReceiveDir: () => this.receiveDir,
      getChunkSize: () => this.settings.get().chunkSizeMB * MB,
      transfers: this.transfers,
      history: this.history,
      log: this.log,
    });
    await this.uploads.loadPersisted();

    const pushShared = throttle(() => this.sessions.broadcast('shared', { items: this.shared.publicList() }), 300);
    const pushTransfers = throttle(() => this.#pushPhoneTransfers(), 250);

    this.pairing.on('change', () => {
      this.refreshQr();
      this.emitState();
    });
    this.sessions.on('change', () => this.emitState());
    this.sessions.on('revoked', (session, reason) => {
      this.transfers.abortSession(session.id);
      // Privacy: stop offering files once no phone is connected (a server restart doesn't count).
      if (reason !== 'pc_restarted' && this.settings.get().clearSharedOnDisconnect && this.sessions.list().length === 0 && this.shared.all().length) {
        this.shared.clear();
      }
    });
    this.transfers.on('change', () => {
      this.emitState();
      pushTransfers();
    });
    this.shared.on('change', () => {
      this.emitState();
      pushShared();
    });
    this.history.on('change', () => this.emit('history', this.history.list()));
    this.uploads.on('completed', (u) =>
      this.#sendToDevice(u.deviceId, 'upload-verified', { uploadId: u.id, sha256: u.sha256, savedAs: u.savedRel }),
    );
    this.uploads.on('cancelled', (u, by) => {
      if (by === 'pc') this.#sendToDevice(u.deviceId, 'upload-cancelled', { uploadId: u.id });
    });
    return this;
  }

  async start() {
    this.app = createApp(this);
    this.refreshAddresses(false);
    await this.#listen();
    await this.refreshQr();
    if (this.opts.detectNetworkCategory !== false) this.#refreshCategories();
    const sweepMs = this.opts.sweepIntervalMs || 5000;
    this.timers.push(
      setInterval(() => {
        this.pairing.sweep();
        this.sessions.sweep((s) => this.transfers.isSessionBusy(s.id));
        this.uploads.sweep();
        this.emitState(); // keeps idle countdowns fresh
      }, sweepMs),
      setInterval(() => this.refreshAddresses(), 5000),
      setInterval(() => this.opts.detectNetworkCategory !== false && this.#refreshCategories(), 60_000),
    );
    for (const t of this.timers) t.unref?.();
    this.log.info?.(`[core] listening on ${this.baseUrl}`);
    return this;
  }

  async #listen() {
    const fixed = this.opts.port;
    const base = this.settings.get().port;
    for (let i = 0; i < 20; i++) {
      const port = fixed ?? base + i;
      const server = this.devHttp
        ? http.createServer(this.app)
        : https.createServer({ key: this.tls.key, cert: this.tls.cert, minVersion: 'TLSv1.2' }, this.app);
      server.keepAliveTimeout = 60_000;
      server.headersTimeout = 65_000;
      server.requestTimeout = 0; // big chunks on slow links must not be cut off mid-upload
      server.timeout = 120_000; // but dead sockets are reaped
      if (process.env.ES_DEBUG_HTTP) {
        // A client that distrusts our certificate (e.g. a phone's separate downloader) shows up here.
        server.on('tlsClientError', (err, socket) => console.log(`[tls] ${new Date().toISOString()} handshake failed from ${socket.remoteAddress || '?'}: ${err.code || err.message}`));
      }
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, this.#bindHost(), resolve);
        });
        this.server = server;
        this.port = server.address().port;
        this.boundHost = this.#bindHost();
        return;
      } catch (err) {
        if (err.code !== 'EADDRINUSE' || fixed != null) throw err;
      }
    }
    throw new Error('Could not find a free port');
  }

  async #closeServer() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  async stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.transfers?.stop();
    this.sessions?.revokeAll('pc_closed');
    await this.uploads?.flush().catch(() => {});
    await this.history?.flush().catch(() => {});
    await this.#closeServer();
  }

  // ---------- networking / QR ----------

  get baseUrl() {
    return `${this.devHttp ? 'http' : 'https'}://${this.selectedAddress}:${this.port}`;
  }

  refreshAddresses(emit = true) {
    const list = this.devHttp ? [{ name: 'loopback', address: '127.0.0.1', netmask: '255.0.0.0', kind: 'other' }] : listAddresses();
    const changed = JSON.stringify(list) !== JSON.stringify(this.addresses);
    this.addresses = list;
    const selected = pickAddress(list, this.settings.get().preferredAddress);
    const moved = selected !== this.selectedAddress;
    if (changed || moved) {
      this.selectedAddress = selected;
      if (changed && this.opts.detectNetworkCategory !== false) this.#refreshCategories();
      if (emit) {
        // Privacy: the server only listens on the chosen network, so follow it when it changes.
        if (moved && this.server && this.#bindsToSelected()) this.#rebind();
        else this.refreshQr();
        this.emitState();
      }
    }
  }

  #bindsToSelected() {
    return this.opts.host == null && !this.devHttp;
  }

  #bindHost() {
    return this.opts.host ?? (this.devHttp ? '127.0.0.1' : this.selectedAddress);
  }

  async #rebind() {
    if (this.rebinding) return;
    this.rebinding = true;
    try {
      this.sessions.revokeAll('pc_restarted');
      await this.#closeServer();
      if (this.sharing) await this.#listen();
      this.qr.url = '';
      await this.refreshQr();
    } catch (err) {
      this.log.error?.('[core] could not switch network', err);
    } finally {
      this.rebinding = false;
      this.emitState();
    }
    if (this.sharing && this.server && this.boundHost !== this.selectedAddress) this.#rebind();
  }

  async #refreshCategories() {
    const cats = await networkCategories();
    if (JSON.stringify(cats) === JSON.stringify(this.categories)) return;
    this.categories = cats;
    this.emitState();
  }

  #pairingUrl() {
    const fp = this.tls ? `&fp=${this.tls.fingerprintB64}` : '';
    return `${this.baseUrl}/#t=${this.pairing.token.value}${fp}`;
  }

  async refreshQr() {
    if (!this.port || !this.server) return;
    const url = this.#pairingUrl();
    if (url === this.qr.url) return;
    const svg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
    if (url !== this.#pairingUrl()) return; // superseded while rendering
    this.qr = { url, dataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` };
    this.emit('qr', this.qr);
    this.emitState();
  }

  // ---------- phone-facing helpers ----------

  clientConfig() {
    const s = this.settings.get();
    return { chunkSize: s.chunkSizeMB * MB, parallelStreams: s.parallelStreams, idleTimeoutMs: s.idleTimeoutMinutes * 60_000 };
  }

  sessionInfo(session) {
    return { pcName: this.pcName, deviceName: session.deviceName, config: this.clientConfig() };
  }

  transfersFor(session) {
    return this.transfers.list((t) => t.sessionId === session.id && t.direction === 'outgoing');
  }

  #pushPhoneTransfers() {
    for (const s of this.sessions.list()) {
      if (!s.streams.size) continue;
      const json = JSON.stringify(this.transfersFor(s));
      if (json === s.lastTransfersJson) continue;
      s.lastTransfersJson = json;
      this.sessions.send(s, 'transfers', { items: JSON.parse(json) });
    }
  }

  #sendToDevice(deviceId, event, data) {
    for (const s of this.sessions.list()) if (s.deviceId === deviceId) this.sessions.send(s, event, data);
  }

  async getThumbnail(item) {
    const key = `${item.id}:${item.mtimeMs}`;
    if (this.thumbCache.has(key)) return this.thumbCache.get(key);
    let jpeg = null;
    try {
      jpeg = await Promise.race([
        this.thumbnailer(item.path, 320),
        new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
      ]);
    } catch {
      jpeg = null;
    }
    this.thumbCache.set(key, jpeg);
    if (this.thumbCache.size > 300) this.thumbCache.delete(this.thumbCache.keys().next().value);
    return jpeg;
  }

  // ---------- host (PC UI) API ----------

  getState() {
    const s = this.settings.get();
    const idleMs = s.idleTimeoutMinutes * 60_000;
    const t = this.transfers.snapshot();
    return {
      server: {
        running: !!this.server,
        protocol: this.devHttp ? 'http' : 'https',
        port: this.port,
        address: this.selectedAddress,
        addresses: this.addresses.map((a) => ({ ...a, category: this.categories[a.name] || null })),
        baseUrl: this.server ? this.baseUrl : null,
        fingerprint: this.tls?.fingerprint || null,
        pcName: this.pcName,
        version: this.version,
      },
      pairing: { url: this.qr.url, qrDataUrl: this.qr.dataUrl, ...this.pairing.snapshot() },
      sessions: this.sessions.list().map((x) => ({
        handle: x.handle,
        deviceName: x.deviceName,
        ip: x.ip,
        createdAt: x.createdAt,
        lastActivity: x.lastActivity,
        online: x.streams.size > 0,
        busy: this.transfers.isSessionBusy(x.id),
        idleExpiresAt: x.lastActivity + idleMs,
      })),
      sharing: this.sharing,
      shared: this.shared.snapshot(),
      transfers: t,
      settings: s,
    };
  }

  addShared(paths) {
    return this.shared.add(paths);
  }

  removeShared(id) {
    this.shared.remove(id);
  }

  clearShared() {
    this.shared.clear();
  }

  disconnectSession(handle) {
    const s = this.sessions.list().find((x) => x.handle === handle);
    if (s) this.sessions.revoke(s.id, 'pc');
  }

  rejectPairing(id) {
    this.pairing.reject(id);
  }

  /** Stop sharing: disconnect every phone and close the network port. Start: open it again. */
  async setSharing(on) {
    on = !!on;
    if (on === this.sharing) return on;
    this.sharing = on;
    if (!on) {
      this.pairing.cancelAll();
      this.sessions.revokeAll('pc_stopped');
      await this.#closeServer();
    } else {
      try {
        await this.#listen();
      } catch (err) {
        this.sharing = false;
        this.emitState();
        throw err;
      }
      this.qr.url = '';
      await this.refreshQr();
    }
    this.emitState();
    return on;
  }

  /** New phones can pair only while the PC window (with its QR code) is on screen. */
  setPairingOpen(open) {
    this.pairing.setOpen(open);
  }

  regenerateQr() {
    this.pairing.rotate();
  }

  async cancelTransfer(id) {
    if (typeof id !== 'string') return;
    if (id.startsWith('up:')) {
      await this.uploads.cancel(id.slice(3), 'pc');
      return;
    }
    const t = this.transfers.get(id);
    if (t && t.status === 'active') {
      t.abort?.();
      this.transfers.finish(id, 'cancelled');
    }
  }

  async updateSettings(patch) {
    const before = this.settings.get();
    if (patch.receiveDir && patch.receiveDir !== before.receiveDir) {
      await fsp.mkdir(patch.receiveDir, { recursive: true });
    }
    const after = await this.settings.update(patch);
    this.sessions.idleTimeoutMs = after.idleTimeoutMinutes * 60_000;
    this.sessions.maxAgeMs = after.maxSessionHours * 3_600_000;
    if (after.preferredAddress !== before.preferredAddress) this.refreshAddresses();
    if (after.port !== before.port && this.opts.port == null) {
      this.sessions.revokeAll('pc_restarted');
      await this.#closeServer();
      if (this.sharing) await this.#listen();
      this.qr.url = '';
      await this.refreshQr();
    }
    if (after.historyMode !== before.historyMode) this.history.setMode(after.historyMode);
    if (after.stripLocation !== before.stripLocation) this.shared.rehashAll();
    this.emitState();
    return after;
  }

  getHistory() {
    return this.history.list();
  }

  clearHistory() {
    this.history.clear();
  }

  historyEntry(id) {
    return this.history.get(id);
  }
}

export async function createCore(opts) {
  const core = new EthanShareCore(opts);
  await core.init();
  return core;
}
