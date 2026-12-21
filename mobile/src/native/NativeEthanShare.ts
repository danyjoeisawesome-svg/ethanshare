// The native side of the app (android/app/src/main/java/app/ethanshare/mobile/EthanShareModule.kt).
// React Native's codegen turns this spec into the Kotlin base class the module implements.
import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  /** The whole state as JSON (see EngineState in src/state.ts). Also pushed as "EthanShareState" events. */
  getState(): Promise<string>;
  getDeviceName(): Promise<string>;
  /**
   * Opens the in-app camera scanner (bundled ML Kit model; ask for the CAMERA permission first).
   * Resolves with the EthanShare pairing link. Rejects with code "cancelled" (closed), "paste" (the
   * person chose to paste the link), "camera_permission" or "scan_failed".
   */
  scanQr(): Promise<string>;
  /** Step 1 of pairing. Resolves with JSON { pcName, expiresAt, maxAttempts }; the PC then shows a PIN. */
  startPairing(qr: string, deviceName: string): Promise<string>;
  /** Step 2 of pairing. Rejects with code "wrong_pin" (message says how many tries are left). */
  verifyPin(pin: string): Promise<void>;
  disconnect(): void;
  /** Opens the photo picker (media) or the file picker and sends what was picked. Resolves with the count. */
  pickFiles(media: boolean): Promise<number>;
  /** Downloads one of the PC's shared items into Download/EthanShare. Resolves with the transfer id. */
  download(itemId: string): Promise<string>;
  pause(id: string): void;
  resume(id: string): void;
  cancel(id: string): void;
  clearFinished(): void;
  /** Opens a received file (its content:// location) in another app. */
  openFile(uri: string): void;
}

export default TurboModuleRegistry.getEnforcing<Spec>('EthanShare');
