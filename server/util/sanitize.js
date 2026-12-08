// Turn untrusted, client-supplied names/paths into safe path segments.
// Rules: no traversal ("..", "."), no absolute paths/drive letters, no characters that are
// illegal on Windows/macOS/Linux, no Windows reserved device names, bounded length and depth.
import path from 'node:path';

const ILLEGAL = /[\u0000-\u001f\u007f<>:"/\\|?*]/g;
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;
const MAX_SEGMENT_BYTES = 200;
const MAX_DEPTH = 32;

function truncateBytes(str, maxBytes) {
  let out = '';
  let bytes = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

export function sanitizeSegment(segment) {
  let s = String(segment ?? '').normalize('NFC').replace(ILLEGAL, '_');
  s = s.replace(/[. ]+$/g, '').trim(); // Windows strips trailing dots/spaces
  if (s === '' || /^\.+$/.test(s)) return null;
  if (WIN_RESERVED.test(s)) s = `_${s}`;
  if (Buffer.byteLength(s) > MAX_SEGMENT_BYTES) {
    let ext = path.extname(s);
    if (Buffer.byteLength(ext) > 24) ext = '';
    s = truncateBytes(s.slice(0, s.length - ext.length), MAX_SEGMENT_BYTES - Buffer.byteLength(ext)) + ext;
  }
  return s;
}

/**
 * Split a client relative path ("Album/2024/IMG_1.jpg") into safe segments.
 * The last segment is the file name. Traversal segments are dropped, never resolved.
 */
export function sanitizeRelativePath(relativePath, fallbackName = 'file') {
  const parts = String(relativePath ?? '')
    .split(/[\\/]+/)
    .map(sanitizeSegment)
    .filter(Boolean);
  if (parts.length === 0) {
    const name = sanitizeSegment(fallbackName) || 'file';
    return [name];
  }
  // Keep the file name and at most MAX_DEPTH-1 directories closest to it.
  return parts.slice(-MAX_DEPTH);
}

/** True when `child` resolves to a location inside `parent`. */
export function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
