// PC -> phone downloads: HTTP Range (so the phone's download manager can pause/resume),
// streaming ZIP for folders / "download all", and safe inline previews for media.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Transform, pipeline as pipeStreams } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipArchive } from 'archiver';
import { httpError } from '../util/common.js';
import { previewKind } from '../util/mime.js';
import { readGpsRanges, walkFiles } from '../shared.js';
import { zeroRanges } from '../util/exif.js';

/** Parse a single "bytes=" range. Returns null (send whole file), 'unsatisfiable', or {start,end}. */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null; // multi-range or garbage: serve the full entity (allowed by RFC 9110)
  const [, s, e] = m;
  if (s === '' && e === '') return null;
  if (s === '') {
    const suffix = Number(e);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(s);
  const end = e === '' ? size - 1 : Math.min(Number(e), size - 1);
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

function rfc5987(value) {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function contentDisposition(type, name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${rfc5987(name)}`;
}

/** A pass-through stream that reports how many bytes went by. */
function meter(onBytes) {
  let sent = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      sent += chunk.length;
      onBytes(sent);
      cb(null, chunk);
    },
  });
}

/** Blanks GPS bytes (see util/exif.js) in a stream that starts at file offset `start`. */
function zeroer(patches, start) {
  let pos = start;
  return new Transform({
    transform(chunk, _enc, cb) {
      zeroRanges(chunk, pos, patches);
      pos += chunk.length;
      cb(null, chunk);
    },
  });
}

// User files are served with a locked-down CSP so that even an HTML/SVG file opened
// directly can never run script in the app's origin.
const FILE_CSP = "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";

export async function sendSharedFile(req, res, ctx) {
  const { item, session, transfers, history, inline, shared } = ctx;
  let st;
  try {
    st = await fsp.stat(item.path);
  } catch {
    throw httpError(404, 'file_missing', 'This file is no longer available on the PC.');
  }
  if (!st.isFile()) throw httpError(404, 'file_missing', 'This file is no longer available on the PC.');
  const size = st.size;
  const patches = shared ? await shared.patchesFor(item) : [];
  const etag = `"${size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}${patches.length ? '-z' : ''}"`;
  let range = parseRange(req.headers.range, size);
  const ifRange = req.headers['if-range'];
  if (range && ifRange && ifRange !== etag) range = null;
  if (range === 'unsatisfiable') {
    res.status(416).set('Content-Range', `bytes */${size}`).end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  // Inline display is only allowed for media types browsers render safely.
  const isPreview = !!(inline && previewKind(item.mime));

  res.status(range ? 206 : 200);
  res.set({
    'Content-Type': isPreview ? item.mime : item.mime === 'text/html' ? 'application/octet-stream' : item.mime,
    'Content-Length': String(size === 0 ? 0 : end - start + 1),
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Last-Modified': new Date(st.mtimeMs).toUTCString(),
    'Content-Disposition': contentDisposition(isPreview ? 'inline' : 'attachment', item.name),
    'Content-Security-Policy': FILE_CSP,
    'Cache-Control': 'private, no-store',
  });
  if (range) res.set('Content-Range', `bytes ${start}-${end}/${size}`);
  const digest = shared ? shared.digestFor(item) : item.sha256;
  if (!range && digest) res.set('Repr-Digest', `sha-256=:${Buffer.from(digest, 'hex').toString('base64')}:`);
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    if (size === 0 && !isPreview && req.method !== 'HEAD') recordDownload(ctx, size);
    return;
  }

  // Previews (thumbnails, video scrubbing) are not "transfers"; only attachments are tracked.
  const tid = `dl:${session.handle}:${item.id}`;
  if (!isPreview) {
    transfers.upsert(tid, {
      direction: 'outgoing',
      name: item.name,
      size,
      bytes: start,
      status: 'active',
      sessionId: session.id,
      deviceName: session.deviceName,
      itemId: item.id,
      abort: () => res.destroy(),
    });
  }
  const rs = fs.createReadStream(item.path, { start, end, highWaterMark: 1 << 20 });
  try {
    const stages = [rs];
    if (patches.length) stages.push(zeroer(patches, start));
    if (!isPreview) stages.push(meter((n) => transfers.progress(tid, start + n)));
    await pipeline(...stages, res);
  } catch {
    if (!isPreview) transfers.finish(tid, 'interrupted');
    return;
  }
  if (!isPreview) {
    if (end === size - 1) {
      transfers.finish(tid, 'done', { bytes: size });
      recordDownload(ctx, size);
    } else {
      transfers.finish(tid, 'interrupted');
    }
  }
}

function recordDownload({ item, session, history, transfers }, size) {
  const t = transfers.get(`dl:${session.handle}:${item.id}`);
  history.add({
    direction: 'outgoing',
    name: item.name,
    displayPath: item.name,
    path: item.path,
    size,
    deviceName: session.deviceName,
    startedAt: t?.startedAt || Date.now(),
    durationMs: t ? Date.now() - t.startedAt : 0,
    sha256: item.sha256 || null,
  });
}

/** Stream a ZIP (STORE, no compression: fastest, and media is already compressed). */
export async function sendZip(req, res, ctx) {
  const { items, session, transfers, history, zipName, shared } = ctx;
  const strip = !!shared?.getStripLocation();
  const entries = [];
  const used = new Set();
  const uniqueName = (name) => {
    let candidate = name;
    for (let i = 1; used.has(candidate.toLowerCase()); i++) {
      const dot = name.lastIndexOf('.');
      candidate = dot > 0 ? `${name.slice(0, dot)} (${i})${name.slice(dot)}` : `${name} (${i})`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  };
  let total = 0;
  for (const item of items) {
    if (item.kind === 'file') {
      entries.push({ abs: item.path, name: uniqueName(item.name), date: new Date(item.mtimeMs), patches: shared ? await shared.patchesFor(item) : [] });
      total += item.size;
    } else {
      const root = uniqueName(item.name);
      await walkFiles(item.path, async (abs, rel, st) => {
        entries.push({ abs, name: `${root}/${rel}`, date: st.mtime, patches: strip ? await readGpsRanges(abs) : [] });
        total += st.size;
      });
    }
  }
  if (entries.length === 0) throw httpError(404, 'nothing_to_zip', 'There are no files to download.');

  res.status(200).set({
    'Content-Type': 'application/zip',
    'Content-Disposition': contentDisposition('attachment', zipName),
    'Content-Security-Policy': FILE_CSP,
    'Cache-Control': 'private, no-store',
  });
  const tid = `zip:${session.handle}:${Date.now().toString(36)}`;
  const startedAt = Date.now();
  transfers.upsert(tid, {
    direction: 'outgoing',
    name: zipName,
    size: total,
    bytes: 0,
    status: 'active',
    sessionId: session.id,
    deviceName: session.deviceName,
    abort: () => res.destroy(),
  });
  const archive = new ZipArchive({ store: true, forceZip64: total > 0xfffff000 });
  archive.on('warning', () => {});
  for (const e of entries) {
    if (e.patches.length) archive.append(pipeStreams(fs.createReadStream(e.abs), zeroer(e.patches, 0), () => {}), { name: e.name, date: e.date });
    else archive.file(e.abs, { name: e.name });
  }
  archive.finalize();
  let sent = 0;
  try {
    await pipeline(
      archive,
      meter((n) => {
        sent = n;
        transfers.progress(tid, Math.min(n, total));
      }),
      res,
    );
  } catch {
    archive.abort();
    transfers.finish(tid, 'interrupted');
    return;
  }
  transfers.finish(tid, 'done', { bytes: total });
  history.add({
    direction: 'outgoing',
    name: zipName,
    displayPath: `${zipName} (${entries.length} files)`,
    path: null,
    size: sent,
    deviceName: session.deviceName,
    startedAt,
    durationMs: Date.now() - startedAt,
    sha256: null,
  });
}
