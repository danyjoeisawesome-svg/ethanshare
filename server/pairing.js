// Two-step pairing:
//   1. The phone presents the single-use QR token (proves it saw the PC screen recently).
//   2. The PC shows a random 6-digit PIN that the phone must type (proves a human is
//      looking at both screens right now). Only then is a session created.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { cleanLabel, httpError, randomId, safeEqual } from './util/common.js';

export class Pairing extends EventEmitter {
  constructor({ tokenTtlMs = 120_000, pairingTtlMs = 120_000, maxAttempts = 5, maxPending = 3 } = {}) {
    super();
    this.tokenTtlMs = tokenTtlMs;
    this.pairingTtlMs = pairingTtlMs;
    this.maxAttempts = maxAttempts;
    this.maxPending = maxPending;
    this.pending = new Map();
    this.closed = new Map(); // pairingId -> reason, so the phone gets a clear message
    this.token = null;
    this.open = true; // false while the PC window (and its QR code) is not on screen
    this.rotate();
  }

  rotate() {
    this.token = { value: randomId(24), expiresAt: Date.now() + this.tokenTtlMs };
    this.emit('change');
    return this.token;
  }

  /** Step 1: consume the QR token and create a pending pairing with a fresh PIN. */
  start(token, info) {
    if (!this.open) throw httpError(403, 'pairing_closed', 'Open EthanShare on the PC to connect a phone.');
    const t = this.token;
    if (!t || typeof token !== 'string' || !safeEqual(token, t.value) || Date.now() > t.expiresAt) {
      throw httpError(403, 'invalid_token', 'This QR code has expired or was already used. Scan the current code on your PC.');
    }
    this.rotate(); // single use: the next phone needs the next code

    while (this.pending.size >= this.maxPending) {
      const oldest = this.pending.keys().next().value;
      this.#close(oldest, 'superseded');
    }
    const id = randomId(18);
    const pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const pairing = {
      id,
      pin,
      deviceName: cleanLabel(info.deviceName),
      deviceId: info.deviceId,
      ip: info.ip,
      userAgent: String(info.userAgent || '').slice(0, 300),
      attempts: 0,
      createdAt: Date.now(),
      expiresAt: Date.now() + this.pairingTtlMs,
    };
    this.pending.set(id, pairing);
    this.emit('change');
    return pairing;
  }

  /**
   * Step 2: check the PIN. The request must come from the same browser that started the
   * pairing (device cookie). Returns the pairing on success; throws otherwise.
   */
  verify(pairingId, pin, deviceId) {
    const p = this.pending.get(pairingId);
    if (!p) {
      const reason = this.closed.get(pairingId);
      if (reason === 'rejected') throw httpError(403, 'pairing_rejected', 'The PC declined this connection.');
      if (reason === 'too_many_attempts') throw httpError(429, 'too_many_attempts', 'Too many wrong PINs. Scan the QR code again.');
      throw httpError(410, 'pairing_expired', 'This pairing request expired. Scan the QR code again.');
    }
    if (Date.now() > p.expiresAt) {
      this.#close(pairingId, 'expired');
      throw httpError(410, 'pairing_expired', 'This pairing request expired. Scan the QR code again.');
    }
    p.attempts++;
    const sameDevice = typeof deviceId === 'string' && safeEqual(deviceId, p.deviceId);
    const ok = sameDevice && typeof pin === 'string' && /^\d{6}$/.test(pin) && safeEqual(pin, p.pin);
    if (!ok) {
      const left = this.maxAttempts - p.attempts;
      if (left <= 0) {
        this.#close(pairingId, 'too_many_attempts');
        throw httpError(429, 'too_many_attempts', 'Too many wrong PINs. Scan the QR code again.');
      }
      this.emit('change');
      throw httpError(401, 'wrong_pin', `Wrong PIN. ${left} attempt${left === 1 ? '' : 's'} left.`, { attemptsLeft: left });
    }
    this.pending.delete(pairingId);
    this.emit('change');
    return p;
  }

  setOpen(open) {
    this.open = !!open;
    this.rotate(); // a code photographed earlier stops working either way
  }

  cancelAll() {
    for (const id of [...this.pending.keys()]) this.#close(id, 'rejected', false);
    this.rotate();
  }

  reject(pairingId) {
    if (this.pending.has(pairingId)) this.#close(pairingId, 'rejected');
  }

  sweep() {
    const now = Date.now();
    let changed = false;
    for (const [id, p] of this.pending) {
      if (now > p.expiresAt) {
        this.#close(id, 'expired', false);
        changed = true;
      }
    }
    for (const id of this.closed.keys()) {
      if (this.closed.size <= 200) break;
      this.closed.delete(id); // oldest first (Map keeps insertion order)
    }
    if (this.token && now > this.token.expiresAt) {
      this.rotate();
      changed = false; // rotate() already emitted
    }
    if (changed) this.emit('change');
  }

  #close(id, reason, emit = true) {
    this.pending.delete(id);
    this.closed.set(id, reason);
    if (emit) this.emit('change');
  }

  snapshot() {
    return {
      tokenExpiresAt: this.token.expiresAt,
      pending: [...this.pending.values()].map((p) => ({
        id: p.id,
        pin: p.pin,
        deviceName: p.deviceName,
        ip: p.ip,
        attempts: p.attempts,
        expiresAt: p.expiresAt,
      })),
    };
  }
}
