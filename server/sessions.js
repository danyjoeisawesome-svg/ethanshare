// Authenticated phone sessions: cookie-bound, idle-expiring, revocable from either side.
// Each session can hold several Server-Sent-Events streams (one per open browser tab).
import { EventEmitter } from 'node:events';
import { randomId } from './util/common.js';

export class Sessions extends EventEmitter {
  constructor({ idleTimeoutMs, maxAgeMs }) {
    super();
    this.idleTimeoutMs = idleTimeoutMs;
    this.maxAgeMs = maxAgeMs;
    this.map = new Map();
  }

  create({ deviceId, deviceName, ip, userAgent }) {
    const now = Date.now();
    const session = {
      id: randomId(32), // secret: this is the cookie value, never shown anywhere
      handle: randomId(8), // public: used by the PC UI and in transfer ids
      deviceId,
      deviceName,
      ip,
      userAgent,
      createdAt: now,
      lastActivity: now,
      streams: new Set(),
    };
    this.map.set(session.id, session);
    this.emit('change');
    return session;
  }

  /** Returns a live session or null. Expired sessions are revoked on access. */
  get(id) {
    if (typeof id !== 'string') return null;
    const s = this.map.get(id);
    if (!s) return null;
    const now = Date.now();
    if (now - s.createdAt > this.maxAgeMs) {
      this.revoke(id, 'expired');
      return null;
    }
    return s;
  }

  touch(session) {
    session.lastActivity = Date.now();
  }

  list() {
    return [...this.map.values()];
  }

  revoke(id, reason = 'disconnected') {
    const s = this.map.get(id);
    if (!s) return false;
    this.map.delete(id);
    for (const res of s.streams) {
      try {
        res.write(`event: revoked\ndata: ${JSON.stringify({ reason })}\n\n`);
        res.end();
      } catch {
        // stream already gone
      }
    }
    s.streams.clear();
    this.emit('revoked', s, reason);
    this.emit('change');
    return true;
  }

  revokeAll(reason) {
    for (const id of [...this.map.keys()]) this.revoke(id, reason);
  }

  /** Expire idle sessions. `isBusy(session)` keeps sessions with running transfers alive. */
  sweep(isBusy = () => false) {
    const now = Date.now();
    for (const s of this.map.values()) {
      if (now - s.createdAt > this.maxAgeMs) this.revoke(s.id, 'expired');
      else if (isBusy(s)) s.lastActivity = now;
      else if (now - s.lastActivity > this.idleTimeoutMs) this.revoke(s.id, 'idle');
    }
  }

  attachStream(session, res) {
    session.streams.add(res);
    this.emit('change');
  }

  detachStream(session, res) {
    if (session.streams.delete(res)) this.emit('change');
  }

  send(session, event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of session.streams) {
      try {
        res.write(payload);
      } catch {
        session.streams.delete(res);
      }
    }
  }

  broadcast(event, data) {
    for (const s of this.map.values()) this.send(s, event, data);
  }
}
