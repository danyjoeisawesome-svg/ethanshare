// Dedicated Worker that writes one download into the page's private storage (OPFS) through a
// synchronous access handle. Unlike createWritable(), which writes a hidden copy and swaps it in
// on close, the access handle writes in place, which is about 2.5x faster for big files. It only
// exists in workers, so downloader.js sends the bytes here in batches.
//
// Messages: { id, op: 'open', dir, name } | { id, op: 'write', data: ArrayBuffer } | { id, op: 'reset' }
//           | { id, op: 'close' } | { id, op: 'abort' }
// Replies:  { id, ok: true } or { id, ok: false, name, message }
//
// Older Safari and Chromium versions return promises from the handle's methods, so every call is
// awaited: awaiting a plain value is harmless.
let handle = null;
let pos = 0;

async function run(msg) {
  switch (msg.op) {
    case 'open': {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(msg.dir, { create: true });
      const file = await dir.getFileHandle(msg.name, { create: true });
      if (typeof file.createSyncAccessHandle !== 'function') throw new Error('unsupported');
      handle = await file.createSyncAccessHandle();
      await handle.truncate(0);
      pos = 0;
      return;
    }
    case 'write': {
      const bytes = new Uint8Array(msg.data);
      let off = 0;
      while (off < bytes.length) {
        const n = await handle.write(bytes.subarray(off), { at: pos + off });
        if (!(n > 0)) throw new Error('Nothing was written');
        off += n;
      }
      pos += bytes.length;
      return;
    }
    case 'reset':
      await handle.truncate(0);
      pos = 0;
      return;
    case 'close':
      await handle.flush();
      await handle.close();
      handle = null;
      return;
    case 'abort':
      if (handle) await handle.close();
      handle = null;
      return;
    default:
      throw new Error(`unknown op ${msg.op}`);
  }
}

// One message at a time, in order: a write must never overtake an earlier one.
let queue = Promise.resolve();
self.onmessage = ({ data: msg }) => {
  queue = queue.then(async () => {
    try {
      await run(msg);
      self.postMessage({ id: msg.id, ok: true });
    } catch (err) {
      self.postMessage({ id: msg.id, ok: false, name: err?.name || 'Error', message: err?.message || String(err) });
    }
  });
};
