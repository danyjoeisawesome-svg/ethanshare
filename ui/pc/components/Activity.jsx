import { useState } from 'react';
import { clockTime, fileCategory, formatBytes, formatDuration, formatEta, formatSpeed, shortHash } from '../../shared/format.js';
import { Icon, categoryIcon } from '../../shared/icons.jsx';

const STATUS = {
  active: ['accent', 'Transferring'],
  verifying: ['accent', 'Verifying SHA-256'],
  paused: ['warn', 'Paused on phone'],
  interrupted: ['warn', 'Interrupted'],
  done: ['success', 'Complete'],
  cancelled: ['', 'Cancelled'],
  error: ['danger', 'Failed'],
};

export function ActivityCard({ transfers, history, historyMode, bridge, toast }) {
  const [tab, setTab] = useState('live');
  const live = transfers.length;
  return (
    <div className="card activity-card">
      <div className="card-head">
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'live'} className={tab === 'live' ? 'on' : ''} onClick={() => setTab('live')}>
            Transfers {live > 0 && <span className="tab-count">{live}</span>}
          </button>
          <button role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? 'on' : ''} onClick={() => setTab('history')}>
            History {history.length > 0 && <span className="tab-count muted">{history.length}</span>}
          </button>
        </div>
        {tab === 'history' ? (
          <div className="row-gap">
            <button className="btn sm ghost" onClick={() => bridge.openReceiveDir()}>
              <Icon name="folderOpen" size={15} /> Received files
            </button>
            {history.length > 0 && (
              <button className="btn sm ghost" onClick={() => bridge.clearHistory()}>
                <Icon name="trash" size={14} /> Clear
              </button>
            )}
          </div>
        ) : null}
      </div>
      {tab === 'live' ? <LiveList transfers={transfers} bridge={bridge} /> : <HistoryList history={history} historyMode={historyMode} bridge={bridge} toast={toast} />}
    </div>
  );
}

function LiveList({ transfers, bridge }) {
  if (!transfers.length) {
    return (
      <div className="empty">
        <Icon name="bolt" size={26} />
        <div>
          <b>Nothing transferring right now</b>
          <div className="sub">Phone uploads and downloads show up here with live speed and progress.</div>
        </div>
      </div>
    );
  }
  return (
    <ul className="transfer-list">
      {[...transfers].reverse().map((t) => {
        const pct = t.size ? Math.min(100, (t.bytes / t.size) * 100) : t.status === 'done' ? 100 : 0;
        const [chipCls, label] = STATUS[t.status] || ['', t.status];
        const name = t.name.split('/').pop();
        const cat = fileCategory(name);
        const barCls = t.status === 'done' ? 'done' : t.status === 'error' ? 'error' : t.status === 'paused' || t.status === 'interrupted' ? 'paused' : t.direction === 'incoming' ? 'in' : '';
        return (
          <li key={t.id} className="transfer">
            <span className={`file-icon ${cat}`}>
              <Icon name={categoryIcon(cat)} size={19} />
              <span className={`dir-badge ${t.direction === 'incoming' ? 'in' : 'out'}`}>
                <Icon name={t.direction === 'incoming' ? 'arrowDown' : 'arrowUp'} size={10} strokeWidth={3} />
              </span>
            </span>
            <div className="transfer-main">
              <div className="transfer-top">
                <span className="truncate file-name" title={t.name}>
                  {name}
                </span>
                <span className={`chip ${chipCls}`}>{label}</span>
              </div>
              <div className={`progress ${barCls} ${t.status === 'verifying' ? 'indeterminate' : ''}`}>
                <span style={{ width: `${pct}%` }} />
              </div>
              <div className="transfer-meta sub">
                <span>
                  {t.direction === 'incoming' ? 'from' : 'to'} {t.deviceName}
                </span>
                <span>
                  {formatBytes(t.bytes)} / {formatBytes(t.size)}
                </span>
                {t.status === 'active' && <span className="speed">{formatSpeed(t.speed)}</span>}
                {t.status === 'active' && t.etaSeconds != null && <span>{formatEta(t.etaSeconds)}</span>}
                {t.error && <span className="danger-text">{t.error}</span>}
              </div>
            </div>
            {(t.status === 'active' || t.status === 'paused') && (
              <button className="icon-btn danger" title="Cancel transfer" onClick={() => bridge.cancelTransfer(t.id)}>
                <Icon name="x" size={16} />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function HistoryList({ history, historyMode, bridge, toast }) {
  if (!history.length) {
    return (
      <div className="empty">
        <Icon name="clock" size={26} />
        <div>
          <b>{historyMode === 'off' ? 'History is turned off' : 'No transfers yet'}</b>
          <div className="sub">
            {historyMode === 'off'
              ? 'Turn it back on in Settings → Privacy.'
              : historyMode === 'session'
                ? 'Completed transfers are listed here until EthanShare closes.'
                : 'Completed transfers are listed here with their SHA-256 checksum.'}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="history-wrap">
      <table className="history">
        <thead>
          <tr>
            <th />
            <th>File</th>
            <th>Device</th>
            <th className="num">Size</th>
            <th className="num">Avg speed</th>
            <th>SHA-256</th>
            <th>When</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {history.map((h) => {
            const cat = fileCategory(h.name);
            const avg = h.durationMs > 0 ? (h.size / h.durationMs) * 1000 : 0;
            return (
              <tr key={h.id}>
                <td>
                  <span className={`chip ${h.direction === 'incoming' ? 'in' : 'out'}`} title={h.direction === 'incoming' ? 'Received' : 'Sent'}>
                    <Icon name={h.direction === 'incoming' ? 'arrowDown' : 'arrowUp'} size={12} strokeWidth={2.6} />
                  </span>
                </td>
                <td className="cell-file">
                  <span className={`file-icon sm ${cat}`}>
                    <Icon name={categoryIcon(cat)} size={15} />
                  </span>
                  <span className="truncate" title={h.displayPath}>
                    {h.displayPath || h.name}
                  </span>
                </td>
                <td className="truncate">{h.deviceName}</td>
                <td className="num">{formatBytes(h.size)}</td>
                <td className="num">{avg ? formatSpeed(avg) : '—'}</td>
                <td>
                  {h.sha256 ? (
                    <button
                      className="hash-btn mono"
                      title={`${h.sha256}\nClick to copy`}
                      onClick={() => bridge.copyText(h.sha256).then(() => toast('SHA-256 copied'))}
                    >
                      {shortHash(h.sha256)}
                    </button>
                  ) : (
                    <span className="sub">—</span>
                  )}
                </td>
                <td className="sub" title={new Date(h.finishedAt).toLocaleString()}>
                  {clockTime(h.finishedAt)} · {formatDuration(h.durationMs)}
                </td>
                <td>
                  {h.path && (
                    <button className="icon-btn" title="Show in folder" onClick={() => bridge.showHistoryItem(h.id)}>
                      <Icon name="folderOpen" size={16} />
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
