import { useEffect, useMemo, useRef, useState } from 'react';
import { fileCategory, formatBytes, formatEta, formatSpeed, shortHash } from '../../shared/format.js';
import { Icon, Logo, categoryIcon } from '../../shared/icons.jsx';
import { Switch } from '../../shared/Switch.jsx';
import { IN_APP_BROWSER, api } from '../api.js';
import { thumbFor } from '../thumbs.js';
import { DownloadManager, cleanupTemp } from '../downloader.js';
import { UploadManager } from '../uploader.js';
import { FromPc, PreviewModal } from './FromPc.jsx';

export function Home({ session, setSession, theme, onSessionLost }) {
  const [uploads, setUploads] = useState([]);
  const [shared, setShared] = useState([]);
  const [downloads, setDownloads] = useState([]);
  const [online, setOnline] = useState(true);
  const [preview, setPreview] = useState(null);
  const configRef = useRef(session.config);
  configRef.current = session.config || configRef.current;
  const lostRef = useRef(onSessionLost);
  lostRef.current = onSessionLost;

  const manager = useMemo(
    () =>
      new UploadManager({
        getConfig: () => configRef.current || { parallelStreams: 4 },
        onChange: setUploads,
        onSessionLost: () => {
          manager.suspendAll('Disconnected');
          lostRef.current('expired');
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [localDownloads, setLocalDownloads] = useState(() => new Map());
  const dm = useMemo(() => new DownloadManager({ onChange: setLocalDownloads, onSessionLost: () => lostRef.current('expired') }), []);
  useEffect(() => {
    cleanupTemp();
    return () => dm.abortAll();
  }, [dm]);

  // Live updates from the PC (Server-Sent Events: works everywhere, rides the same TLS connection).
  useEffect(() => {
    let es;
    let retryTimer;
    let closed = false;
    const connect = () => {
      es = new EventSource('/api/events');
      es.onopen = () => setOnline(true);
      es.addEventListener('hello', (e) => setSession((s) => ({ ...s, ...JSON.parse(e.data) })));
      es.addEventListener('shared', (e) => setShared(JSON.parse(e.data).items));
      es.addEventListener('transfers', (e) => setDownloads(JSON.parse(e.data).items));
      es.addEventListener('upload-verified', (e) => {
        const d = JSON.parse(e.data);
        manager.markVerified(d.uploadId, d.sha256, d.savedAs);
      });
      es.addEventListener('upload-cancelled', (e) => manager.markCancelledByPc(JSON.parse(e.data).uploadId));
      es.addEventListener('revoked', (e) => {
        closed = true;
        es.close();
        manager.suspendAll('Disconnected');
        lostRef.current(JSON.parse(e.data).reason);
      });
      es.onerror = async () => {
        setOnline(false);
        if (es.readyState !== EventSource.CLOSED || closed) return; // browser is retrying by itself
        const info = await api('GET', '/api/info').catch(() => null);
        if (info && !info.paired) {
          manager.suspendAll('Disconnected');
          lostRef.current('expired');
        } else {
          retryTimer = setTimeout(connect, 3000);
        }
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retryTimer);
      es?.close();
    };
  }, [manager, setSession]);

  // Keep the screen awake while transferring (phones suspend background pages).
  const transferring = uploads.some((u) => ['queued', 'preparing', 'uploading', 'finishing'].includes(u.status)) || downloads.some((d) => d.status === 'active') || dm.busy;
  useEffect(() => {
    if (!transferring || !('wakeLock' in navigator)) return undefined;
    let lock = null;
    let cancelled = false;
    const acquire = async () => {
      try {
        lock = await navigator.wakeLock.request('screen');
        if (cancelled) lock.release();
      } catch {
        // not allowed (battery saver etc.)
      }
    };
    const onVisible = () => document.visibilityState === 'visible' && acquire();
    acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      lock?.release().catch(() => {});
    };
  }, [transferring]);

  // Warn before leaving the page mid-upload.
  useEffect(() => {
    if (!transferring) return undefined;
    const h = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [transferring]);

  const disconnect = async () => {
    if (transferring && !window.confirm('Transfers are still running. Disconnect anyway?')) return;
    manager.suspendAll('Disconnected');
    await api('POST', '/api/session/disconnect').catch(() => {});
    onSessionLost('phone');
  };

  return (
    <div className="m-app">
      <header className="m-top">
        <Logo size={32} />
        <div className="m-top-text">
          <div className="m-title">EthanShare</div>
          <div className="m-sub">
            <span className={`dot ${online ? 'live' : ''}`} />
            <span className="truncate">{online ? `Connected to ${session.pcName}` : 'Reconnecting…'}</span>
          </div>
        </div>
        <button className="icon-btn" onClick={theme.toggle} aria-label="Toggle theme">
          <Icon name={theme.resolved === 'dark' ? 'sun' : 'moon'} />
        </button>
        <button className="m-disconnect" onClick={disconnect} aria-label="Disconnect">
          <Icon name="power" size={16} />
          <span>Disconnect</span>
        </button>
      </header>

      <main className="m-main">
        {IN_APP_BROWSER && (
          <div className="m-note warn">
            <Icon name="alert" size={15} /> If downloads don’t start in this app’s built-in browser, scan the QR code with Chrome instead.
          </div>
        )}
        <SendPanel manager={manager} />
        {uploads.length > 0 && <UploadQueue items={uploads} manager={manager} />}
        <FromPc items={shared} downloads={downloads} local={localDownloads} dm={dm} onPreview={setPreview} />
      </main>

      <footer className="m-foot">
        <Icon name="lock" size={13} /> Encrypted with TLS on your local network · nothing goes through the cloud
      </footer>

      {preview && <PreviewModal item={preview} onClose={() => setPreview(null)} onDownload={() => dm.startItem(preview)} />}
    </div>
  );
}

// ---------------------------------------------------------------------------

const STRIP_KEY = 'ethanshare-strip-location';

function SendPanel({ manager }) {
  const files = useRef(null);
  const media = useRef(null);
  const folder = useRef(null);
  const [strip, setStrip] = useState(() => {
    try {
      return localStorage.getItem(STRIP_KEY) === '1';
    } catch {
      return false;
    }
  });
  const setStripPref = (v) => {
    setStrip(v);
    try {
      localStorage.setItem(STRIP_KEY, v ? '1' : '0');
    } catch {
      // private mode: remembered for this visit only
    }
  };
  const [dirSupported] = useState(() => 'webkitdirectory' in document.createElement('input') && !/iPhone|iPad/.test(navigator.userAgent));

  const pick = (e) => {
    const list = Array.from(e.target.files || []);
    if (list.length) manager.add(list.map((file) => ({ file, relativePath: file.webkitRelativePath || '', strip })));
    e.target.value = '';
  };

  return (
    <section className="m-send">
      <button className="m-send-btn" onClick={() => files.current.click()}>
        <span className="m-send-icon">
          <Icon name="upload" size={26} strokeWidth={2} />
        </span>
        <span>
          <span className="m-send-title">Send Files</span>
          <span className="m-send-sub">Any type, any size — straight to your PC</span>
        </span>
      </button>
      <div className="m-send-row">
        <button className="m-btn" onClick={() => media.current.click()}>
          <Icon name="image" size={17} /> Photos & videos
        </button>
        {dirSupported && (
          <button className="m-btn" onClick={() => folder.current.click()}>
            <Icon name="folder" size={17} /> Folder
          </button>
        )}
      </div>
      <div className="m-send-opt">
        <Switch checked={strip} onChange={setStripPref} label="Remove location from photos" />
      </div>
      <input ref={files} type="file" multiple hidden onChange={pick} />
      <input ref={media} type="file" multiple accept="image/*,video/*" hidden onChange={pick} />
      <input ref={folder} type="file" multiple hidden onChange={pick} {...{ webkitdirectory: '', directory: '' }} />
    </section>
  );
}

// ---------------------------------------------------------------------------

const UP_STATUS = {
  queued: 'Waiting…',
  preparing: 'Preparing…',
  uploading: null,
  finishing: 'Finishing…',
  verifying: 'Verifying SHA-256 on PC…',
  paused: 'Paused',
  done: 'Saved on PC',
  cancelled: 'Cancelled',
  error: 'Failed',
};

function UploadQueue({ items, manager }) {
  const active = items.filter((u) => ['queued', 'preparing', 'uploading', 'finishing', 'verifying'].includes(u.status));
  const done = items.filter((u) => u.status === 'done').length;
  const speed = items.reduce((n, u) => n + (u.status === 'uploading' ? u.speed : 0), 0);
  const total = items.reduce((n, u) => n + u.size, 0);
  const sent = items.reduce((n, u) => n + (u.status === 'done' ? u.size : u.bytes), 0);
  return (
    <section className="m-section">
      <div className="m-section-head">
        <div>
          <h2>Sending to PC</h2>
          <div className="m-muted small">
            {done}/{items.length} done · {formatBytes(sent)} of {formatBytes(total)}
            {active.length > 0 && speed > 0 && <b className="m-speed"> · {formatSpeed(speed)}</b>}
          </div>
        </div>
        {items.some((u) => u.status === 'done' || u.status === 'cancelled') && (
          <button className="m-link" onClick={() => manager.clearFinished()}>
            Clear done
          </button>
        )}
      </div>
      <ul className="m-list">
        {items.map((u) => (
          <UploadRow key={u.id} u={u} manager={manager} />
        ))}
      </ul>
    </section>
  );
}

function UploadRow({ u, manager }) {
  const cat = fileCategory(u.name, u.file.type);
  const pct = u.size ? (u.bytes / u.size) * 100 : u.status === 'done' ? 100 : 0;
  const bar = u.status === 'done' ? 'done' : u.status === 'error' ? 'error' : u.status === 'paused' ? 'paused' : '';
  const etaSec = u.speed > 0 ? (u.size - u.bytes) / u.speed : null;
  return (
    <li className="m-row">
      <Thumb file={u.file} cat={cat} />
      <div className="m-row-main">
        <div className="m-row-top">
          <span className="truncate m-name">{u.relativePath || u.name}</span>
          <span className="m-size">{formatBytes(u.size)}</span>
        </div>
        <div className={`progress ${bar} ${['preparing', 'finishing', 'verifying'].includes(u.status) ? 'indeterminate' : ''}`}>
          <span style={{ width: `${Math.max(pct, u.status === 'uploading' ? 1 : 0)}%` }} />
        </div>
        <div className="m-row-meta">
          {u.status === 'uploading' ? (
            <>
              <span>{Math.floor(pct)}%</span>
              <span className="m-speed">{formatSpeed(u.speed)}</span>
              {etaSec != null && <span>{formatEta(etaSec)}</span>}
            </>
          ) : u.status === 'done' ? (
            <span className="ok">
              <Icon name="check" size={13} strokeWidth={2.6} /> Saved{u.locationRemoved ? ' · location removed' : ''} · SHA-256 {shortHash(u.sha256)}
            </span>
          ) : (
            <span className={u.status === 'error' ? 'err' : ''}>{u.error && u.status !== 'cancelled' ? u.error : UP_STATUS[u.status]}</span>
          )}
        </div>
      </div>
      <div className="m-row-actions">
        {['uploading', 'preparing', 'queued'].includes(u.status) && (
          <button className="icon-btn" onClick={() => manager.pause(u.id)} aria-label="Pause">
            <Icon name="pause" size={16} />
          </button>
        )}
        {u.status === 'paused' && (
          <button className="icon-btn" onClick={() => manager.resume(u.id)} aria-label="Resume">
            <Icon name="play" size={16} />
          </button>
        )}
        {u.status === 'error' && (
          <button className="icon-btn" onClick={() => manager.retry(u.id)} aria-label="Retry">
            <Icon name="refresh" size={16} />
          </button>
        )}
        {!['done', 'verifying', 'finishing'].includes(u.status) && (
          <button className="icon-btn danger" onClick={() => (u.status === 'cancelled' || u.status === 'error' ? manager.remove(u.id) : manager.cancel(u.id))} aria-label="Cancel">
            <Icon name="x" size={16} />
          </button>
        )}
      </div>
    </li>
  );
}

function Thumb({ file, cat }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    let alive = true;
    if (cat === 'image' || cat === 'video') thumbFor(file).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [file, cat]);
  return (
    <span className={`m-thumb file-icon ${cat}`}>
      {url ? <img src={url} alt="" /> : <Icon name={categoryIcon(cat)} size={20} />}
      {url && cat === 'video' && (
        <span className="m-thumb-play">
          <Icon name="play" size={10} strokeWidth={0} />
        </span>
      )}
    </span>
  );
}
