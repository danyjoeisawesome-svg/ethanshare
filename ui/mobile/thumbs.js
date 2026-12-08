// Small, memory-friendly thumbnails for files picked on the phone (photos and videos).
// Decoding a 12-megapixel photo just to show 48px is wasteful, so images are downscaled once
// into a small JPEG blob. Two at a time keeps older phones responsive.
const cache = new WeakMap();
const queue = [];
let running = 0;

export function thumbFor(file) {
  if (cache.has(file)) return cache.get(file);
  const promise = new Promise((resolve) => {
    queue.push({ file, resolve });
    drain();
  });
  cache.set(file, promise);
  return promise;
}

function drain() {
  while (running < 2 && queue.length) {
    const { file, resolve } = queue.shift();
    running++;
    make(file)
      .then(resolve, () => resolve(null))
      .finally(() => {
        running--;
        drain();
      });
  }
}

function make(file) {
  if (file.type.startsWith('image/')) return imageThumb(file);
  if (file.type.startsWith('video/')) return videoThumb(file);
  return Promise.resolve(null);
}

function toBlobUrl(canvas) {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b ? URL.createObjectURL(b) : null), 'image/jpeg', 0.72));
}

async function imageThumb(file) {
  try {
    const bmp = await createImageBitmap(file, { resizeWidth: 160, resizeQuality: 'medium' });
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close?.();
    return await toBlobUrl(canvas);
  } catch {
    // Browser can't decode it (e.g. HEIC on Android) or lacks resize support: show the file directly if small.
    return file.size < 15 * 1024 * 1024 ? URL.createObjectURL(file) : null;
  }
}

function once(el, event, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    el.addEventListener(
      event,
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
    el.addEventListener('error', () => reject(new Error('error')), { once: true });
  });
}

async function videoThumb(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = url;
    await once(video, 'loadedmetadata', 6000);
    video.currentTime = Math.min(1, (video.duration || 3) / 3);
    await once(video, 'seeked', 6000);
    const scale = 160 / Math.max(video.videoWidth || 160, video.videoHeight || 160);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((video.videoWidth || 160) * scale));
    canvas.height = Math.max(1, Math.round((video.videoHeight || 90) * scale));
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    return await toBlobUrl(canvas);
  } catch {
    return null;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
