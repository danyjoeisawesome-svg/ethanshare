import { useRef, useState } from 'react';
import { fileCategory, formatBytes, shortHash } from '../../shared/format.js';
import { Icon, categoryIcon } from '../../shared/icons.jsx';

export function ShareCard({ shared, bridge, hasDevices, toast }) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);

  const onDrop = async (e) => {
    e.preventDefault();
    depth.current = 0;
    setOver(false);
    if (!e.dataTransfer.files.length) return;
    // contextBridge can clone File objects but not a FileList, so pass a plain array.
    const n = await bridge.addFiles(Array.from(e.dataTransfer.files));
    if (n) toast(`Shared ${n} item${n > 1 ? 's' : ''} with your phone`, 'success');
  };

  return (
    <div className="card share-card">
      <div className="card-head">
        <div>
          <h2>Send to phone</h2>
          <p className="sub">Shared items appear instantly on every connected phone.</p>
        </div>
        <div className="row-gap">
          <button className="btn sm" onClick={() => bridge.pickFiles()}>
            <Icon name="plus" size={15} /> Files
          </button>
          <button className="btn sm" onClick={() => bridge.pickFolder()}>
            <Icon name="folder" size={15} /> Folder
          </button>
        </div>
      </div>

      <div
        className={`dropzone ${over ? 'over' : ''} ${shared.length ? 'compact' : ''}`}
        onDragEnter={(e) => {
          e.preventDefault();
          depth.current++;
          setOver(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }}
        onDragLeave={() => {
          depth.current = Math.max(0, depth.current - 1);
          if (depth.current === 0) setOver(false);
        }}
        onDrop={onDrop}
      >
        <div className="dropzone-icon">
          <Icon name="upload" size={shared.length ? 20 : 28} />
        </div>
        <div>
          <div className="dropzone-title">{over ? 'Release to share' : 'Drag & drop files or folders here'}</div>
          <div className="sub">
            Any type, any size · folders download as a ZIP{!hasDevices && ' · connect a phone to receive them'}
          </div>
        </div>
      </div>

      {shared.length > 0 && (
        <>
          <ul className="file-list">
            {shared.map((item) => {
              const cat = fileCategory(item.name, item.mime, item.kind);
              return (
                <li key={item.id} className="file-row">
                  <span className={`file-icon ${cat}`}>
                    <Icon name={categoryIcon(cat)} size={19} />
                  </span>
                  <div className="file-main">
                    <div className="truncate file-name" title={item.path}>
                      {item.name}
                    </div>
                    <div className="sub">
                      {item.kind === 'folder'
                        ? `${item.fileCount.toLocaleString()} files · ${formatBytes(item.size)}${item.scanning ? ' · scanning…' : ''}`
                        : formatBytes(item.size)}
                    </div>
                  </div>
                  <HashBadge item={item} bridge={bridge} toast={toast} />
                  <button className="icon-btn danger" onClick={() => bridge.removeShared(item.id)} title="Stop sharing">
                    <Icon name="x" size={16} />
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="list-foot">
            <span className="sub">
              {shared.length} item{shared.length > 1 ? 's' : ''} · {formatBytes(shared.reduce((n, i) => n + i.size, 0))}
            </span>
            <button className="btn sm ghost" onClick={() => bridge.clearShared()}>
              <Icon name="trash" size={14} /> Clear all
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function HashBadge({ item, bridge, toast }) {
  if (item.kind === 'folder') return <span className="chip">ZIP</span>;
  if (item.hashState === 'done') {
    return (
      <button
        className="chip success chip-btn"
        title={`SHA-256 ${item.sha256}\nClick to copy`}
        onClick={() => bridge.copyText(item.sha256).then(() => toast('SHA-256 copied'))}
      >
        <Icon name="shield" size={12} strokeWidth={2.2} /> {shortHash(item.sha256)}
      </button>
    );
  }
  if (item.hashState === 'error') return <span className="chip danger">Unreadable</span>;
  return <span className="chip">Checksumming…</span>;
}
