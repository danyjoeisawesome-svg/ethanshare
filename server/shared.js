// The "outbox": files and folders the PC user explicitly shared with connected phones.
// Phones can only ever download items listed here, addressed by random id (never by path).
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { hashFile, randomId } from './util/common.js';
import { SCAN_BYTES, findJpegGpsRanges, isJpegName } from './util/exif.js';
import { mediaKind, mimeFor, previewKind } from './util/mime.js';

/** Recursively list regular files under `root` (symlinks are skipped). */
export async function walkFiles(root, onFile) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let handle;
    try {
      handle = await fsp.opendir(dir);
    } catch {
      continue; // unreadable directory
    }
    for await (const entry of handle) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile()) {
        try {
          const st = await fsp.stat(abs);
          await onFile(abs, path.relative(root, abs).split(path.sep).join('/'), st);
        } catch {
          // vanished or unreadable
        }
      }
    }
  }
}

/** Byte ranges holding GPS data in a JPEG on disk ([] if none, or not a JPEG). */
export async function readGpsRanges(filePath) {
  if (!isJpegName(filePath)) return [];
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(SCAN_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SCAN_BYTES, 0);
    return findJpegGpsRanges(buf.subarray(0, bytesRead));
  } catch {
    return [];
  } finally {
    await fh?.close();
  }
}

export class SharedFiles extends EventEmitter {
  constructor({ log = console, hasThumbnailer = false, getStripLocation = () => false } = {}) {
    super();
    this.getStripLocation = getStripLocation;
    this.items = new Map();
    this.log = log;
    this.hasThumbnailer = hasThumbnailer;
    this.hashQueue = [];
    this.hashing = false;
  }

  async add(paths) {
    const added = [];
    for (const raw of paths || []) {
      if (typeof raw !== 'string' || !raw) continue;
      let abs;
      let st;
      try {
        abs = await fsp.realpath(raw);
        st = await fsp.stat(abs);
      } catch {
        continue;
      }
      if ([...this.items.values()].some((i) => i.path === abs)) continue;
      const base = {
        id: randomId(12),
        name: path.basename(abs) || abs,
        path: abs,
        addedAt: Date.now(),
        mtimeMs: st.mtimeMs,
      };
      if (st.isDirectory()) {
        const item = { ...base, kind: 'folder', size: 0, fileCount: 0, scanning: true, mime: 'inode/directory', hashState: 'n/a' };
        this.items.set(item.id, item);
        added.push(item);
        this.#scanFolder(item);
      } else if (st.isFile()) {
        const mime = mimeFor(abs);
        const item = { ...base, kind: 'file', size: st.size, fileCount: 1, mime, sha256: null, hashState: 'pending' };
        this.items.set(item.id, item);
        added.push(item);
        this.hashQueue.push(item.id);
      }
    }
    if (added.length) {
      this.emit('change');
      this.#pumpHashes();
    }
    return added;
  }

  async #scanFolder(item) {
    let size = 0;
    let count = 0;
    let lastEmit = Date.now();
    await walkFiles(item.path, (_abs, _rel, st) => {
      size += st.size;
      count++;
      if (Date.now() - lastEmit > 500) {
        Object.assign(item, { size, fileCount: count });
        lastEmit = Date.now();
        this.emit('change');
      }
    });
    Object.assign(item, { size, fileCount: count, scanning: false });
    this.emit('change');
  }

  async #pumpHashes() {
    if (this.hashing) return;
    this.hashing = true;
    try {
      while (this.hashQueue.length) {
        const item = this.items.get(this.hashQueue.shift());
        if (!item) continue;
        item.hashState = 'hashing';
        this.emit('change');
        try {
          const strip = this.getStripLocation();
          item.sha256 = await hashFile(item.path, null, await this.patchesFor(item));
          item.hashStrip = strip;
          item.hashState = 'done';
        } catch (err) {
          item.hashState = 'error';
          this.log.warn?.('[shared] hashing failed', item.path, err.message);
        }
        this.emit('change');
      }
    } finally {
      this.hashing = false;
    }
  }

  /** GPS byte ranges to blank when serving this item, under the current setting. */
  async patchesFor(item) {
    if (item.kind !== 'file' || !this.getStripLocation()) return [];
    item.gpsRanges ??= await readGpsRanges(item.path);
    return item.gpsRanges;
  }

  /** SHA-256 of the bytes phones actually receive; null until known for the current setting. */
  digestFor(item) {
    return item.sha256 && item.hashStrip === this.getStripLocation() ? item.sha256 : null;
  }

  /** Re-hash every file (after the location setting changes what phones receive). */
  rehashAll() {
    for (const item of this.items.values()) {
      if (item.kind !== 'file') continue;
      item.sha256 = null;
      item.hashState = 'pending';
      this.hashQueue.push(item.id);
    }
    this.emit('change');
    this.#pumpHashes();
  }

  remove(id) {
    if (this.items.delete(id)) this.emit('change');
  }

  clear() {
    this.items.clear();
    this.hashQueue.length = 0;
    this.emit('change');
  }

  get(id) {
    return typeof id === 'string' ? this.items.get(id) || null : null;
  }

  all() {
    return [...this.items.values()];
  }

  /** What phones see: no local paths. */
  publicList() {
    return this.all().map((i) => {
      const media = i.kind === 'file' ? mediaKind(i.mime) : null;
      const preview = i.kind === 'file' ? previewKind(i.mime) : null;
      return {
        id: i.id,
        name: i.name,
        kind: i.kind,
        size: i.size,
        fileCount: i.fileCount,
        mime: i.mime,
        scanning: !!i.scanning,
        sha256: this.digestFor(i),
        preview,
        thumb: media === 'image' ? (this.hasThumbnailer || preview === 'image') : media === 'video' && this.hasThumbnailer,
        addedAt: i.addedAt,
      };
    });
  }

  /** What the PC UI sees. */
  snapshot() {
    return this.all().map((i) => ({
      id: i.id,
      name: i.name,
      path: i.path,
      kind: i.kind,
      size: i.size,
      fileCount: i.fileCount,
      mime: i.mime,
      scanning: !!i.scanning,
      sha256: i.sha256 || null,
      hashState: i.hashState,
      addedAt: i.addedAt,
    }));
  }
}
