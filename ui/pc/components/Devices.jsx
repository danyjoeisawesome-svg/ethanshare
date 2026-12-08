import { Icon } from '../../shared/icons.jsx';
import { timeAgo } from '../../shared/format.js';
import { useNow } from '../../shared/theme.js';

export function DevicesCard({ sessions, bridge }) {
  const now = useNow(1000);
  return (
    <div className="card devices-card">
      <div className="card-head">
        <h2>Connected phones</h2>
        <span className="chip">{sessions.length}</span>
      </div>
      {sessions.length === 0 ? (
        <div className="empty small">
          <Icon name="phone" size={22} />
          <span>No phones connected yet.</span>
        </div>
      ) : (
        <ul className="device-list">
          {sessions.map((s) => {
            const idleLeft = Math.max(0, s.idleExpiresAt - now);
            return (
              <li key={s.handle} className="device">
                <span className="device-icon">
                  <Icon name="phone" size={18} />
                  <span className={`dot ${s.online ? 'live' : ''}`} />
                </span>
                <div className="device-info">
                  <div className="truncate device-name">{s.deviceName}</div>
                  <div className="sub">
                    <span className="mono">{s.ip}</span> ·{' '}
                    {s.busy ? (
                      <span className="accent-text">transferring</span>
                    ) : s.online ? (
                      `auto-disconnect in ${Math.ceil(idleLeft / 60000)} min`
                    ) : (
                      `away · seen ${timeAgo(s.lastActivity, now)}`
                    )}
                  </div>
                </div>
                <button className="btn sm danger" onClick={() => bridge.disconnect(s.handle)} title="Disconnect this phone">
                  <Icon name="power" size={14} /> Disconnect
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
