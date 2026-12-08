import { useEffect, useRef, useState } from 'react';
import { Icon, Logo } from '../shared/icons.jsx';
import { useTheme } from '../shared/theme.js';
import { ActivityCard } from './components/Activity.jsx';
import { DevicesCard } from './components/Devices.jsx';
import { DirectModeDialog } from './components/DirectMode.jsx';
import { PairingCard } from './components/Pairing.jsx';
import { SettingsDialog } from './components/Settings.jsx';
import { ShareCard } from './components/Share.jsx';
import { SpeedStrip } from './components/SpeedStrip.jsx';

const bridge = window.ethanshare;

export default function App() {
  const theme = useTheme();
  const [state, setState] = useState(null);
  const [history, setHistory] = useState([]);
  const [dialog, setDialog] = useState(null); // 'settings' | 'direct' | null
  const [toasts, setToasts] = useState([]);
  const knownSessions = useRef(null);

  useEffect(() => {
    if (!bridge) return undefined;
    bridge.getState().then(setState);
    bridge.getHistory().then(setHistory);
    const offState = bridge.onState(setState);
    const offHistory = bridge.onHistory(setHistory);
    return () => {
      offState();
      offHistory();
    };
  }, []);

  // Toast when a phone finishes pairing.
  useEffect(() => {
    if (!state) return;
    const handles = new Set(state.sessions.map((s) => s.handle));
    if (knownSessions.current) {
      for (const s of state.sessions) {
        if (!knownSessions.current.has(s.handle)) toast(`${s.deviceName} connected`, 'success');
      }
    }
    knownSessions.current = handles;
  }, [state]);

  function toast(text, kind = 'info') {
    const id = Math.random().toString(36).slice(2);
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3500);
  }

  if (!bridge) {
    return (
      <div className="splash">
        <Logo size={44} />
        <p>The EthanShare dashboard must be opened from the desktop app.</p>
      </div>
    );
  }
  if (!state) {
    return (
      <div className="splash">
        <Logo size={44} />
        <p>Starting secure server…</p>
      </div>
    );
  }

  const addr = state.server.addresses.find((a) => a.address === state.server.address);
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <Logo size={30} />
          <div>
            <h1>EthanShare</h1>
            <span>{state.server.pcName}</span>
          </div>
        </div>
        <div className="topbar-status">
          <span className={`dot ${state.server.running ? 'live' : ''}`} />
          <span>
            {state.server.running ? 'Ready' : 'Sharing stopped'} · <span className="mono">{state.server.address}:{state.server.port}</span>
          </span>
          {addr && <span className="chip">{kindLabel(addr.kind)}</span>}
          <span className="chip success" title="All traffic is encrypted with TLS">
            <Icon name="lock" size={12} strokeWidth={2.2} /> {state.server.protocol === 'https' ? 'TLS encrypted' : 'Dev mode (HTTP)'}
          </span>
        </div>
        <div className="topbar-actions">
          <button
            className={`btn sm ${state.sharing ? 'danger' : 'primary'}`}
            onClick={() => bridge.setSharing(!state.sharing).catch((err) => toast(err.message, 'error'))}
            title={state.sharing ? 'Disconnect every phone and close the network port' : 'Let phones connect again'}
          >
            <Icon name="power" size={14} /> {state.sharing ? 'Stop sharing' : 'Start sharing'}
          </button>
          <button className="icon-btn" onClick={theme.toggle} title={theme.resolved === 'dark' ? 'Light theme' : 'Dark theme'}>
            <Icon name={theme.resolved === 'dark' ? 'sun' : 'moon'} />
          </button>
          <button className="icon-btn" onClick={() => setDialog('settings')} title="Settings">
            <Icon name="sliders" />
          </button>
        </div>
      </header>

      <main className="layout">
        <aside className="col-left">
          <PairingCard state={state} bridge={bridge} onDirectMode={() => setDialog('direct')} toast={toast} />
          <DevicesCard sessions={state.sessions} bridge={bridge} />
        </aside>
        <section className="col-main">
          <SpeedStrip transfers={state.transfers} sessions={state.sessions} />
          <ShareCard shared={state.shared} bridge={bridge} hasDevices={state.sessions.length > 0} toast={toast} />
          <ActivityCard transfers={state.transfers.items} history={history} historyMode={state.settings.historyMode} bridge={bridge} toast={toast} />
        </section>
      </main>

      {dialog === 'settings' && <SettingsDialog state={state} bridge={bridge} onClose={() => setDialog(null)} toast={toast} />}
      {dialog === 'direct' && <DirectModeDialog state={state} bridge={bridge} onClose={() => setDialog(null)} />}

      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            <Icon name={t.kind === 'success' ? 'check' : t.kind === 'error' ? 'alert' : 'info'} size={16} />
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

export function kindLabel(kind) {
  return { wifi: 'Wi-Fi', ethernet: 'Ethernet', hotspot: 'Hotspot / Direct', virtual: 'Virtual adapter', other: 'Network' }[kind] || 'Network';
}
