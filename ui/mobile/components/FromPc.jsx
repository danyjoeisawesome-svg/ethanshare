import { useEffect } from 'react';
import { fileCategory, formatBytes, formatEta, formatSpeed } from '../../shared/format.js';
import { Icon, categoryIcon } from '../../shared/icons.jsx';

const ACTIVE = new Set(['starting', 'downloading', 'retrying', 'saving']);

/** Files the PC shared. `local` = in-page downloads; `downloads` = the PC's view of transfers (SSE). */
export function FromPc({ items, downloads, local, dm, onPreview }) {
  const server = new Map(downloads.filter((t) => t.itemId).map((t) => [t.itemId, t]));
  const all = local.get('all');
  return (
    <section className="m-section">
      <div className="m-section-head">
        <div>
          <h2>From PC</h2>
          <div className="m-muted small">
            {items.length ? `${items.length} item${items.length > 1 ? 's' : ''} · ${formatBytes(items.reduce((n, i) => n + i.size, 0))}` : 'Waiting for files'}
          </div>
        </div>
        {items.length > 1 && !(all && (ACTIVE.has(all.status) || all.status === 'paused')) && (
          <button className="m-link" onClick={() => dm.startAll(items)}>
            <Icon name="archive" size={15} /> Download all
          </button>
        )}
      </div>
      {all && (
        <div className="m-row m-all">
          <span className="m-thumb file-icon archive">
            <Icon name="archive" size={20} />
          </span>
          <div className="m-row-main">
            <div className="m-row-top">
              <span className="truncate m-name">{all.name}</span>
            </div>
            <Status d={all} dm={dm} />
          </div>
          <Actions d={all} dm={dm} start={() => dm.startAll(items)} name="all files" />
        </div>
      )}
      {items.length === 0 ? (
        <div className="m-empty">
          <Icon name="download" size={26} />
          <p>Drag files onto EthanShare on your PC — they’ll appear here instantly.</p>
        </div>
      ) : (
        <ul className="m-list">
          {items.map((item) => {
            const cat = fileCategory(item.name, item.mime, item.kind);
            const d = local.get(item.id);
            return (
              <li key={item.id} className="m-row">
                <button
                  className={`m-thumb file-icon ${cat} ${item.preview ? 'tappable' : ''}`}
                  onClick={() => item.preview && onPreview(item)}
                  disabled={!item.preview}
                  aria-label={item.preview ? `Preview ${item.name}` : undefined}
                >
                  {item.thumb ? <img src={`/api/shared/${item.id}/thumb`} alt="" loading="lazy" /> : <Icon name={categoryIcon(cat)} size={20} />}
                  {item.thumb && cat === 'video' && (
                    <span className="m-thumb-play">
                      <Icon name="play" size={10} strokeWidth={0} />
                    </span>
                  )}
                </button>
                <div className="m-row-main">
                  <div className="m-row-top">
                    <span className="truncate m-name">{item.name}</span>
                  </div>
                  {d ? (
                    <Status d={d} dm={dm} server={server.get(item.id)} />
                  ) : (
                    <div className="m-row-meta">
                      <span>{item.kind === 'folder' ? `Folder · ${item.fileCount} files · ${formatBytes(item.size)}` : formatBytes(item.size)}</span>
                    </div>
                  )}
                </div>
                <Actions d={d} dm={dm} start={() => dm.startItem(item)} name={item.name} />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Status({ d, dm, server }) {
  if (d.status === 'done') {
    return (
      <div className="m-row-meta">
        <span className="ok">
          <Icon name="check" size={13} strokeWidth={2.6} /> Saved to Downloads
        </span>
        <button className="m-link inline" onClick={() => dm.saveAgain(d.key)}>
          Save again
        </button>
      </div>
    );
  }
  if (d.status === 'error') {
    return (
      <div className="m-row-meta">
        <span className="err">{d.error}</span>
      </div>
    );
  }
  // The browser's own downloader (very large file, no private storage): show the PC's progress.
  const native = d.status === 'native';
  const done = native ? server?.bytes || 0 : d.received;
  const total = native ? server?.size || d.size : d.total ?? d.size;
  const speed = native ? server?.speed || 0 : d.speed;
  const pct = total ? Math.min(100, (done / total) * 100) : 0;
  const eta = speed > 0 && total > done ? (total - done) / speed : null;
  const bar = d.status === 'paused' ? 'paused' : 'in';
  const busy = d.status === 'starting' || d.status === 'saving' || (native && server?.status !== 'active');
  let meta;
  if (d.status === 'paused') meta = <span>Paused · {Math.floor(pct)}%</span>;
  else if (d.status === 'retrying') meta = <span>Connection lost · retrying…</span>;
  else if (d.status === 'saving') meta = <span>Saving…</span>;
  else if (d.status === 'starting') meta = <span>Starting…</span>;
  else if (native && server?.status !== 'active') meta = <span>Downloading with your browser…</span>;
  else {
    meta = (
      <>
        <span>{Math.floor(pct)}%</span>
        <span className="m-speed">{formatSpeed(speed)}</span>
        {eta != null && <span>{formatEta(eta)}</span>}
      </>
    );
  }
  return (
    <>
      <div className={`progress ${bar} ${busy ? 'indeterminate' : ''}`}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <div className="m-row-meta">{meta}</div>
    </>
  );
}

function Actions({ d, dm, start, name }) {
  if (d && (ACTIVE.has(d.status) || d.status === 'paused')) {
    return (
      <div className="m-row-actions">
        {d.status === 'paused' ? (
          <button className="icon-btn" onClick={() => dm.resume(d.key)} aria-label="Resume">
            <Icon name="play" size={16} />
          </button>
        ) : (
          <button className="icon-btn" onClick={() => dm.pause(d.key)} aria-label="Pause" disabled={d.status === 'saving'}>
            <Icon name="pause" size={16} />
          </button>
        )}
        <button className="icon-btn danger" onClick={() => dm.cancel(d.key)} aria-label="Cancel">
          <Icon name="x" size={16} />
        </button>
      </div>
    );
  }
  const retry = d?.status === 'error';
  return (
    <button className="m-dl" onClick={start} aria-label={`${retry ? 'Retry' : 'Download'} ${name}`}>
      <Icon name={retry ? 'refresh' : 'download'} size={18} strokeWidth={2} />
    </button>
  );
}

export function PreviewModal({ item, onClose, onDownload }) {
  const src = `/api/shared/${item.id}/download?inline=1`;
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="m-preview" role="dialog" aria-modal="true" aria-label={item.name}>
      <div className="m-preview-bar">
        <span className="truncate">{item.name}</span>
        <button className="icon-btn" onClick={onDownload} aria-label="Download">
          <Icon name="download" />
        </button>
        <button className="icon-btn" onClick={onClose} aria-label="Close">
          <Icon name="x" />
        </button>
      </div>
      <div className="m-preview-body" onClick={(e) => e.target === e.currentTarget && onClose()}>
        {item.preview === 'image' && <img src={src} alt={item.name} />}
        {item.preview === 'video' && <video src={src} controls autoPlay playsInline />}
        {item.preview === 'audio' && <audio src={src} controls autoPlay />}
      </div>
    </div>
  );
}
