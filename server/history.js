// Persistent transfer history (most recent first), capped and written atomically.
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import { randomId, readJson, throttle, writeJsonAtomic } from './util/common.js';

export class History extends EventEmitter {
  constructor(file, max = 1000, mode = 'keep') {
    super();
    this.mode = mode; // keep: saved to disk | session: memory only | off: nothing recorded
    this.file = file;
    this.max = max;
    this.entries = [];
    this.persistSoon = throttle(() => this.flush().catch(() => {}), 1000);
  }

  async load() {
    if (this.mode !== 'keep') {
      await fsp.rm(this.file, { force: true }).catch(() => {});
      return;
    }
    const data = await readJson(this.file, []);
    this.entries = Array.isArray(data) ? data.slice(0, this.max) : [];
  }

  add(entry) {
    if (this.mode === 'off') return null;
    const e = { id: randomId(9), finishedAt: Date.now(), ...entry };
    this.entries.unshift(e);
    if (this.entries.length > this.max) this.entries.length = this.max;
    this.persistSoon();
    this.emit('change');
    return e;
  }

  update(id, fields) {
    const e = this.entries.find((x) => x.id === id);
    if (!e) return;
    Object.assign(e, fields);
    this.persistSoon();
    this.emit('change');
  }

  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode === 'off') this.entries = [];
    if (mode === 'keep') this.persistSoon();
    else fsp.rm(this.file, { force: true }).catch(() => {});
    this.emit('change');
  }

  get(id) {
    return this.entries.find((x) => x.id === id) || null;
  }

  list() {
    return this.entries;
  }

  clear() {
    this.entries = [];
    this.persistSoon();
    this.emit('change');
  }

  flush() {
    if (this.mode !== 'keep') return Promise.resolve();
    return writeJsonAtomic(this.file, this.entries);
  }
}
