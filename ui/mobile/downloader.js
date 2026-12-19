// In-page downloads (PC -> phone).
//
// The page fetches files itself instead of handing the URL to the browser's download manager.
// The page's own connection already trusts the PC's certificate, but a separate downloader
// (DuckDuckGo, Edge, an app's built-in browser) checks it again and rejects it. Bytes stream
// into the browser's private file storage (OPFS) when available, so size is limited only by free
// space: written in place by a Worker (opfs-writer.js) where the browser allows it, otherwise
// through createWritable(). Without OPFS they go into memory. Dropped connections resume with
// HTTP Range requests. When the file is complete it is saved through a local blob: URL, which
// needs no network access.
import { clientLog } from './api.js';

const MAX_RETRIES = 8;
const SMALL = 16 * 1024 * 1024; // below this, memory is simpler and faster than OPFS
const MEMORY_LIMIT = 512 * 1024 * 1024; // above this without OPFS, fall back to the browser's downloader
const KEEP_MS = 10 * 60 * 1000; // how long a finished copy stays available for "Save again"
const STALE_MS = 60 * 60 * 1000; // leftovers from earlier visits older than this are deleted
const DIR = 'ethanshare-downloads';
const BUSY = new Set(['starting', 'downloading', 'retrying', 'saving']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fatal = (message, status) => Object.assign(new Error(message), { fatal: true, status });

async function tempDir() {
  try {
    if (!navigator.storage?.getDirectory || !window.FileSystemFileHandle?.prototype?.createWritable) return null;
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(DIR, { create: true });
  } catch {
    return null; // unsupported, or blocked on this origin
  }
}

/** Delete temporary copies left over from earlier visits. */
export async function cleanupTemp() {
  const dir = await tempDir();
  if (!dir) return;
  try {
    for await (const [name, handle] of dir.entries()) {
      try {
        const file = handle.kind === 'file' ? await handle.getFile() : null;
        if (!file || Date.now() - file.lastModified > STALE_MS) await dir.removeEntry(name, { recursive: true });
      } catch {
        // in use by another tab
      }
    }
  } catch {
    // listing unsupported
  }
}

const BATCH = 1024 * 1024; // bytes handed to the storage worker per message
const MAX_INFLIGHT = 4; // batches the worker may be behind before the download waits for it
const WORKER_OPEN_MS = 5000; // a worker that hasn't opened its file by then is given up on

/**
 * OPFS file written by a Worker through a synchronous access handle (opfs-writer.js): in-place
 * writes, faster than createWritable for big files. Bytes are batched into 1 MiB messages and
 * the worker may fall a few batches behind; a full disk or other write error still reaches the
 * download loop on its next write(). Returns null when the browser can't do this.
 */
async function workerStore(dir, name) {
  let worker;
  try {
    worker = new Worker(new URL('./opfs-writer.js', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  let seq = 0;
  let dead = false; // after terminate() or a crash: nothing will ever answer again
  const waiting = new Map();
  const failAll = (err) => {
    dead = true;
    for (const w of waiting.values()) w.reject(err);
    waiting.clear();
  };
  worker.onmessage = ({ data }) => {
    const w = waiting.get(data.id);
    if (!w) return;
    waiting.delete(data.id);
    if (data.ok) w.resolve();
    else w.reject(Object.assign(new Error(data.message), { name: data.name }));
  };
  worker.onerror = (e) => {
    e.preventDefault?.();
    failAll(new Error(e.message || 'The storage worker stopped'));
  };
  const call = (op, extra = {}, transfer = []) =>
    new Promise((resolve, reject) => {
      if (dead) return reject(new Error('The storage worker stopped'));
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, op, ...extra }, transfer);
    });
  try {
    let timer;
    await Promise.race([
      call('open', { dir: DIR, name }),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), WORKER_OPEN_MS))),
    ]).finally(() => clearTimeout(timer));
  } catch {
    worker.terminate();
    await dir.removeEntry(name).catch(() => {});
    return null;
  }

  let batch = new Uint8Array(BATCH);
  let filled = 0;
  // Up to MAX_INFLIGHT batches may be on their way to the worker while the network keeps reading;
  // the worker writes them strictly in order. A failed write is thrown from the next write().
  let inflight = [];
  let failed = null;
  const send = () => {
    if (!filled) return;
    const data = filled === BATCH ? batch.buffer : batch.slice(0, filled).buffer;
    batch = new Uint8Array(BATCH);
    filled = 0;
    const p = call('write', { data }, [data]);
    p.catch((err) => {
      failed ??= err;
    });
    inflight.push(p);
  };
  const drain = async (max) => {
    while (inflight.length > max) await inflight.shift();
  };
  const stop = async () => {
    inflight = [];
    await call('abort').catch(() => {});
    worker.terminate();
    failAll(new Error('stopped'));
  };
  return {
    kind: 'disk',
    async write(chunk) {
      if (failed) throw failed;
      let off = 0;
      while (off < chunk.length) {
        const n = Math.min(chunk.length - off, BATCH - filled);
        batch.set(chunk.subarray(off, off + n), filled);
        filled += n;
        off += n;
        if (filled === BATCH) {
          send();
          await drain(MAX_INFLIGHT);
        }
      }
    },
    async reset() {
      filled = 0;
      await drain(0);
      await call('reset');
    },
    async finish(type) {
      send();
      await drain(0);
      await call('close');
      worker.terminate();
      failAll(new Error('finished'));
      const file = await (await dir.getFileHandle(name)).getFile();
      return file.slice(0, file.size, type);
    },
    async discard() {
      filled = 0;
      await stop();
      await dir.removeEntry(name).catch(() => {});
    },
    release: () => dir.removeEntry(name).catch(() => {}),
  };
}

/** Where the bytes go while downloading: a private OPFS file, or memory. null = too big for memory. */
async function openStore(size) {
  const dir = size > SMALL ? await tempDir() : null;
  if (dir) {
    const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const fast = await workerStore(dir, name);
    if (fast) return fast;
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    return {
      kind: 'disk',
      write: (chunk) => writable.write(chunk),
      reset: () => writable.truncate(0),
      async finish(type) {
        await writable.close();
        const file = await handle.getFile();
        return file.slice(0, file.size, type);
      },
      async discard() {
        await writable.abort().catch(() => {});
        await dir.removeEntry(name).catch(() => {});
      },
      release: () => dir.removeEntry(name).catch(() => {}),
    };
  }
  if (size > MEMORY_LIMIT) return null;
  let parts = [];
  return {
    kind: 'memory',
    write: (chunk) => {
      parts.push(chunk);
    },
    reset: () => {
      parts = [];
    },
    finish: (type) => new Blob(parts, { type }),
    discard: async () => {
      parts = [];
    },
    release: () => {
      parts = [];
    },
  };
}

function fileNameFrom(header) {
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header || '');
  if (star) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      // malformed: fall through
    }
  }
  return /filename="([^"]+)"/i.exec(header || '')?.[1] || null;
}

function saveUrl(href, name) {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export class DownloadManager {
  constructor({ onChange, onSessionLost }) {
    this.onChange = onChange;
    this.onSessionLost = onSessionLost;
    this.items = new Map();
    this.scheduled = false;
  }

  get busy() {
    for (const d of this.items.values()) if (BUSY.has(d.status)) return true;
    return false;
  }

  startItem(item) {
    const folder = item.kind === 'folder';
    this.#start({
      key: item.id,
      url: `/api/shared/${encodeURIComponent(item.id)}/download`,
      name: folder ? `${item.name}.zip` : item.name,
      size: item.size,
      type: folder ? 'application/zip' : item.mime || 'application/octet-stream',
    });
  }

  startAll(items) {
    this.#start({
      key: 'all',
      url: '/api/shared/archive',
      name: 'EthanShare.zip',
      size: items.reduce((n, i) => n + i.size, 0),
      type: 'application/zip',
    });
  }

  pause(key) {
    const d = this.items.get(key);
    if (!d || !['starting', 'downloading', 'retrying'].includes(d.status)) return;
    d.runs++;
    d.status = 'paused';
    d.speed = 0;
    d.ctrl?.abort();
    this.#emit();
  }

  resume(key) {
    const d = this.items.get(key);
    if (!d || d.status !== 'paused') return;
    d.status = 'starting';
    d.retries = 0;
    this.#emit();
    this.#run(d);
  }

  cancel(key) {
    const d = this.items.get(key);
    if (!d) return;
    this.#stop(d);
    this.items.delete(key);
    this.#emit();
  }

  /** Hand the finished file to the browser again (e.g. if it blocked the first automatic save). */
  saveAgain(key) {
    const d = this.items.get(key);
    if (!d) return;
    if (d.status === 'done' && d.blobUrl && Date.now() < d.expiresAt) saveUrl(d.blobUrl, d.name);
    else this.#start(d);
  }

  abortAll() {
    for (const d of this.items.values()) if (BUSY.has(d.status) || d.status === 'paused') this.#stop(d);
  }

  #start({ key, url, name, size, type }) {
    const cur = this.items.get(key);
    if (cur && (BUSY.has(cur.status) || cur.status === 'paused')) return;
    if (cur) this.#release(cur, true);
    const d = { key, url, name, size, type, status: 'starting', received: 0, total: null, speed: 0, samples: [], error: null, retries: 0, runs: 0, etag: null, ctrl: null, store: null, blobUrl: null, expiresAt: 0 };
    this.items.set(key, d);
    this.#emit();
    this.#run(d);
  }

  #stop(d) {
    d.runs++;
    d.status = 'cancelled';
    d.ctrl?.abort();
    this.#release(d, true);
  }

  #release(d, discard = false) {
    clearTimeout(d.releaseTimer);
    if (d.blobUrl) URL.revokeObjectURL(d.blobUrl);
    d.blobUrl = null;
    if (d.store) (discard ? d.store.discard() : d.store.release());
    d.store = null;
  }

  async #run(d) {
    const run = ++d.runs;
    const live = () => run === d.runs;
    try {
      if (!d.store) {
        const store = await openStore(d.size);
        if (!live()) return void store?.discard();
        if (!store) {
          // Too big to hold in memory and this browser has no private file storage.
          d.status = 'native';
          clientLog('download', `${d.name}: no private storage, using the browser's downloader`);
          saveUrl(d.url, d.name);
          this.#emit();
          return;
        }
        d.store = store;
        clientLog('download', `${d.name}: streaming to ${store.kind}`);
      }
      for (;;) {
        d.status = 'downloading';
        d.samples = [{ t: Date.now(), b: d.received }];
        this.#emit();
        try {
          await this.#fetchRest(d);
          break;
        } catch (err) {
          if (!live()) return;
          if (err.fatal || ++d.retries > MAX_RETRIES) throw err;
          d.status = 'retrying';
          d.speed = 0;
          this.#emit();
          clientLog('download-retry', `${d.name} at ${d.received} bytes: ${err.message}`);
          await sleep(Math.min(8000, 500 * 2 ** d.retries));
          if (!live()) return;
        }
      }
      d.status = 'saving';
      this.#emit();
      const blob = await d.store.finish(d.type);
      if (!live()) return;
      d.blobUrl = URL.createObjectURL(blob);
      d.expiresAt = Date.now() + KEEP_MS;
      d.releaseTimer = setTimeout(() => this.#release(d), KEEP_MS);
      d.status = 'done';
      d.speed = 0;
      saveUrl(d.blobUrl, d.name);
    } catch (err) {
      if (!live()) return;
      if (err.status === 401) {
        this.onSessionLost();
        return;
      }
      d.status = 'error';
      d.error = err.message || 'Download failed';
      d.speed = 0;
      clientLog('download-failed', `${d.name}: ${d.error}`);
    }
    this.#emit();
  }

  /** One HTTP request for whatever is still missing. Throws on any interruption. */
  async #fetchRest(d) {
    d.ctrl = new AbortController();
    const headers = {};
    if (d.received > 0) {
      headers.Range = `bytes=${d.received}-`;
      if (d.etag) headers['If-Range'] = d.etag;
    }
    let res;
    try {
      res = await fetch(d.url, { credentials: 'same-origin', cache: 'no-store', headers, signal: d.ctrl.signal });
    } catch {
      throw new Error('Connection lost');
    }
    if ([401, 404, 410].includes(res.status)) {
      const body = await res.json().catch(() => null);
      throw fatal(body?.message || `Download failed (${res.status})`, res.status);
    }
    if (res.status === 416) {
      // The file on the PC changed: start over.
      await d.store.reset();
      d.received = 0;
      d.etag = null;
      throw new Error('The file changed on the PC, restarting');
    }
    if (res.status !== 200 && res.status !== 206) throw new Error(`Download failed (${res.status})`);
    if (res.status === 200 && d.received > 0) {
      // The PC sent the whole file again (it changed, or this download can't resume).
      await d.store.reset();
      d.received = 0;
    }
    d.etag = res.headers.get('etag') || d.etag;
    d.name = fileNameFrom(res.headers.get('content-disposition')) || d.name;
    const range = /\/(\d+)$/.exec(res.headers.get('content-range') || '');
    const length = res.headers.get('content-length');
    if (range) d.total = Number(range[1]);
    else if (res.status === 200 && length != null) d.total = Number(length);

    const reader = res.body.getReader();
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        throw new Error('Connection lost');
      }
      if (chunk.done) break;
      try {
        await d.store.write(chunk.value);
      } catch (err) {
        reader.cancel().catch(() => {});
        throw fatal(err?.name === 'QuotaExceededError' ? 'Not enough free space on this phone.' : `Couldn’t store the file: ${err?.message || err}`);
      }
      d.received += chunk.value.length;
      this.#progress(d);
    }
    if (d.total != null && d.received < d.total) throw new Error('Connection lost');
  }

  #progress(d) {
    const now = Date.now();
    const last = d.samples[d.samples.length - 1];
    if (last && now - last.t < 100) last.b = d.received;
    else d.samples.push({ t: now, b: d.received });
    while (d.samples.length > 2 && d.samples[1].t < now - 3000) d.samples.shift();
    const first = d.samples[0];
    const dt = (now - first.t) / 1000;
    if (dt > 0.4) d.speed = Math.max(0, (d.received - first.b) / dt);
    this.#emit();
  }

  #emit() {
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.onChange(new Map(this.items));
    });
  }
}
