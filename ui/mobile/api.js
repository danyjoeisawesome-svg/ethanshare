// Thin fetch wrapper for the PC's API. Auth is an HttpOnly cookie, so nothing secret lives in JS.

// Android in-app browsers (camera / QR scanner apps). Some of them can't save files a page hands
// them, so the app shows a hint to use a browser app instead.
export const IN_APP_BROWSER = /; wv\)/.test(navigator.userAgent);

/** Set from /api/info: the PC is logging diagnostics (ES_DEBUG_HTTP=1). */
export const diag = { enabled: false };

/** Report a phone-side problem to the PC's log (only in diagnostics mode). */
export function clientLog(event, message) {
  if (!diag.enabled) return;
  fetch('/api/client-log', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'X-EthanShare': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, message: String(message).slice(0, 400) }),
  }).catch(() => {});
}

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || (status === 0 ? 'Network error — is the PC still on the same network?' : `Request failed (${status})`));
    this.status = status;
    this.code = body?.error || null;
    this.body = body || {};
  }
}

export async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body !== undefined ? { 'X-EthanShare': '1', 'Content-Type': 'application/json' } : { 'X-EthanShare': '1' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, null);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // empty or non-JSON body
  }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

export const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256(buffer) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
}

/** Best-effort friendly device name ("Pixel 8", "iPhone", "Samsung SM-S918B"). */
export async function guessDeviceName() {
  try {
    const stored = localStorage.getItem('ethanshare-device-name');
    if (stored) return stored;
  } catch {
    // ignore
  }
  const ua = navigator.userAgent;
  try {
    if (navigator.userAgentData?.getHighEntropyValues) {
      const { model, platform } = await navigator.userAgentData.getHighEntropyValues(['model']);
      if (model) return model;
      if (platform) return `${platform} device`;
    }
  } catch {
    // not available
  }
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  const android = /Android [\d.]+; ([^;)]+?)(?: Build|\))/.exec(ua);
  if (android && android[1] && android[1] !== 'K') return android[1].trim();
  if (/Android/.test(ua)) return 'Android phone';
  if (/Windows/.test(ua)) return 'Windows browser';
  if (/Macintosh/.test(ua)) return 'Mac browser';
  return 'Phone';
}
