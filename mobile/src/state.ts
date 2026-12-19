// The app's state comes from the native engine as one JSON snapshot; this hook keeps the latest.
import { useEffect, useState } from 'react';
import { DeviceEventEmitter } from 'react-native';
import Native from './native/NativeEthanShare';

export type TransferStatus = 'queued' | 'active' | 'retrying' | 'paused' | 'verifying' | 'done' | 'error' | 'cancelled';

export interface Transfer {
  id: string;
  direction: 'up' | 'down';
  name: string;
  size: number;
  done: number;
  speed: number; // bytes per second
  status: TransferStatus;
  error: string | null;
  sha256: string | null;
  verified: boolean;
  /** Uploads: the path on the PC. Downloads: the content:// URI of the saved file. */
  savedAs: string | null;
}

export interface SharedItem {
  id: string;
  name: string;
  kind: 'file' | 'folder';
  size: number;
  fileCount: number;
  mime: string;
  sha256: string | null;
  scanning?: boolean;
}

export interface EngineState {
  paired: boolean;
  /** Waiting for the PIN. */
  pairing: boolean;
  pcName: string | null;
  /** A PC was paired before (its certificate is remembered). */
  knownPc: boolean;
  /** Why the PC ended the session, if it did. */
  revoked: string | null;
  /** Checking the saved session at app start. */
  restoring: boolean;
  /** Files from the Share menu waiting for pairing. */
  pendingShare: number;
  shared: SharedItem[];
  transfers: Transfer[];
}

export const EMPTY: EngineState = {
  paired: false,
  pairing: false,
  pcName: null,
  knownPc: false,
  revoked: null,
  restoring: true,
  pendingShare: 0,
  shared: [],
  transfers: [],
};

export function parseState(json: string): EngineState {
  try {
    return { ...EMPTY, ...JSON.parse(json) };
  } catch {
    return EMPTY;
  }
}

export function useEngineState(): EngineState {
  const [state, setState] = useState<EngineState>(EMPTY);
  useEffect(() => {
    let live = true;
    const sub = DeviceEventEmitter.addListener('EthanShareState', (json: string) => setState(parseState(json)));
    Native.getState().then((json) => live && setState(parseState(json)));
    return () => {
      live = false;
      sub.remove();
    };
  }, []);
  return state;
}

export const isActive = (t: Transfer) => t.status === 'queued' || t.status === 'active' || t.status === 'retrying' || t.status === 'verifying';
