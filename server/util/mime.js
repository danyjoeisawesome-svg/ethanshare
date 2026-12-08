// Minimal extension -> MIME map for the formats people actually move between phone and PC.
import path from 'node:path';

const TYPES = {
  // images
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff',
  tiff: 'image/tiff', svg: 'image/svg+xml', ico: 'image/x-icon', dng: 'image/x-adobe-dng',
  cr2: 'image/x-canon-cr2', nef: 'image/x-nikon-nef', arw: 'image/x-sony-arw',
  // video
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', '3gp': 'video/3gpp', mts: 'video/mp2t', ts: 'video/mp2t',
  // audio
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac',
  ogg: 'audio/ogg', opus: 'audio/ogg', wma: 'audio/x-ms-wma',
  // documents
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', rtf: 'application/rtf',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', epub: 'application/epub+zip', json: 'application/json',
  html: 'text/html', htm: 'text/html', xml: 'application/xml',
  // archives / packages
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar', gz: 'application/gzip', tgz: 'application/gzip', bz2: 'application/x-bzip2',
  xz: 'application/x-xz', apk: 'application/vnd.android.package-archive', ipa: 'application/octet-stream',
  exe: 'application/vnd.microsoft.portable-executable', msi: 'application/x-msi', dmg: 'application/x-apple-diskimage',
  iso: 'application/x-iso9660-image',
};

export function mimeFor(fileName) {
  const ext = path.extname(String(fileName)).slice(1).toLowerCase();
  return TYPES[ext] || 'application/octet-stream';
}

/** Formats every mainstream mobile browser can render inline. SVG is deliberately excluded (it can run script). */
const BROWSER_IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const BROWSER_VIDEO = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const BROWSER_AUDIO = new Set(['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/flac', 'audio/ogg']);

export function mediaKind(mime) {
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return null;
}

/** Which inline preview (if any) the mobile browser can show for this MIME type. */
export function previewKind(mime) {
  if (BROWSER_IMAGES.has(mime)) return 'image';
  if (BROWSER_VIDEO.has(mime)) return 'video';
  if (BROWSER_AUDIO.has(mime)) return 'audio';
  return null;
}
