# EthanShare for Android

A native companion app for EthanShare on the PC. It talks to the PC with the same protocol as the
phone web page ([`docs/PROTOCOL.md`](../docs/PROTOCOL.md)), so the PC needs no changes, and phones
without the app can keep using the browser.

What the app adds over the browser page:

- **No certificate warning.** The app trusts exactly the certificate whose SHA-256 is in the PC's
  QR code (`fp=`), so it can't be fooled by another device on the Wi-Fi, and there's nothing to
  click through.
- **Transfers keep going** with the screen off or the app in the background (a "connected device"
  foreground service, with wake and Wi-Fi locks so Android doesn't slow the transfer).
- **Share → EthanShare** from the gallery, a file manager or any app. Files shared before pairing
  are sent as soon as pairing completes.
- **Downloads go straight into `Download/EthanShare`**, with no temporary copy, and are checked
  against the PC's SHA-256.

Requires Android 10 or newer. The QR scanner is built into the app (camera + ML Kit's bundled
barcode model), so it needs no Google Play services download; it asks for the camera when you tap
Scan, and the link can always be pasted instead. Built for 64-bit ARM phones (`arm64-v8a`).

## How it's built

| Part | Where | What |
|---|---|---|
| Transfer engine | `android/engine` | Plain Kotlin on the JVM, no Android classes: pinned HTTPS, pairing, chunked SHA-256-verified resumable uploads, Range-resumable verified downloads, the PC's event stream |
| Android glue | `android/app/src/main/java/app/ethanshare/mobile` | The engine as a React Native module, the background service, file picking/sharing, saving to Downloads, the QR scanner (`QrScanActivity`: CameraX + bundled ML Kit) |
| Screens | `App.tsx`, `src/` | React Native (TypeScript): pair, PIN, send/receive |

The engine is tested against this repository's real PC server
(`android/engine/src/test/server/harness.mjs`), so protocol changes on the PC are caught here.

## Build and test

Needs Node.js 22.11+, JDK 17 and the Android SDK (platform 37, build-tools 37.0.0, NDK 28.2).

```bash
npm ci                      # in the repository root (the engine tests start the PC server)
cd mobile && npm ci
npm run typecheck && npm test        # screens
npm run test:engine                  # engine against the real PC server
npm run apk                          # -> android/app/build/outputs/apk/release/app-release.apk
```

The release build is signed with the React Native template's **debug key**: fine for testing and
sideloading, not for the Play Store. Publishing needs an upload key of your own; see React Native's
[signed APK guide](https://reactnative.dev/docs/signed-apk-android).

## Install on a phone for testing

Copy `app-release.apk` to the phone and open it (allow "Install unknown apps" for the app you open
it with), or with USB debugging on: `adb install -r app-release.apk`.

## Not in this version yet

- Removing location from photos before sending (the web page's switch). Photos read through
  Android's media store usually arrive without location already, because Android removes it for
  apps that don't hold the media-location permission (this app doesn't ask for it); files shared
  from other apps may still contain it.
- "Download all" as one ZIP, folder uploads, and resuming a transfer after the app was closed
  (uploads still resume on the PC's side when the same file is sent again).
- Automatic direct Wi-Fi (Wi-Fi Direct / hotspot) and an iPhone version.
