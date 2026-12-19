// Upload engine (phone -> PC).
//
// * Files are split into chunks (size set by the PC). Each chunk is hashed with SHA-256 (WebCrypto)
//   and PUT with its hash; the PC rejects any chunk whose bytes don't match.
// * Up to `parallelStreams` chunks are in flight at once, across up to MAX_ACTIVE_FILES files,
//   so both one huge video and hundreds of small photos saturate the link.
// * Pause aborts in-flight chunks; resume continues where it left off. If the page reloads or the
//   session drops, re-selecting the same file resumes from the chunks the PC already verified.
// * On completion the phone sends root = SHA-256(h0 || h1 || ...); the PC recomputes it from the
//   verified chunks, then reports the whole-file SHA-256.
import { SCAN_BYTES, findJpegGpsRanges, isJpegName, zeroRanges } from '../../server/util/exif.js';
import { ApiError, api, sha256, toHex } from './api.js';

const MAX_ACTIVE_FILES = 3;
const MAX_RETRIES = 6;
const ACTIVE = new Set(['preparing', 'uploading', 'finishing']);

let nextLocalId = 1;

export class UploadManager {
  constructor({ getConfig, onChange, onSessionLost }) {
    this.getConfig = getConfig;
    this.onChange = onChange;
    this.onSessionLost = onSessionLost;
    this.items = [];
    this.scheduled = false;
  }

  // ---------- public API ----------

  add(entries) {
    for (const { file, relativePath, strip } of entries) {
      this.items.push({
        id: nextLocalId++,
        file,
        name: file.name,
        relativePath: relativePath || '',
        strip: !!strip,
        patches: [],
        locationRemoved: false,
        size: file.size,
        status: 'queued',
        doneBytes: 0,
        bytes: 0,
        speed: 0,
        samples: [],
        error: null,
        serverId: null,
        chunkSize: 0,
        chunkCount: 0,
        pending: [],
        inflight: new Map(),
        waiting: new Set(),
        retries: new Map(),
        hashes: [],
        sha256: null,
        savedAs: null,
        startedAt: 0,
        finishedAt: 0,
      });
    }
    this.#emit();
    this.pump();
  }

  pause(id) {
    const it = this.#get(id);
    if (!it || !(ACTIVE.has(it.status) || it.status === 'queued')) return;
    const wasStarted = it.status !== 'queued';
    if (it.status === 'preparing') it.needsReinit = true; // init/resume-check was interrupted
    it.status = 'paused';
    this.#abortInflight(it);
    it.speed = 0;
    if (wasStarted && it.serverId) api('POST', `/api/uploads/${it.serverId}/pause`, { paused: true }).catch(() => {});
    this.#emit();
    this.pump();
  }

  resume(id) {
    const it = this.#get(id);
    if (!it || it.status !== 'paused') return;
    if (it.serverId && !it.needsReinit) {
      it.status = 'uploading';
      api('POST', `/api/uploads/${it.serverId}/pause`, { paused: false }).catch(() => {});
      if (!it.pending.length && !it.inflight.size && !it.waiting.size) this.#finish(it);
    } else {
      this.#reset(it);
    }
    this.#emit();
    this.pump();
  }

  retry(id) {
    const it = this.#get(id);
    if (!it || !['error', 'paused'].includes(it.status)) return;
    this.#reset(it);
    this.#emit();
    this.pump();
  }

  cancel(id) {
    const it = this.#get(id);
    if (!it || ['done', 'cancelled'].includes(it.status)) return;
    const serverId = it.serverId;
    it.status = 'cancelled';
    this.#abortInflight(it);
    if (serverId) api('DELETE', `/api/uploads/${serverId}`).catch(() => {});
    this.#emit();
    this.pump();
  }

  remove(id) {
    const it = this.#get(id);
    if (!it) return;
    if (!['done', 'cancelled', 'error'].includes(it.status)) this.cancel(id);
    this.items = this.items.filter((x) => x.id !== id);
    this.#emit();
  }

  clearFinished() {
    this.items = this.items.filter((x) => !['done', 'cancelled'].includes(x.status));
    this.#emit();
  }

  /** Called when the PC reports the whole-file checksum (via the event stream). */
  markVerified(serverId, sha256Hex, savedAs) {
    const it = this.items.find((x) => x.serverId === serverId);
    if (!it || it.status === 'done') return;
    it.status = 'done';
    it.sha256 = sha256Hex;
    it.savedAs = savedAs || it.savedAs;
    it.finishedAt = Date.now();
    this.#emit();
  }

  markCancelledByPc(serverId) {
    const it = this.items.find((x) => x.serverId === serverId);
    if (!it || ['done', 'cancelled'].includes(it.status)) return;
    it.status = 'cancelled';
    it.error = 'Cancelled on the PC';
    this.#abortInflight(it);
    this.#emit();
  }

  /** Session gone: stop everything but keep the File objects so the user can resume after re-pairing. */
  suspendAll(reason) {
    for (const it of this.items) {
      if (ACTIVE.has(it.status) || it.status === 'queued') {
        it.status = 'paused';
        it.error = reason;
        it.needsReinit = true;
        this.#abortInflight(it);
      }
    }
    this.#emit();
  }

  get busy() {
    return this.items.some((x) => ACTIVE.has(x.status) || x.status === 'queued');
  }

  // ---------- scheduler ----------

  pump() {
    const cfg = this.getConfig();
    let active = this.items.filter((x) => ACTIVE.has(x.status)).length;
    for (const it of this.items) {
      if (active >= MAX_ACTIVE_FILES) break;
      if (it.status === 'queued') {
        this.#prepare(it);
        active++;
      }
    }
    let inflight = this.items.reduce((n, x) => n + x.inflight.size, 0);
    while (inflight < cfg.parallelStreams) {
      const it = this.items.find((x) => x.status === 'uploading' && x.pending.length > 0);
      if (!it) break;
      this.#sendChunk(it, it.pending.shift());
      inflight++;
    }
  }

  #get(id) {
    return this.items.find((x) => x.id === id);
  }

  #reset(it) {
    this.#abortInflight(it);
    Object.assign(it, {
      status: 'queued',
      error: null,
      serverId: null,
      needsReinit: false,
      pending: [],
      hashes: [],
      doneBytes: 0,
      bytes: 0,
      speed: 0,
      samples: [],
    });
    it.waiting.clear();
    it.retries.clear();
  }

  #abortInflight(it) {
    for (const [index, slot] of it.inflight) {
      it.pending.unshift(index);
      slot.xhr?.abort();
    }
    it.inflight.clear();
  }

  #chunkRange(it, index) {
    const start = index * it.chunkSize;
    return [start, Math.min(it.size, start + it.chunkSize)];
  }

  /** Bytes of one chunk as sent: with GPS data blanked when the user asked for it. */
  async #chunkBytes(it, index) {
    const [start, end] = this.#chunkRange(it, index);
    const buf = await it.file.slice(start, end).arrayBuffer();
    if (it.patches.length) zeroRanges(new Uint8Array(buf), start, it.patches);
    return buf;
  }

  async #prepare(it) {
    it.status = 'preparing';
    it.error = null;
    this.#emit();
    try {
      const init = await api('POST', '/api/uploads', {
        name: it.name,
        size: it.size,
        lastModified: it.file.lastModified,
        relativePath: it.relativePath,
        mime: it.file.type || '',
      });
      if (it.status !== 'preparing') return;
      it.serverId = init.id;
      it.chunkSize = init.chunkSize;
      it.chunkCount = init.chunkCount;
      it.hashes = new Array(init.chunkCount);
      it.doneBytes = 0;
      it.patches = it.strip && isJpegName(it.name, it.file.type) ? findJpegGpsRanges(new Uint8Array(await it.file.slice(0, SCAN_BYTES).arrayBuffer())) : [];
      it.locationRemoved = it.patches.length > 0;
      if (it.status !== 'preparing') return;
      const pending = [];
      // Resume: the PC already holds some chunks. Hash ours locally and skip the ones that match.
      for (let i = 0; i < init.chunkCount; i++) {
        const known = init.received?.[i];
        if (known) {
          const [s, e] = this.#chunkRange(it, i);
          const digest = await sha256(await this.#chunkBytes(it, i));
          if (it.status !== 'preparing') return;
          if (toHex(digest) === known) {
            it.hashes[i] = digest;
            it.doneBytes += e - s;
            continue;
          }
        }
        pending.push(i);
      }
      it.pending = pending;
      it.bytes = it.doneBytes;
      it.status = 'uploading';
      it.startedAt = it.startedAt || Date.now();
      it.samples = [{ t: Date.now(), b: it.bytes }];
      if (pending.length === 0) this.#finish(it);
    } catch (err) {
      this.#handleFatal(it, err);
    }
    this.#emit();
    this.pump();
  }

  async #sendChunk(it, index) {
    const slot = { xhr: null, loaded: 0 };
    it.inflight.set(index, slot);
    const [start, end] = this.#chunkRange(it, index);
    try {
      const buf = await this.#chunkBytes(it, index);
      const digest = await sha256(buf);
      if (it.inflight.get(index) !== slot) return; // paused/cancelled while hashing
      it.hashes[index] = digest;
      await this.#put(it, index, buf, toHex(digest), slot);
      if (it.inflight.get(index) !== slot) return;
      it.inflight.delete(index);
      it.retries.delete(index);
      it.doneBytes += end - start;
      this.#progress(it);
      if (it.status === 'uploading' && !it.pending.length && !it.inflight.size && !it.waiting.size) this.#finish(it);
    } catch (err) {
      if (it.inflight.get(index) !== slot) return; // aborted on purpose: index already re-queued
      it.inflight.delete(index);
      this.#progress(it);
      if (err.status === 401) {
        this.onSessionLost();
      } else if (err.status === 410) {
        it.status = err.body?.cancelledBy === 'pc' ? 'cancelled' : 'error';
        it.error = err.body?.cancelledBy === 'pc' ? 'Cancelled on the PC' : err.message;
        this.#abortInflight(it);
      } else if (it.status === 'uploading') {
        const n = (it.retries.get(index) || 0) + 1;
        it.retries.set(index, n);
        if (n > MAX_RETRIES) {
          it.pending.unshift(index);
          this.#handleFatal(it, err);
        } else {
          it.waiting.add(index);
          setTimeout(() => {
            it.waiting.delete(index);
            if (it.status === 'uploading' || it.status === 'paused') it.pending.unshift(index);
            this.pump();
          }, Math.min(8000, 250 * 2 ** n));
        }
      }
    }
    this.#emit();
    this.pump();
  }

  #put(it, index, buf, hex, slot) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      slot.xhr = xhr;
      xhr.open('PUT', `/api/uploads/${it.serverId}/chunks/${index}`);
      xhr.setRequestHeader('X-EthanShare', '1');
      xhr.setRequestHeader('X-Chunk-Sha256', hex);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => {
        slot.loaded = e.loaded;
        this.#progress(it);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) return resolve();
        let body = null;
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          // non-JSON error
        }
        reject(new ApiError(xhr.status, body));
      };
      xhr.onerror = () => reject(new ApiError(0, null));
      xhr.onabort = () => reject(Object.assign(new Error('aborted'), { aborted: true }));
      // Send a Blob, not the ArrayBuffer itself: Chromium uploads an ArrayBuffer body about 10x
      // slower (measured ~22 MiB/s vs ~220 MiB/s on the same machine). Same bytes, same hash.
      xhr.send(new Blob([buf]));
    });
  }

  async #finish(it) {
    it.status = 'finishing';
    this.#emit();
    try {
      const all = new Uint8Array(it.chunkCount * 32);
      for (let i = 0; i < it.chunkCount; i++) {
        if (!it.hashes[i]) {
          it.hashes[i] = await sha256(await this.#chunkBytes(it, i));
        }
        all.set(it.hashes[i], i * 32);
      }
      const root = toHex(await sha256(all.buffer));
      const r = await api('POST', `/api/uploads/${it.serverId}/complete`, { root });
      if (it.status !== 'finishing') return;
      it.bytes = it.size;
      it.speed = 0;
      it.savedAs = r.savedAs;
      if (r.status === 'done') this.markVerified(it.serverId, r.sha256, r.savedAs);
      else {
        it.status = 'verifying';
        this.#pollVerified(it);
      }
    } catch (err) {
      if (err.status === 409 && err.code === 'chunks_missing') {
        it.pending.push(...err.body.missing);
        it.status = 'uploading';
      } else if (err.status === 409 && err.code === 'chunks_in_flight') {
        setTimeout(() => this.#finish(it), 500);
      } else {
        this.#handleFatal(it, err);
      }
    }
    this.#emit();
    this.pump();
  }

  /** Fallback in case the event stream misses the "verified" notification. */
  async #pollVerified(it) {
    for (let i = 0; i < 600 && it.status === 'verifying'; i++) {
      await new Promise((r) => setTimeout(r, i < 10 ? 500 : 2000));
      if (it.status !== 'verifying') return;
      try {
        const s = await api('GET', `/api/uploads/${it.serverId}`);
        if (s.status === 'done') this.markVerified(it.serverId, s.sha256, s.savedAs);
        else if (s.status === 'error') {
          it.status = 'error';
          it.error = s.error;
          this.#emit();
        }
      } catch (err) {
        if (err.status === 401) return;
      }
    }
  }

  #handleFatal(it, err) {
    if (err?.status === 401) {
      this.onSessionLost();
      return;
    }
    it.status = 'error';
    it.error = err?.message || 'Upload failed';
    it.speed = 0;
    this.#abortInflight(it);
  }

  #progress(it) {
    let bytes = it.doneBytes;
    for (const s of it.inflight.values()) bytes += s.loaded;
    it.bytes = Math.min(it.size, bytes);
    const now = Date.now();
    it.samples.push({ t: now, b: it.bytes });
    while (it.samples.length > 2 && it.samples[1].t < now - 3000) it.samples.shift();
    const first = it.samples[0];
    const dt = (now - first.t) / 1000;
    if (dt > 0.4) it.speed = Math.max(0, (it.bytes - first.b) / dt);
    this.#emit();
  }

  #emit() {
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.onChange([...this.items]);
    });
  }
}
