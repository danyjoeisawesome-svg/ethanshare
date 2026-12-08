import { useState } from 'react';
import { Icon } from '../../shared/icons.jsx';
import { Switch } from '../../shared/Switch.jsx';
import { Dialog } from './Dialog.jsx';

const IDLE = [5, 10, 15, 30, 60, 120, 240];
const CHUNKS = [1, 2, 4, 8, 16, 32];
const STREAMS = [1, 2, 3, 4, 6, 8];

export function SettingsDialog({ state, bridge, onClose, toast }) {
  const s = state.settings;
  const [port, setPort] = useState(String(s.port));
  const [error, setError] = useState('');

  const save = async (patch) => {
    setError('');
    try {
      await bridge.updateSettings(patch);
    } catch (err) {
      setError(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  };

  return (
    <Dialog title="Settings" onClose={onClose}>
      <section className="settings-group">
        <h3>Receiving</h3>
        <div className="setting">
          <div>
            <div className="setting-name">Save received files to</div>
            <div className="sub mono truncate path-line" title={s.receiveDir}>
              {s.receiveDir}
            </div>
          </div>
          <div className="row-gap">
            <button className="btn sm" onClick={() => bridge.openReceiveDir()}>
              <Icon name="folderOpen" size={15} /> Open
            </button>
            <button className="btn sm" onClick={() => bridge.chooseReceiveDir()}>
              Change…
            </button>
          </div>
        </div>
      </section>

      <section className="settings-group">
        <h3>Sessions</h3>
        <div className="setting">
          <div>
            <div className="setting-name">Disconnect idle phones after</div>
            <div className="sub">Phones with a running transfer are never cut off.</div>
          </div>
          <select className="select" value={s.idleTimeoutMinutes} onChange={(e) => save({ idleTimeoutMinutes: Number(e.target.value) })}>
            {IDLE.map((m) => (
              <option key={m} value={m}>
                {m < 60 ? `${m} minutes` : `${m / 60} hour${m > 60 ? 's' : ''}`}
              </option>
            ))}
          </select>
        </div>
      </section>

      <section className="settings-group">
        <h3>Performance</h3>
        <div className="setting">
          <div>
            <div className="setting-name">Parallel streams</div>
            <div className="sub">Chunks in flight at once. 4 saturates most Wi-Fi 5/6 links.</div>
          </div>
          <select className="select" value={s.parallelStreams} onChange={(e) => save({ parallelStreams: Number(e.target.value) })}>
            {STREAMS.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">Chunk size</div>
            <div className="sub">Bigger chunks = less overhead; smaller = finer resume points.</div>
          </div>
          <select className="select" value={s.chunkSizeMB} onChange={(e) => save({ chunkSizeMB: Number(e.target.value) })}>
            {CHUNKS.map((n) => (
              <option key={n} value={n}>
                {n} MB
              </option>
            ))}
          </select>
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">Port</div>
            <div className="sub">Changing it restarts the server and disconnects phones.</div>
          </div>
          <div className="row-gap">
            <input className="input" style={{ width: 96 }} inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} />
            <button
              className="btn sm"
              disabled={Number(port) === s.port}
              onClick={() => save({ port: Number(port) }).then(() => toast('Server restarted'))}
            >
              Apply
            </button>
          </div>
        </div>
      </section>

      <section className="settings-group">
        <h3>Privacy</h3>
        <div className="setting">
          <div>
            <div className="setting-name">Remove location from photos you send</div>
            <div className="sub">Blanks the GPS data in JPEG photos shared from this PC. Phones have their own switch.</div>
          </div>
          <Switch checked={s.stripLocation} onChange={(v) => save({ stripLocation: v })} ariaLabel="Remove location from photos you send" />
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">Transfer history</div>
            <div className="sub">“This session only” forgets everything when EthanShare closes.</div>
          </div>
          <select className="select" value={s.historyMode} onChange={(e) => save({ historyMode: e.target.value })}>
            <option value="keep">Keep</option>
            <option value="session">This session only</option>
            <option value="off">Don’t keep</option>
          </select>
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">Stop offering files when the last phone disconnects</div>
            <div className="sub">Clears the “Send to phone” list as soon as no phone is connected.</div>
          </div>
          <Switch checked={s.clearSharedOnDisconnect} onChange={(v) => save({ clearSharedOnDisconnect: v })} ariaLabel="Stop offering files when the last phone disconnects" />
        </div>
      </section>

      <section className="settings-group">
        <h3>Security</h3>
        <div className="security-box">
          <Icon name="shield" size={20} />
          <div>
            <div className="setting-name">TLS certificate fingerprint (SHA-256)</div>
            <div className="sub">
              Generated on this PC. Phones see a one-time warning because no public authority signed it. To verify,
              compare this with the certificate details in the phone’s browser.
            </div>
            <button
              className="fingerprint mono"
              title="Click to copy"
              onClick={() => bridge.copyText(state.server.fingerprint || '').then(() => toast('Fingerprint copied'))}
            >
              {state.server.fingerprint || 'Plain HTTP (development mode)'}
            </button>
          </div>
        </div>
      </section>
      {error && <div className="form-error">{error}</div>}
    </Dialog>
  );
}
