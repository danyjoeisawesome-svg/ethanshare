// Chunked, resumable, integrity-checked uploads (phone -> PC).
//
// Protocol (see docs/PROTOCOL.md):
//   init     -> server allocates <receiveDir>/.ethanshare-partial/<id>.part and returns the
//               chunk size plus the SHA-256 of every chunk it already holds (for resume).
//   chunk i  -> body = raw bytes, header X-Chunk-Sha256. Written at offset i*chunkSize while
//               being hashed; rejected (and retried by the phone) if the hash differs.
//   complete -> phone sends root = SHA-256(hash_0 || hash_1 || ... || hash_n-1). The server
//               recomputes it from verified chunk hashes, moves the file into place, then
//               computes the whole-file SHA-256 for the history/receipt.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpError, cleanLabel, hashFile, httpError, randomId, sha256Hex } from './util/common.js';
import { isInside, sanitizeRelativePath } from './util/sanitize.js';

export const PARTIAL_DIR = '.ethanshare-partial';
const STALE_MS = 7 * 24 * 3600 * 1000;
const FINISHED_RETENTION_MS = 10 * 60 * 1000;
const MAX_LIVE_UPLOADS = 5000;
const DISK_MARGIN = 64 * 1024 * 1024;
const HASH_RE = /^[0-9a-f]{64}$/;

const exists = (p) => fsp.access(p).then(() => true, () => false);

export class Uploads extends EventEmitter {
  constructor({ getReceiveDir, getChunkSize, transfers, history, log = console }) {
    super();
    this.getReceiveDir = getReceiveDir;
    this.getChunkSize = getChunkSize;
    this.transfers = transfers;
    this.history = history;
    this.log = log;
    this.uploads = new Map();
    this.reserved = new Set();
  }

  /** Restore unfinished uploads from disk so they can resume after an app restart. */
  async loadPersisted() {
    const dir = path.join(this.getReceiveDir(), PARTIAL_DIR);
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    for (const name of names.filter((n) => n.endsWith('.json'))) {
      const statePath = path.join(dir, name);
      try {
        const s = JSON.parse(await fsp.readFile(statePath, 'utf8'));
        const partPath = path.join(dir, `${s.id}.part`);
        if (!/^[A-Za-z0-9_-]{10,40}$/.test(s.id) || Date.now() - s.updatedAt > STALE_MS || !(await exists(partPath))) {
          await fsp.rm(statePath, { force: true });
          await fsp.rm(partPath, { force: true });
          continue;
        }
        const u = {
          ...s,
          receiveDir: this.getReceiveDir(),
          partPath,
          statePath,
          status: 'uploading',
          inflight: new Map(),
          sessionId: null,
        };
        u.receivedBytes = u.chunks.reduce((sum, h, i) => sum + (h ? this.#chunkLen(u, i) : 0), 0);
        this.uploads.set(u.id, u);
      } catch (err) {
        this.log.warn?.('[uploads] dropping unreadable partial state', name, err.message);
      }
    }
  }

  #chunkLen(u, index) {
    return Math.min(u.chunkSize, u.size - index * u.chunkSize);
  }

  #owned(session, id) {
    const u = typeof id === 'string' ? this.uploads.get(id) : null;
    if (!u || u.deviceId !== session.deviceId) throw httpError(404, 'upload_not_found', 'Unknown upload.');
    return u;
  }

  #view(u, withChunks = false) {
    const view = {
      id: u.id,
      name: u.segments[u.segments.length - 1],
      size: u.size,
      chunkSize: u.chunkSize,
      chunkCount: u.chunkCount,
      receivedBytes: u.receivedBytes,
      status: u.status,
      savedAs: u.savedRel || null,
      sha256: u.sha256 || null,
      cancelledBy: u.cancelledBy || null,
      error: u.error || null,
    };
    if (withChunks) {
      view.received = {};
      u.chunks.forEach((h, i) => {
        if (h) view.received[i] = h;
      });
    }
    return view;
  }

  #track(u, fields = {}) {
    this.transfers.upsert(`up:${u.id}`, {
      direction: 'incoming',
      name: u.segments.join('/'),
      size: u.size,
      bytes: u.receivedBytes,
      sessionId: u.sessionId,
      deviceName: u.deviceName,
      uploadId: u.id,
      ...fields,
    });
  }

  #liveBytes(u) {
    let n = u.receivedBytes;
    for (const c of u.inflight.values()) n += c.bytes;
    return n;
  }

  async #persistNow(u) {
    clearTimeout(u.persistTimer);
    u.persistTimer = null;
    if (u.status !== 'uploading') return;
    const state = {
      id: u.id,
      key: u.key,
      deviceId: u.deviceId,
      deviceName: u.deviceName,
      segments: u.segments,
      size: u.size,
      lastModified: u.lastModified,
      mime: u.mime,
      chunkSize: u.chunkSize,
      chunkCount: u.chunkCount,
      chunks: u.chunks,
      createdAt: u.createdAt,
      updatedAt: Date.now(),
    };
    const tmp = `${u.statePath}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(state));
      await fsp.rename(tmp, u.statePath);
    } catch (err) {
      if (u.status === 'uploading') this.log.warn?.('[uploads] could not persist state', err.message);
    }
  }

  #persistSoon(u) {
    if (u.persistTimer) return;
    u.persistTimer = setTimeout(() => this.#persistNow(u), 1000);
    u.persistTimer.unref?.();
  }

  async init(session, meta) {
    const name = typeof meta?.name === 'string' ? meta.name : '';
    const size = meta?.size;
    if (!name || name.length > 1024) throw httpError(400, 'bad_name', 'Invalid file name.');
    if (!Number.isSafeInteger(size) || size < 0) throw httpError(400, 'bad_size', 'Invalid file size.');
    const lastModified = Number.isFinite(meta.lastModified) && meta.lastModified > 0 ? Math.floor(meta.lastModified) : Date.now();
    const relativePath = typeof meta.relativePath === 'string' && meta.relativePath.length <= 4096 ? meta.relativePath : '';
    const segments = sanitizeRelativePath(relativePath || name, name);
    const key = sha256Hex(JSON.stringify([session.deviceId, segments.join('/'), size, lastModified]));

    // Resume: same device, same file (path + size + mtime) -> same upload.
    for (const u of this.uploads.values()) {
      if (u.key !== key || u.status !== 'uploading') continue;
      if (await exists(u.partPath)) {
        u.sessionId = session.id;
        u.deviceName = session.deviceName;
        this.#track(u, { status: 'active', error: null });
        return this.#view(u, true);
      }
      this.#discard(u);
    }

    let live = 0;
    for (const u of this.uploads.values()) if (u.status === 'uploading') live++;
    if (live >= MAX_LIVE_UPLOADS) throw httpError(429, 'too_many_uploads', 'Too many unfinished uploads.');

    const receiveDir = this.getReceiveDir();
    const partialDir = path.join(receiveDir, PARTIAL_DIR);
    await fsp.mkdir(partialDir, { recursive: true });
    try {
      const st = await fsp.statfs(receiveDir);
      const free = Number(st.bavail) * Number(st.bsize);
      if (free < size + DISK_MARGIN) {
        throw httpError(507, 'insufficient_storage', `Not enough free space on the PC (${Math.floor(free / 1048576)} MB free).`);
      }
    } catch (err) {
      if (err instanceof HttpError) throw err; // statfs unsupported: carry on
    }

    const chunkSize = this.getChunkSize();
    const chunkCount = Math.ceil(size / chunkSize);
    const id = randomId(16);
    const u = {
      id,
      key,
      deviceId: session.deviceId,
      sessionId: session.id,
      deviceName: session.deviceName,
      segments,
      size,
      lastModified,
      mime: cleanLabel(meta.mime, 200, 'application/octet-stream'),
      chunkSize,
      chunkCount,
      chunks: new Array(chunkCount).fill(null),
      receivedBytes: 0,
      receiveDir,
      partPath: path.join(partialDir, `${id}.part`),
      statePath: path.join(partialDir, `${id}.json`),
      status: 'uploading',
      createdAt: Date.now(),
      inflight: new Map(),
    };
    await fsp.writeFile(u.partPath, '');
    this.uploads.set(id, u);
    await this.#persistNow(u);
    this.#track(u, { status: 'active', startedAt: Date.now() });
    return this.#view(u, true);
  }

  status(session, id) {
    return this.#view(this.#owned(session, id));
  }

  setPaused(session, id, paused) {
    const u = this.#owned(session, id);
    if (u.status !== 'uploading') return this.#view(u);
    if (paused) this.transfers.finish(`up:${u.id}`, 'paused');
    else this.#track(u, { status: 'active' });
    return this.#view(u);
  }

  async writeChunk(session, id, index, expectedHash, req) {
    const u = this.#owned(session, id);
    if (u.status === 'cancelled') throw httpError(410, 'upload_cancelled', 'This upload was cancelled.', { cancelledBy: u.cancelledBy });
    if (u.status !== 'uploading') throw httpError(409, 'upload_not_active', 'This upload is no longer accepting data.');
    if (!Number.isInteger(index) || index < 0 || index >= u.chunkCount) throw httpError(400, 'bad_chunk_index', 'Invalid chunk index.');
    if (!HASH_RE.test(expectedHash || '')) throw httpError(400, 'bad_chunk_hash', 'Missing or malformed X-Chunk-Sha256 header.');
    const start = index * u.chunkSize;
    const len = this.#chunkLen(u, index);
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) !== len) throw httpError(400, 'bad_chunk_length', `Chunk ${index} must be ${len} bytes.`);
    if (u.inflight.has(index)) throw httpError(409, 'chunk_in_progress', 'This chunk is already being received.');

    // Invalidate any previous copy first: a failed overwrite must never look valid.
    if (u.chunks[index]) {
      u.chunks[index] = null;
      u.receivedBytes -= len;
    }
    u.sessionId = session.id;
    const slot = { bytes: 0, req };
    u.inflight.set(index, slot);
    const transferId = `up:${u.id}`;
    if (!this.transfers.get(transferId)) this.#track(u, { status: 'active' });

    const hash = crypto.createHash('sha256');
    const transfers = this.transfers;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        slot.bytes += chunk.length;
        if (slot.bytes > len) return cb(httpError(413, 'chunk_too_large', `Chunk ${index} exceeds ${len} bytes.`));
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    counter.on('data', () => transfers.progress(transferId, this.#liveBytes(u)));

    try {
      const ws = fs.createWriteStream(u.partPath, { flags: 'r+', start, highWaterMark: 1 << 20 });
      await pipeline(req, counter, ws);
      if (u.status !== 'uploading') throw httpError(410, 'upload_cancelled', 'This upload was cancelled.', { cancelledBy: u.cancelledBy });
      if (slot.bytes !== len) throw httpError(400, 'incomplete_chunk', `Chunk ${index} was truncated.`);
      const digest = hash.digest('hex');
      if (digest !== expectedHash) {
        throw httpError(422, 'chunk_hash_mismatch', `Chunk ${index} failed its SHA-256 check and will be re-sent.`);
      }
      u.chunks[index] = digest;
      u.receivedBytes += len;
      this.#persistSoon(u);
      return { index, receivedBytes: u.receivedBytes };
    } catch (err) {
      if (err.code === 'ENOENT') {
        u.status = 'error';
        u.error = 'The partial file disappeared from the PC.';
        throw httpError(410, 'upload_gone', u.error);
      }
      throw err instanceof HttpError ? err : httpError(400, 'chunk_aborted', 'Chunk transfer was interrupted.');
    } finally {
      u.inflight.delete(index);
      if (this.transfers.get(transferId)) this.transfers.progress(transferId, this.#liveBytes(u));
    }
  }

  async complete(session, id, root) {
    const u = this.#owned(session, id);
    if (['finalizing', 'verifying', 'done'].includes(u.status)) return this.#view(u);
    if (u.status === 'cancelled') throw httpError(410, 'upload_cancelled', 'This upload was cancelled.', { cancelledBy: u.cancelledBy });
    if (u.status !== 'uploading') throw httpError(409, 'upload_not_active', 'This upload is no longer active.');
    if (u.inflight.size) throw httpError(409, 'chunks_in_flight', 'Some chunks are still being received.');
    const missing = [];
    u.chunks.forEach((h, i) => {
      if (!h && missing.length < 100) missing.push(i);
    });
    if (missing.length) throw httpError(409, 'chunks_missing', 'Some chunks have not been received.', { missing });
    const expectedRoot = sha256Hex(Buffer.concat(u.chunks.map((h) => Buffer.from(h, 'hex'))));
    if (root !== expectedRoot) throw httpError(422, 'manifest_mismatch', 'File checksum manifest does not match.');

    u.status = 'finalizing';
    clearTimeout(u.persistTimer);
    let finalPath;
    try {
      const st = await fsp.stat(u.partPath);
      if (st.size > u.size) await fsp.truncate(u.partPath, u.size);
      finalPath = await this.#reserveFinalPath(u);
      await fsp.rename(u.partPath, finalPath);
    } catch (err) {
      u.status = 'uploading';
      if (finalPath) this.reserved.delete(finalPath);
      this.log.error?.('[uploads] finalize failed', err);
      throw httpError(500, 'finalize_failed', `Could not save the file on the PC: ${err.message}`);
    }
    this.reserved.delete(finalPath);
    await fsp.rm(u.statePath, { force: true });
    await fsp.utimes(finalPath, new Date(), new Date(u.lastModified)).catch(() => {});
    u.savedPath = finalPath;
    u.savedRel = path.relative(u.receiveDir, finalPath).split(path.sep).join('/');
    u.status = 'verifying';
    u.finishedAt = Date.now();
    this.#track(u, { status: 'verifying', bytes: u.size, name: u.savedRel });
    this.#verifyInBackground(u);
    return this.#view(u);
  }

  async #reserveFinalPath(u) {
    const dir = path.join(u.receiveDir, ...u.segments.slice(0, -1));
    const name = u.segments[u.segments.length - 1];
    if (dir !== u.receiveDir && !isInside(u.receiveDir, dir)) throw new Error('Refusing to write outside the receive folder');
    await fsp.mkdir(dir, { recursive: true });
    const ext = path.extname(name);
    const base = name.slice(0, name.length - ext.length);
    for (let i = 0; i < 100_000; i++) {
      const candidate = path.join(dir, i === 0 ? name : `${base} (${i})${ext}`);
      if (this.reserved.has(candidate) || (await exists(candidate))) continue;
      this.reserved.add(candidate);
      return candidate;
    }
    throw new Error('Could not find a free file name');
  }

  async #verifyInBackground(u) {
    try {
      u.sha256 = await hashFile(u.savedPath);
      u.status = 'done';
      this.transfers.finish(`up:${u.id}`, 'done', { sha256: u.sha256 });
      this.history.add({
        direction: 'incoming',
        name: u.segments[u.segments.length - 1],
        displayPath: u.savedRel,
        path: u.savedPath,
        size: u.size,
        deviceName: u.deviceName,
        startedAt: u.createdAt,
        durationMs: u.finishedAt - u.createdAt,
        sha256: u.sha256,
      });
      this.emit('completed', u);
    } catch (err) {
      u.status = 'error';
      u.error = `Saved, but verification failed: ${err.message}`;
      this.transfers.finish(`up:${u.id}`, 'error', { error: u.error });
    }
  }

  /** Cancel from either side. by = 'phone' | 'pc'. */
  async cancel(id, by) {
    const u = this.uploads.get(id);
    if (!u || u.status !== 'uploading') return false;
    u.status = 'cancelled';
    u.cancelledBy = by;
    u.finishedAt = Date.now();
    clearTimeout(u.persistTimer);
    for (const slot of u.inflight.values()) slot.req.destroy();
    await fsp.rm(u.partPath, { force: true }).catch(() => {});
    await fsp.rm(u.statePath, { force: true }).catch(() => {});
    this.transfers.finish(`up:${u.id}`, 'cancelled');
    this.emit('cancelled', u, by);
    return true;
  }

  async cancelOwned(session, id) {
    this.#owned(session, id);
    await this.cancel(id, 'phone');
  }

  #discard(u) {
    this.uploads.delete(u.id);
    fsp.rm(u.partPath, { force: true }).catch(() => {});
    fsp.rm(u.statePath, { force: true }).catch(() => {});
  }

  sweep() {
    const now = Date.now();
    for (const u of this.uploads.values()) {
      if (['done', 'cancelled', 'error'].includes(u.status) && now - (u.finishedAt || u.createdAt) > FINISHED_RETENTION_MS) {
        this.uploads.delete(u.id);
      }
    }
  }

  async flush() {
    await Promise.all([...this.uploads.values()].map((u) => this.#persistNow(u)));
  }
}
