// Persistent user settings with validation.
import path from 'node:path';
import { readJson, writeJsonAtomic } from './util/common.js';

export const DEFAULT_SETTINGS = Object.freeze({
  port: 47474,
  receiveDir: null, // filled in by the host (e.g. ~/Downloads/EthanShare)
  idleTimeoutMinutes: 15,
  maxSessionHours: 12,
  chunkSizeMB: 4,
  parallelStreams: 4,
  preferredAddress: null,
  stripLocation: false,
  historyMode: 'keep', // keep | session | off
  clearSharedOnDisconnect: true,
});

const VALIDATORS = {
  port: (v) => Number.isInteger(v) && v >= 1024 && v <= 65535,
  receiveDir: (v) => typeof v === 'string' && path.isAbsolute(v) && v.length < 1024,
  idleTimeoutMinutes: (v) => Number.isInteger(v) && v >= 1 && v <= 1440,
  maxSessionHours: (v) => Number.isInteger(v) && v >= 1 && v <= 168,
  chunkSizeMB: (v) => Number.isInteger(v) && v >= 1 && v <= 64,
  parallelStreams: (v) => Number.isInteger(v) && v >= 1 && v <= 8,
  preferredAddress: (v) => v === null || (typeof v === 'string' && v.length < 64),
  stripLocation: (v) => typeof v === 'boolean',
  historyMode: (v) => v === 'keep' || v === 'session' || v === 'off',
  clearSharedOnDisconnect: (v) => typeof v === 'boolean',
};

export class Settings {
  constructor(file, defaults = {}) {
    this.file = file;
    this.values = { ...DEFAULT_SETTINGS, ...defaults };
  }

  async load() {
    const stored = await readJson(this.file, {});
    for (const [key, value] of Object.entries(stored || {})) {
      if (key in VALIDATORS && VALIDATORS[key](value)) this.values[key] = value;
    }
    return this.values;
  }

  get() {
    return { ...this.values };
  }

  /** Validates every key; throws on the first invalid one and changes nothing. */
  async update(patch) {
    const next = { ...this.values };
    for (const [key, value] of Object.entries(patch || {})) {
      if (!(key in VALIDATORS)) throw new Error(`Unknown setting: ${key}`);
      if (!VALIDATORS[key](value)) throw new Error(`Invalid value for ${key}`);
      next[key] = value;
    }
    this.values = next;
    await writeJsonAtomic(this.file, this.values);
    return this.get();
  }
}
