// Live transfer tracking (progress, speed, ETA) for both directions, plus a rolling
// throughput history for the PC dashboard's speed graph.
import { EventEmitter } from 'node:events';

const SPEED_WINDOW_MS = 3000;
const LINGER_MS = 8000; // keep finished transfers visible briefly
const ACTIVE = new Set(['active', 'verifying']);

export class Transfers extends EventEmitter {
  constructor() {
    super();
    this.map = new Map();
    this.throughput = []; // [{ t, inBps, outBps }]
    this.timer = setInterval(() => this.#tick(), 1000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  /** Create or revive a transfer record. */
  upsert(id, fields) {
    let t = this.map.get(id);
    if (!t) {
      t = {
        id,
        direction: 'incoming',
        name: '',
        size: 0,
        bytes: 0,
        status: 'active',
        sessionId: null,
        deviceName: '',
        startedAt: Date.now(),
        updatedAt: Date.now(),
        finishedAt: null,
        error: null,
        samples: [],
        speed: 0,
      };
      this.map.set(id, t);
    }
    Object.assign(t, fields, { updatedAt: Date.now() });
    if (fields.status && ACTIVE.has(fields.status)) t.finishedAt = null;
    this.emit('change');
    return t;
  }

  progress(id, bytes) {
    const t = this.map.get(id);
    if (!t) return;
    const now = Date.now();
    t.bytes = bytes;
    t.updatedAt = now;
    if (t.status !== 'active') {
      t.status = 'active';
      t.finishedAt = null;
    }
    const last = t.samples[t.samples.length - 1];
    if (!last || now - last.t >= 100) t.samples.push({ t: now, bytes });
    else last.bytes = bytes;
    this.emit('change');
  }

  finish(id, status, fields = {}) {
    const t = this.map.get(id);
    if (!t) return;
    Object.assign(t, fields, { status, finishedAt: Date.now(), updatedAt: Date.now() });
    this.emit('change');
  }

  get(id) {
    return this.map.get(id);
  }

  remove(id) {
    if (this.map.delete(id)) this.emit('change');
  }

  /** Stop every running download of a session (used when it is disconnected). */
  abortSession(sessionId) {
    for (const t of this.map.values()) {
      if (t.sessionId === sessionId && t.status === 'active' && t.abort) t.abort();
    }
  }

  isSessionBusy(sessionId) {
    const now = Date.now();
    for (const t of this.map.values()) {
      if (t.sessionId === sessionId && ACTIVE.has(t.status) && now - t.updatedAt < 30_000) return true;
    }
    return false;
  }

  #speedOf(t, now) {
    if (t.status !== 'active') return 0;
    // drop old samples but keep one baseline at/just before the window start
    while (t.samples.length > 1 && t.samples[1].t < now - SPEED_WINDOW_MS) t.samples.shift();
    const base = t.samples[0];
    if (!base) return 0;
    const dt = (now - base.t) / 1000;
    if (dt < 0.3) return t.speed || 0;
    return Math.max(0, (t.bytes - base.bytes) / dt);
  }

  #tick() {
    const now = Date.now();
    let inBps = 0;
    let outBps = 0;
    let changed = false;
    for (const t of this.map.values()) {
      const speed = this.#speedOf(t, now);
      if (speed !== t.speed) changed = true;
      t.speed = speed;
      if (t.direction === 'incoming') inBps += speed;
      else outBps += speed;
      if (t.finishedAt && now - t.finishedAt > LINGER_MS) {
        this.map.delete(t.id);
        changed = true;
      }
    }
    const prev = this.throughput[this.throughput.length - 1];
    this.throughput.push({ t: now, inBps, outBps });
    if (this.throughput.length > 60) this.throughput.shift();
    if (changed || inBps || outBps || (prev && (prev.inBps || prev.outBps))) this.emit('change');
  }

  list(filter) {
    const now = Date.now();
    const out = [];
    for (const t of this.map.values()) {
      if (filter && !filter(t)) continue;
      const speed = t.status === 'active' ? this.#speedOf(t, now) : 0;
      out.push({
        id: t.id,
        direction: t.direction,
        name: t.name,
        size: t.size,
        bytes: t.bytes,
        status: t.status,
        deviceName: t.deviceName,
        itemId: t.itemId,
        uploadId: t.uploadId,
        startedAt: t.startedAt,
        finishedAt: t.finishedAt,
        error: t.error,
        speed,
        etaSeconds: speed > 0 && t.size > t.bytes ? Math.round((t.size - t.bytes) / speed) : null,
      });
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  snapshot() {
    const last = this.throughput[this.throughput.length - 1] || { inBps: 0, outBps: 0 };
    return {
      items: this.list(),
      inBps: last.inBps,
      outBps: last.outBps,
      history: this.throughput.map((s) => [s.inBps, s.outBps]),
    };
  }
}
