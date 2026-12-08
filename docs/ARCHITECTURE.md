# Architecture

```
┌──────────────────────────── PC (Windows / macOS / Linux) ─────────────────────────────┐
│                                                                                        │
│  Electron main process (electron/main.js)                                              │
│  ┌──────────────────────────────────────────────────────────────────────────────────┐  │
│  │ EthanShareCore (server/core.js)                                                  │  │
│  │                                                                                  │  │
│  │  Settings ── TLS cert ── Network watcher ── Pairing (QR token + PIN)             │  │
│  │      │                                          │                                │  │
│  │  Sessions (cookie, idle expiry, SSE) ◄──────────┘                                │  │
│  │      │                                                                           │  │
│  │  Uploads (chunks, SHA-256, resume) ── Shared files (outbox) ── Transfers ── History│ │
│  │      │                                                                           │  │
│  │  HTTPS server (Express, server/http/app.js) — binds 0.0.0.0:47474                │  │
│  └───────────────▲────────────────────────────────────────────▲─────────────────────┘  │
│                  │ IPC (contextBridge, preload.cjs)           │ HTTPS + SSE             │
│  ┌───────────────┴──────────────┐                             │                         │
│  │ PC UI — React (ui/pc)        │                             │                         │
│  │ QR, PIN, devices, drop zone, │                             │                         │
│  │ speed graph, transfers,      │                             │                         │
│  │ history, settings            │                             │                         │
│  └──────────────────────────────┘                             │                         │
└───────────────────────────────────────────────────────────────┼─────────────────────────┘
                                                                │  Wi-Fi LAN / hotspot
                                                ┌───────────────┴────────────────┐
                                                │ Phone browser (Android / iOS)  │
                                                │ Mobile web app — React         │
                                                │ (ui/mobile, served by the PC)  │
                                                │ Send Files, upload queue,      │
                                                │ From PC list, previews         │
                                                └────────────────────────────────┘
```

## Why these pieces

| Decision | Reason |
|---|---|
| **Server runs inside Electron's main process** | One process, no ports between UI and server, and the PC UI talks to it over IPC — so there is *no* admin API on the network at all. The same core also runs headless (`server/standalone.js`). |
| **PC UI over IPC, not HTTP** | The renderer is sandboxed with `contextIsolation`; it gets a narrow promise API (`window.ethanshare`). File paths are resolved in the preload from real drop events, and "show in folder" takes a history id, never a path. |
| **Phone UI is served by the PC** | Nothing to install. The QR code opens it directly. |
| **HTTPS with a per-install self-signed certificate** | Encrypts everything (TLS 1.2+, ECDSA P-256 key) and gives browsers a *secure context*, which WebCrypto (chunk hashing) and Wake Lock require. Native browser downloads stay streaming and resumable — app-layer encryption would force the phone to buffer whole files in memory. |
| **Parallel HTTP chunks instead of one WebSocket** | Several TCP streams fill Wi-Fi better than one, every chunk is independently verifiable and retryable, and `XMLHttpRequest` gives byte-level upload progress. |
| **Server-Sent Events for push** | Same cookie, same TLS exception as the page, auto-reconnect built in. WebSockets to self-signed hosts are unreliable on iOS Safari. |
| **PC→phone downloads run inside the page** | Browsers' separate downloaders (DuckDuckGo, Edge, in-app browsers) reject the self-signed certificate, but the page's own connection already trusts it. The page streams the file into the browser's private storage (OPFS) or memory, resumes dropped connections with Range requests, then saves it through a local blob: URL. |

## Transfer pipeline (phone → PC)

```
phone                                               PC
─────                                               ──
pick files ──► POST /uploads {name,size,mtime} ───► allocate .ethanshare-partial/<id>.part
                                               ◄─── {id, chunkSize, received{i:hash}}
for each chunk i (N in parallel):
  slice → SHA-256 (WebCrypto) ─► PUT chunk i ─────► stream to disk at offset i·chunkSize
                                  X-Chunk-Sha256     while hashing; mismatch → 422, retry
root = SHA-256(h0‖h1‖…) ───────► POST complete ───► recompute root from verified chunks
                                                    rename into receive folder (no overwrite)
                                                    restore mtime, full-file SHA-256
                              ◄── SSE upload-verified {sha256, savedAs}
```

* **Integrity:** every chunk is verified on arrival; the manifest root proves the file is exactly
  the set of chunks the phone hashed; the whole-file SHA-256 is recorded in History and shown on
  both devices.
* **Pause / resume:** pause aborts in-flight requests; partial state (which chunks, their
  hashes) is persisted next to the `.part` file, so even after a PC restart or a dropped session,
  re-selecting the same file resumes. Stale partials are cleaned after 7 days.
* **No size limit:** files stream to disk chunk by chunk; nothing is held in memory. The PC
  checks free disk space up front (`507` if it won't fit).
* **Throughput:** 4 parallel 4 MiB chunks by default (both tunable in Settings), up to 3 files
  at once so batches of small photos don't serialize. The screen wake lock keeps phones from
  suspending the page mid-transfer.

## Security model

**Pairing = something you can see + something you type.**

1. The QR token (24 random bytes, single use, 120 s) proves the phone saw the PC screen just now.
2. The 6-digit PIN (crypto RNG, 5 attempts, 120 s, bound to the same browser by an HttpOnly
   device cookie) proves a person is looking at both screens now. The PC user can also decline.
3. Only then is a session created: 256-bit random id in a `__Host-` cookie (HttpOnly, Secure,
   SameSite=Strict). JavaScript on the page can never read it.

**Hardening on every request:** Host-header allow-list (IP literals / localhost — blocks DNS
rebinding), CSRF header + `Sec-Fetch-Site` check on writes, strict CSP on the app, `sandbox` CSP
on user files, `nosniff`, `no-referrer`, `X-Frame-Options: DENY`, rate limits on pairing,
constant-time comparisons, sanitized names and paths, and downloads limited to items the PC user
explicitly shared (by random id, never by path).

**Session control:** idle expiry (default 15 min, paused while transferring), 12 h maximum,
Disconnect on both devices (the phone is notified instantly over SSE), and closing the app ends
every session.

**Privacy controls:** the server binds only to the chosen network address (and follows it when it
changes); **Stop sharing** closes the port entirely; pairing is refused while the PC window is
minimized or hidden; JPEG GPS data can be blanked in place on either side (`server/util/exif.js`,
same file size, so chunk hashes and Range requests still line up); history can be kept, kept in
memory only, or not kept; the share list is cleared when the last phone leaves; Windows "Public"
networks are flagged in the UI.

### Threat model — what TLS with a self-signed certificate does and doesn't cover

* ✅ Passive eavesdroppers on the Wi-Fi (other guests, a compromised router) see only TLS.
* ✅ Other devices on the LAN can't pair, list, download or upload without the QR token *and* PIN.
* ⚠️ The phone's browser can't verify a self-signed certificate, so the user accepts a warning
  once. An attacker who is already actively intercepting the LAN *at that moment* could present
  their own certificate. Mitigations: the certificate fingerprint is shown in Settings for manual
  comparison, and a native companion app can pin the fingerprint carried in the QR code (`fp=`),
  which closes this gap completely.

## Network modes

| Mode | How | Status |
|---|---|---|
| Same Wi-Fi / Ethernet | QR uses the PC's LAN address | ✅ Built |
| Direct / hotspot (no router) | Phone hotspot ↔ PC, or PC hotspot ↔ phone. Addresses are detected and labelled automatically; the network picker switches the QR | ✅ Built (guided) |
| Wi-Fi Direct | Needs a native phone app; same HTTPS protocol on the group address | 📐 Designed (docs/PROTOCOL.md §5) |
| Bluetooth LE discovery / small-file fallback | Needs a native phone app; GATT layout specified | 📐 Designed (docs/PROTOCOL.md §5) |

## Source map

```
EthanShare/
├── electron/
│   ├── main.js              Electron main: boots the core, window, IPC handlers, notifications
│   └── preload.cjs          Sandboxed bridge → window.ethanshare
├── server/
│   ├── core.js              EthanShareCore: lifecycle, state snapshot, host API
│   ├── settings.js          Validated, persisted settings
│   ├── tls.js               Self-signed certificate (generate once, reuse)
│   ├── network.js           Interface discovery + Wi-Fi/Ethernet/hotspot labelling
│   ├── pairing.js           QR token rotation + PIN verification
│   ├── sessions.js          Cookie sessions, idle expiry, SSE fan-out
│   ├── uploads.js           Chunked, resumable, verified uploads
│   ├── shared.js            Outbox of PC files/folders + background SHA-256
│   ├── transfers.js         Live progress, speed, ETA, throughput history
│   ├── history.js           Persisted transfer history
│   ├── standalone.js        Headless CLI (terminal QR code)
│   ├── http/
│   │   ├── app.js           Routes, auth, CSRF, security headers, static mobile app
│   │   └── downloads.js     Range downloads, streaming ZIP, safe inline previews
│   └── util/                ids/hashing/errors, path sanitizing, MIME types
├── ui/
│   ├── shared/              Design tokens, icons, formatting, theme hook
│   ├── pc/                  PC dashboard (React)
│   └── mobile/              Phone web app (React) + uploader engine + manifest/icons
├── test/                    Integration tests over real HTTPS (node --test)
├── scripts/                 dev runner, icon renderer
├── docs/                    This file, PROTOCOL.md
├── build/icon.png           App icon for installers
└── vite.config.js           Builds ui/pc → dist/pc and ui/mobile → dist/mobile
```
