// Remove GPS location from JPEG photos without changing the file size.
//
// findJpegGpsRanges(bytes) reads the start of a JPEG (EXIF always sits there) and returns the byte
// ranges that hold GPS data. zeroRanges() blanks those bytes in any piece of the file. The GPS
// directory is emptied in place, so the rest of EXIF (orientation, date, camera) and the file size
// stay the same. That lets chunked uploads and ranged downloads patch the bytes as they stream.
// Isomorphic: used by the PC server (Node Buffer) and the phone page (Uint8Array).

export const SCAN_BYTES = 256 * 1024;
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

export function isJpegName(name = '', type = '') {
  return /^image\/p?jpe?g$/i.test(type) || /\.(jpe?g|jfif)$/i.test(name);
}

/** Byte ranges [start, end) holding GPS data. [] when there is none or the file isn't a JPEG. */
export function findJpegGpsRanges(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return [];
  const ranges = [];
  let p = 2;
  while (p + 4 <= b.length) {
    if (b[p] !== 0xff) break;
    const marker = b[p + 1];
    if (marker === 0xff) {
      p++; // fill byte
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      p += 2; // markers without a length
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break; // image data starts: no more metadata
    const len = (b[p + 2] << 8) | b[p + 3];
    const end = p + 2 + len;
    if (len < 2 || end > b.length) break;
    if (marker === 0xe1 && len >= 16 && isExif(b, p + 4)) ranges.push(...gpsRanges(b, p + 10, end));
    p = end;
  }
  return ranges;
}

function isExif(b, i) {
  return b[i] === 0x45 && b[i + 1] === 0x78 && b[i + 2] === 0x69 && b[i + 3] === 0x66 && b[i + 4] === 0 && b[i + 5] === 0;
}

function gpsRanges(b, tiff, end) {
  const le = b[tiff] === 0x49 && b[tiff + 1] === 0x49;
  const be = b[tiff] === 0x4d && b[tiff + 1] === 0x4d;
  if (!le && !be) return [];
  const u16 = (o) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const u32 = (o) => (le ? b[o] + b[o + 1] * 0x100 + b[o + 2] * 0x10000 + b[o + 3] * 0x1000000 : b[o] * 0x1000000 + b[o + 1] * 0x10000 + b[o + 2] * 0x100 + b[o + 3]);
  if (u16(tiff + 2) !== 42) return [];
  const ifd0 = tiff + u32(tiff + 4);
  if (ifd0 + 2 > end) return [];
  let gps = null;
  for (let k = 0, n = u16(ifd0); k < n; k++) {
    const e = ifd0 + 2 + k * 12;
    if (e + 12 > end) return [];
    if (u16(e) === 0x8825) gps = tiff + u32(e + 8);
  }
  if (gps === null || gps + 2 > end) return [];
  const n = u16(gps);
  const entriesEnd = gps + 2 + n * 12;
  if (entriesEnd > end) return [];
  const ranges = [[gps, entriesEnd]]; // count + entries -> an empty GPS directory
  for (let k = 0; k < n; k++) {
    const e = gps + 2 + k * 12;
    const size = (TYPE_SIZE[u16(e + 2)] || 0) * u32(e + 4);
    if (size > 4) {
      const at = tiff + u32(e + 8); // values that don't fit in the entry live elsewhere
      if (at + size <= end) ranges.push([at, at + size]);
    }
  }
  return ranges;
}

/** Blank the parts of `ranges` that fall inside `chunk`, which starts at file offset `chunkStart`. */
export function zeroRanges(chunk, chunkStart, ranges) {
  const chunkEnd = chunkStart + chunk.length;
  for (const [s, e] of ranges) {
    const from = Math.max(s, chunkStart);
    const to = Math.min(e, chunkEnd);
    if (from < to) chunk.fill(0, from - chunkStart, to - chunkStart);
  }
  return chunk;
}
