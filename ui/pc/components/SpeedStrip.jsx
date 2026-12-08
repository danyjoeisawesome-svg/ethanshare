import { formatSpeed } from '../../shared/format.js';
import { Icon } from '../../shared/icons.jsx';

/** Live throughput with a 60-second sparkline (incoming = teal, outgoing = violet). */
export function SpeedStrip({ transfers, sessions }) {
  const hist = transfers.history.length ? transfers.history : [[0, 0]];
  const max = Math.max(1024 * 1024, ...hist.flat());
  const W = 600;
  const H = 56;
  const step = W / 59;
  const offset = 60 - hist.length;
  const line = (idx) =>
    hist.map((s, i) => `${((offset + i) * step).toFixed(1)},${(H - 3 - (s[idx] / max) * (H - 8)).toFixed(1)}`).join(' ');
  const area = (idx) => `${(offset * step).toFixed(1)},${H} ${line(idx)} ${W},${H}`;
  const active = transfers.items.filter((t) => t.status === 'active').length;

  return (
    <div className="card speed-card">
      <div className="speed-stats">
        <Stat icon="arrowDown" cls="in" label="Receiving" value={formatSpeed(transfers.inBps)} />
        <Stat icon="arrowUp" cls="out" label="Sending" value={formatSpeed(transfers.outBps)} />
        <div className="stat">
          <span className="stat-label">Active transfers</span>
          <span className="stat-value">{active}</span>
        </div>
        <div className="stat">
          <span className="stat-label">Phones</span>
          <span className="stat-value">{sessions.length}</span>
        </div>
      </div>
      <svg className="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        <polygon points={area(0)} className="spark-in-area" />
        <polygon points={area(1)} className="spark-out-area" />
        <polyline points={line(0)} className="spark-in" />
        <polyline points={line(1)} className="spark-out" />
      </svg>
    </div>
  );
}

function Stat({ icon, cls, label, value }) {
  return (
    <div className="stat">
      <span className="stat-label">
        <span className={`stat-icon ${cls}`}>
          <Icon name={icon} size={12} strokeWidth={2.4} />
        </span>
        {label}
      </span>
      <span className="stat-value">{value}</span>
    </div>
  );
}
