# EthanShare

Fast, secure, wireless file sharing between your PC (Windows / macOS / Linux) and your phone
(Android / iOS). **Nothing to install on the phone**: scan a QR code, type a PIN, and send.

- **Any file, any size, both directions.** Photos, videos, documents, archives, whole folders.
- **Fast.** Parallel chunked HTTPS streams. Resumable: pause and resume, and it survives
  dropped Wi-Fi or a restart.
- **Verified.** Every chunk is SHA-256-checked on arrival, and every file gets a whole-file
  SHA-256 receipt shown on both devices.
- **Private.** Traffic stays on your local network and is encrypted with TLS. Pairing needs a
  single-use QR code *and* a 6-digit PIN. Sessions auto-expire, and either side can disconnect
  with one click. See [Privacy controls](#privacy-controls).
- **Works without a router.** Direct mode guides you through a phone or PC hotspot.

## Download

Get the installer from the [Releases page](../../releases).

- **Windows:** `EthanShare-<version>-win-x64.exe`. The installer isn't code-signed yet, so Windows
  SmartScreen says "Windows protected your PC": click **More info → Run anyway**.
- **macOS and Linux:** a `.dmg` and an `.AppImage` are built automatically by GitHub, but nobody has
  tested them yet.

Two editions are planned: this **JavaScript (Electron)** edition, and a much smaller **Rust (Tauri)**
edition that works the same way and uses the same phone page.

## Run from source


Requirements: [Node.js](https://nodejs.org) 20 or newer.

```powershell
npm install
npm start
```

`npm start` builds both UIs and opens the desktop app. Then:

1. Make sure the phone is on the same Wi-Fi as the PC (or use **Direct mode**).
2. Scan the QR code with the phone's camera.
3. The browser warns that the connection "is not private". That's expected: the PC uses its
   own certificate. Tap **Advanced → Proceed** (Android) or **Show Details → visit this
   website** (iOS). You only need to do this once.
4. Type the 6-digit PIN shown on the PC.
5. **On the phone:** tap **Send Files**. **On the PC:** drag files or folders onto the drop
   zone, and they appear on the phone instantly.

Received files go to `Downloads/EthanShare` (you can change this in Settings).

> **Windows:** the first launch shows a Windows Defender Firewall prompt. Allow access for the
> network type your Wi-Fi is set to (Private or Public), or phones can't connect.
>
> **If the electron binary is missing** after `npm install` (npm 11 can skip install scripts),
> run `node node_modules/electron/install.js` once.

## Privacy controls

- **Stop sharing** (top bar) disconnects every phone and closes the network port. Nothing listens
  until you press **Start sharing**.
- EthanShare listens **only on the network you pick** under Network, not on every adapter.
- New phones can pair **only while the EthanShare window is on screen**. While it's minimized,
  pairing is refused and the QR code is renewed.
- **Remove location from photos.** Settings → Privacy on the PC, and a switch on the phone's send
  screen. It blanks the GPS data in JPEG photos as they're sent. The file keeps its size and
  everything else (orientation, date, camera). HEIC photos and videos are not changed.
- **Transfer history:** keep it, keep it for this session only (never written to disk), or keep
  none.
- **Stop offering files when the last phone disconnects** (on by default) clears the "Send to
  phone" list.
- On Windows, a warning appears when the chosen network is marked **Public**.

## Scripts

| Command | What it does |
|---|---|
| `npm start` | Build the UIs and run the desktop app |
| `npm run dev` | Desktop app with hot reload for the PC UI; the mobile UI rebuilds on change |
| `npm test` | Integration tests over real HTTPS: pairing, auth, uploads, resume, downloads, hardening |
| `npm run server -- --share ./some/file` | Headless server with a QR code in the terminal (no desktop UI) |
| `npm run dist` | Build an installer for the current OS into `release/` (`dist:win`, `dist:mac`, `dist:linux`) |
| `npx electron scripts/make-icons.mjs` | Re-render the app icons from `ui/mobile/public/icon.svg` |

## Testing locally

1. `npm test` runs 29 integration tests against a real TLS server on a random port.
2. **With a real phone:** run `npm start`, put the phone on the same Wi-Fi, and scan.
3. **Without a phone:** run `npm run server -- --dev-http`, then open http://127.0.0.1:47474 in a
   desktop browser (use devtools' device mode). Plain HTTP is bound to loopback only. To get a
   pairing link, copy the URL printed by the terminal (`/#t=…`); the PIN is printed there too.

## Troubleshooting

| Problem | Fix |
|---|---|
| Phone can't open the page | Same network? Guest/"isolated" Wi-Fi blocks device-to-device traffic, so use Direct mode. On Windows, allow the firewall prompt for your network's type (Private or Public). |
| Wrong address in the QR code | Pick the right one in **Network** on the pairing card (VPN and virtual adapters are listed last). |
| Transfer stops when the phone screen turns off | The app keeps the screen awake during transfers. If the OS still suspends the browser, just resume: progress is kept. |
| A download doesn't start | If the page is open in a scanner or camera app's built-in browser, scan the QR code with a browser app such as Chrome instead. |
| "QR code expired" | Codes are single-use and rotate every 2 minutes. Scan the current one. |

## Docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) covers the components, transfer pipeline,
  security model, threat model and source map.
- [docs/PROTOCOL.md](docs/PROTOCOL.md) is the wire protocol for any client, including the
  native-companion design for Bluetooth LE and Wi-Fi Direct.

## What's built vs. designed

- **Built and tested:** Wi-Fi/LAN transfer, hotspot Direct mode (guided), QR + PIN pairing, TLS,
  parallel chunked and resumable transfers with SHA-256, the PC dashboard, and the mobile web app.
- **Phone browsers tested on a real Android phone:** Chrome, Edge and DuckDuckGo (pairing, photo
  download, Download all). Not yet tested: Firefox, Samsung Internet, iPhone Safari.
- **Designed, not built:** Bluetooth LE discovery and Wi-Fi Direct. Phone browsers can't use
  either, so they need a native companion app. The protocol for it is specified in
  docs/PROTOCOL.md §5.

## License

MIT
