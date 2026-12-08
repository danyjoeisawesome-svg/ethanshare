import { Icon } from '../../shared/icons.jsx';
import { useNow } from '../../shared/theme.js';
import { kindLabel } from '../App.jsx';

const TOKEN_TTL = 120;

export function PairingCard({ state, bridge, onDirectMode, toast }) {
  const now = useNow(500);
  const { pairing, server } = state;
  const pending = pairing.pending[pairing.pending.length - 1];
  const selected = server.addresses.find((a) => a.address === server.address);
  const secsLeft = Math.max(0, Math.ceil((pairing.tokenExpiresAt - now) / 1000));
  const frac = Math.min(1, secsLeft / TOKEN_TTL);
  const C = 2 * Math.PI * 15;

  return (
    <div className="card pairing-card">
      <div className="card-head">
        <div>
          <h2>Connect a phone</h2>
          <p className="sub">No app needed — just the camera.</p>
        </div>
        {!pending && state.sharing && (
          <button className="icon-btn" onClick={() => bridge.regenerateQr()} title="New code">
            <Icon name="refresh" />
          </button>
        )}
      </div>

      {!state.sharing ? (
        <Stopped onStart={() => bridge.setSharing(true).catch((err) => toast(err.message, 'error'))} />
      ) : pending ? (
        <PinView pending={pending} now={now} bridge={bridge} />
      ) : (
        <>
          <div className="qr-frame">
            {pairing.qrDataUrl ? <img className="qr" src={pairing.qrDataUrl} alt="Pairing QR code" draggable="false" /> : <div className="qr" />}
            <span className="qr-corner tl" />
            <span className="qr-corner tr" />
            <span className="qr-corner bl" />
            <span className="qr-corner br" />
          </div>
          <div className="qr-meta">
            <svg width="18" height="18" viewBox="0 0 36 36" className="ring" aria-hidden="true">
              <circle cx="18" cy="18" r="15" className="ring-bg" />
              <circle cx="18" cy="18" r="15" className="ring-fg" strokeDasharray={C} strokeDashoffset={C * (1 - frac)} />
            </svg>
            <span>
              Single-use code · refreshes in <b>{secsLeft}s</b>
            </span>
          </div>
          <ol className="steps">
            <li>Open the camera on your phone and scan the code.</li>
            <li>Accept the “not private” warning once — it’s this PC’s own certificate.</li>
            <li>Type the 6-digit PIN that appears here.</li>
          </ol>
        </>
      )}

      <div className="net-row">
        <label className="field-label" htmlFor="net-select">
          <Icon name={server.addresses.find((a) => a.address === server.address)?.kind === 'hotspot' ? 'hotspot' : 'wifi'} size={15} />
          Network
        </label>
        <select
          id="net-select"
          className="select"
          value={server.address || ''}
          onChange={(e) => bridge.updateSettings({ preferredAddress: e.target.value }).catch((err) => toast(err.message, 'error'))}
        >
          {server.addresses.length === 0 && <option value="">No network found</option>}
          {server.addresses.map((a) => (
            <option key={a.address} value={a.address}>
              {a.address} — {kindLabel(a.kind)} ({a.name})
            </option>
          ))}
        </select>
        {selected?.category === 'Public' && (
          <div className="net-warn">
            <Icon name="alert" size={14} />
            <span>
              Windows marks this network as <b>Public</b>, so other devices on it can reach this PC. Connecting still needs the QR
              code and PIN, but only share on networks you trust.
            </span>
          </div>
        )}
      </div>
      <button className="link-btn" onClick={onDirectMode}>
        <Icon name="hotspot" size={15} /> No shared Wi-Fi? Use Direct mode
      </button>
    </div>
  );
}

function PinView({ pending, now, bridge }) {
  const left = Math.max(0, Math.ceil((pending.expiresAt - now) / 1000));
  return (
    <div className="pin-view">
      <div className="pin-device">
        <span className="pin-device-icon">
          <Icon name="phone" size={18} />
        </span>
        <div>
          <b>{pending.deviceName}</b> wants to connect
          <div className="sub mono">{pending.ip}</div>
        </div>
      </div>
      <div className="pin-label">Enter this PIN on the phone</div>
      <div className="pin-digits" aria-label={`PIN ${pending.pin.split('').join(' ')}`}>
        {pending.pin.split('').map((d, i) => (
          <span key={i} className={i === 2 ? 'gap' : undefined}>
            {d}
          </span>
        ))}
      </div>
      <div className="pin-foot">
        <span className="sub">
          Expires in {left}s{pending.attempts > 0 && <span className="warn-text"> · {pending.attempts} wrong attempt{pending.attempts > 1 ? 's' : ''}</span>}
        </span>
        <button className="btn sm danger" onClick={() => bridge.rejectPairing(pending.id)}>
          Decline
        </button>
      </div>
    </div>
  );
}

function Stopped({ onStart }) {
  return (
    <div className="stopped">
      <span className="stopped-icon">
        <Icon name="power" size={24} />
      </span>
      <b>Sharing is off</b>
      <span className="sub">Nothing is listening on the network, and every phone was disconnected.</span>
      <button className="btn primary" onClick={onStart}>
        Start sharing
      </button>
    </div>
  );
}
