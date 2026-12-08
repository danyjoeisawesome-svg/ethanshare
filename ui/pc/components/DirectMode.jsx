import { Icon } from '../../shared/icons.jsx';
import { Dialog } from './Dialog.jsx';

export function DirectModeDialog({ state, bridge, onClose }) {
  const hotspots = state.server.addresses.filter((a) => a.kind === 'hotspot');
  const platform = bridge.platform;
  return (
    <Dialog title="Direct mode — no router needed" onClose={onClose} width={600}>
      <p className="lead">
        EthanShare only needs the PC and phone on the same local link. When there is no shared Wi-Fi, create one between
        the two devices. Files never leave that link and never use mobile data.
      </p>

      <div className="direct-grid">
        <div className="direct-option">
          <div className="direct-head">
            <span className="direct-icon">
              <Icon name="phone" />
            </span>
            <b>Option A · Phone hotspot</b>
          </div>
          <ol>
            <li>On the phone, turn on <i>Personal Hotspot</i> (iPhone) or <i>Mobile hotspot</i> (Android).</li>
            <li>Connect this PC to that Wi-Fi network.</li>
            <li>Pick the <b>Hotspot</b> address under Network and scan the QR code.</li>
          </ol>
        </div>
        <div className="direct-option">
          <div className="direct-head">
            <span className="direct-icon">
              <Icon name="hotspot" />
            </span>
            <b>Option B · PC hotspot</b>
          </div>
          <ol>
            <li>Turn on the PC’s hotspot{platform === 'win32' ? ' (Windows Mobile hotspot)' : platform === 'darwin' ? ' (Internet Sharing)' : ''}.</li>
            <li>Join it from the phone’s Wi-Fi settings.</li>
            <li>Pick the <b>Hotspot</b> address (usually 192.168.137.1 on Windows) and scan.</li>
          </ol>
          {(platform === 'win32' || platform === 'darwin') && (
            <button className="btn sm" onClick={() => bridge.openHotspotSettings()}>
              <Icon name="external" size={14} /> Open hotspot settings
            </button>
          )}
        </div>
      </div>

      <div className="detected">
        <Icon name={hotspots.length ? 'check' : 'info'} size={16} />
        {hotspots.length ? (
          <span>
            Hotspot link detected: <b className="mono">{hotspots.map((h) => h.address).join(', ')}</b> — select it under Network.
          </span>
        ) : (
          <span>No hotspot link detected yet. This list refreshes automatically every few seconds.</span>
        )}
      </div>
      <p className="sub note">
        Wi-Fi Direct and Bluetooth need a native companion app (browsers can’t use them). The protocol is documented in
        docs/PROTOCOL.md so one can be added without changing the PC side.
      </p>
    </Dialog>
  );
}
