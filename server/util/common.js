// Small shared helpers: ids, constant-time compare, hashing, HTTP errors, JSON persistence.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { zeroRanges } from './exif.js';

export const randomId = (bytes = 16) => crypto.randomBytes(bytes).toString('base64url');

/** Constant-time string comparison (does not leak where the strings differ). */
export function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba); // keep timing roughly uniform
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

export const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** Stream a file through SHA-256. onProgress(bytesRead) is called as data flows. `patches` = ranges to blank first. */
export function hashFile(filePath, onProgress, patches) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let done = 0;
    const rs = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    rs.on('data', (chunk) => {
      if (patches?.length) zeroRanges(chunk, done, patches);
      hash.update(chunk);
      done += chunk.length;
      onProgress?.(done);
    });
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

export class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
export const httpError = (status, code, message, extra) => new HttpError(status, code, message, extra);

/** Atomically write JSON (write temp file, then rename over the target). */
export async function writeJsonAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomId(4)}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (err) {
      // Windows: antivirus/indexer can briefly lock the target.
      if (attempt < 5 && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        continue;
      }
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  }
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Returns a function that calls fn at most once per `ms` (trailing call guaranteed). */
export function throttle(fn, ms) {
  let timer = null;
  let last = 0;
  return function throttled() {
    const now = Date.now();
    const wait = Math.max(0, last + ms - now);
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      last = Date.now();
      fn();
    }, wait);
    timer.unref?.();
  };
}

/** Fixed-window rate limiter keyed by an arbitrary string (usually the client IP). */
export class RateLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }
  take(key) {
    const now = Date.now();
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, entry);
    }
    entry.count++;
    if (this.hits.size > 5000) {
      for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    }
    return entry.count <= this.limit;
  }
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name && !(name in out)) {
      try {
        out[name] = decodeURIComponent(value);
      } catch {
        out[name] = value;
      }
    }
  }
  return out;
}

/** Strip control characters and clamp length for display strings coming from clients. */
export function cleanLabel(value, max = 48, fallback = 'Unknown device') {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '')
    .trim()
    .slice(0, max);
  return s || fallback;
}
