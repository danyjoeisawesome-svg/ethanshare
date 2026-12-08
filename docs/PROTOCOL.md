# EthanShare wire protocol (v1)

Everything the phone does goes over HTTPS to the PC. The mobile web app is just one client: a
native companion app (Flutter / React Native / Kotlin / Swift) can implement the same calls, and
can additionally **pin the certificate** using the fingerprint in the QR code.

All JSON. All state-changing requests must send `X-EthanShare: 1` (CSRF guard). Authentication is
the `__Host-es_sid` cookie (HttpOnly, Secure, SameSite=Strict) set by `/api/pair/verify`.

## 1. Pairing

### QR payload

```
https://<pc-ip>:<port>/#t=<token>&fp=<cert-sha256-base64url>
```

| Field | Meaning |
|---|---|
| `t` | Single-use pairing token, 24 random bytes (base64url). Valid 120 s or until used. |
| `fp` | SHA-256 of the PC's TLS certificate (DER), base64url. Browsers ignore it; native apps **must** compare it with the presented certificate and refuse to connect on mismatch. |

The fragment (`#…`) is never sent in HTTP requests or Referer headers; the web app strips it from
the address bar immediately.

### `POST /api/pair/start`

```json
{ "token": "<t>", "deviceName": "Pixel 8" }
→ 200 { "pairingId": "…", "expiresAt": 1733350000000, "pcName": "DESKTOP-1", "maxAttempts": 5 }
```

Consumes the token (the PC rotates its QR immediately), sets a long-lived device cookie
`__Host-es_dev`, and shows a random 6-digit PIN on the PC. Errors: `403 invalid_token`,
`403 pairing_closed` (the PC window isn't on screen), `429 rate_limited` (20/min/IP).

### `POST /api/pair/verify`

```json
{ "pairingId": "…", "pin": "482913" }
→ 200 { "ok": true, "pcName": "…", "deviceName": "…", "config": { "chunkSize": 4194304, "parallelStreams": 4, "idleTimeoutMs": 900000 } }
```

Must come from the same browser/app (device cookie) that called `start`. Errors:
`401 wrong_pin` (`attemptsLeft`), `429 too_many_attempts` (after 5; pairing destroyed),
`403 pairing_rejected` (user clicked Decline), `410 pairing_expired` (120 s).

## 2. Session

| Call | Purpose |
|---|---|
| `GET /api/info` | Public. `{ paired, version }` plus PC/device names and config when paired. |
| `GET /api/session` | Session info. |
| `POST /api/session/disconnect` | End this session (phone-side Disconnect button). |
| `GET /api/events` | Server-Sent Events stream (see below). Does **not** count as activity. |

Sessions end on: Disconnect from either side, idle timeout (default 15 min, never while a
transfer is running), 12 h absolute lifetime, or the PC app closing. Any request with an ended
session gets `401 not_paired`.

### Events (`text/event-stream`)

| Event | Data |
|---|---|
| `hello` | `{ pcName, deviceName, config }` |
| `shared` | `{ items: SharedItem[] }` — sent on connect and whenever the PC's share list changes |
| `transfers` | `{ items: Transfer[] }` — live progress of *this phone's* downloads |
| `upload-verified` | `{ uploadId, sha256, savedAs }` |
| `upload-cancelled` | `{ uploadId }` — the PC user cancelled it |
| `revoked` | `{ reason: "pc" \| "phone" \| "idle" \| "expired" \| "pc_closed" \| "pc_restarted" }` |

## 3. Upload (phone → PC)

```
POST /api/uploads                       { name, size, lastModified, relativePath?, mime? }
  → 201 { id, chunkSize, chunkCount, received: { "<index>": "<sha256 hex>" }, status }

PUT  /api/uploads/:id/chunks/:index     body = raw bytes, X-Chunk-Sha256: <hex>
  → 200 { index, receivedBytes }
     422 chunk_hash_mismatch   (re-send)        409 chunk_in_progress (retry shortly)
     410 upload_cancelled      (stop)           401 not_paired

POST /api/uploads/:id/pause             { paused: true|false }   (informational, shows on PC)
POST /api/uploads/:id/complete          { root: <hex> }
  → 200 { status: "verifying", savedAs }
     409 chunks_missing { missing: [i…] }       422 manifest_mismatch
GET  /api/uploads/:id                   → { status: "uploading"|"verifying"|"done"|"cancelled"|"error", sha256, savedAs }
DELETE /api/uploads/:id                 cancel
```

* Chunk `i` covers bytes `[i·chunkSize, min(size, (i+1)·chunkSize))`. Chunks may be sent in any
  order and in parallel (`config.parallelStreams`).
* `root = SHA-256(h₀ ‖ h₁ ‖ … ‖ hₙ₋₁)` over the raw 32-byte chunk digests. For an empty file,
  `root = SHA-256("")`.
* **Resume:** calling `POST /api/uploads` again with the same `(device, relativePath/name, size,
  lastModified)` returns the same `id` and the digests of chunks already stored. Hash those
  chunks locally and only re-send the ones that differ. Partial state survives PC restarts for
  7 days.
* After `complete`, the PC moves the file into the receive folder (never overwriting:
  `name (1).ext`), restores the original modification time, and computes the whole-file SHA-256.
* Names and relative paths are sanitized on the PC: traversal segments are dropped, illegal
  characters replaced, Windows reserved names prefixed, length and depth capped.

## 4. Download (PC → phone)

```
GET /api/shared                         → { items: SharedItem[] }
GET /api/shared/:id/download            file (Range/If-Range supported) or ZIP for folders
GET /api/shared/:id/download?inline=1   inline view, only for browser-safe image/video/audio types
GET /api/shared/:id/thumb               JPEG thumbnail (or 404)
GET /api/shared/archive?ids=a,b         ZIP (STORE) of the given items, or of everything
```

`SharedItem = { id, name, kind: "file"|"folder", size, fileCount, mime, sha256|null, preview, thumb, addedAt }`

Full-file responses carry `Repr-Digest: sha-256=:<base64>:` once the PC has hashed the file.
All file responses are sent with `Content-Security-Policy: sandbox` so a shared HTML/SVG file can
never run script in the app's origin.

## 5. Native companion: Bluetooth LE and Wi-Fi Direct (design)

Browsers cannot do Wi-Fi Direct, and Web Bluetooth can't run on iOS or act as a peripheral, so
these channels need a native phone app. They plug into the same protocol:

**BLE discovery & handshake.** The PC advertises service `6f1e0001-6e0b-4b8a-9d55-e7a3c0e5a001`
with characteristics:

| UUID suffix | Props | Content |
|---|---|---|
| `…0002` | read | The QR payload (`https://ip:port/#t=…&fp=…`), refreshed every rotation |
| `…0003` | write | `pairingId` + PIN (for PIN entry over BLE when IP isn't up yet) |
| `…0004` | notify | Pairing result / `revoked` events |
| `…0005` | write-without-response | Small-file fallback: framed chunks `[u32 index][u16 len][bytes]` with the same per-chunk SHA-256 + root rules as HTTP |

BLE is only used to find the PC and bootstrap; anything larger than a few hundred KB should
move to IP as soon as a link exists (BLE ≈ 0.1–0.2 MB/s).

**Wi-Fi Direct / hotspot.** The companion app creates a Wi-Fi Direct group (Android) or asks
the user to enable Personal Hotspot (iOS), then joins/advertises the group credentials over BLE.
Once both devices share that link, the normal HTTPS protocol above runs unchanged on the group
address (e.g. `192.168.49.1`). The PC already detects hotspot / Wi-Fi Direct subnets and can put
them in the QR code.
