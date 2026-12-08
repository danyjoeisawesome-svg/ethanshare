import { useCallback, useEffect, useState } from 'react';
import { useTheme } from '../shared/theme.js';
import { api, diag, guessDeviceName } from './api.js';
import { Home } from './components/Home.jsx';
import { MessageScreen, PinScreen, WelcomeScreen } from './components/Pairing.jsx';

// Never leave the pairing token in the address bar or browser history.
const stripHash = () => window.location.hash && window.history.replaceState(null, '', window.location.pathname);

const REASONS = {
  pc: ['Disconnected', 'The PC ended this connection.'],
  phone: ['Disconnected', 'You disconnected this phone.'],
  idle: ['Session timed out', 'You were disconnected after a period of inactivity.'],
  expired: ['Session expired', 'For your security, sessions expire after a while.'],
  pc_closed: ['PC went offline', 'EthanShare was closed on the PC.'],
  pc_restarted: ['PC restarted', 'EthanShare restarted its server on the PC.'],
  pc_stopped: ['Sharing stopped', 'The PC stopped sharing.'],
};

export default function App() {
  const theme = useTheme();
  const [phase, setPhase] = useState('boot'); // boot | welcome | pairing | pin | home | message
  const [pairing, setPairing] = useState(null);
  const [session, setSession] = useState(null);
  const [message, setMessage] = useState(null);

  const showMessage = useCallback((title, text, kind = 'info') => {
    setMessage({ title, text, kind });
    setPhase('message');
  }, []);

  const onSessionLost = useCallback(
    (reason) => {
      const [title, text] = REASONS[reason] || REASONS.expired;
      setSession(null);
      showMessage(title, `${text} Scan the QR code on the PC to connect again.`, 'disconnected');
    },
    [showMessage],
  );

  const startPairing = useCallback(
    async (token) => {
      stripHash();
      setPhase('pairing');
      try {
        const deviceName = await guessDeviceName();
        const r = await api('POST', '/api/pair/start', { token, deviceName });
        setPairing({ ...r, deviceName });
        setPhase('pin');
      } catch (err) {
        showMessage('Couldn’t start pairing', err.message, 'error');
      }
    },
    [showMessage],
  );

  useEffect(() => {
    (async () => {
      const token = new URLSearchParams(window.location.hash.slice(1)).get('t');
      stripHash();

      let info = null;
      try {
        info = await api('GET', '/api/info');
      } catch {
        showMessage('Can’t reach your PC', 'Make sure the phone and PC are on the same Wi-Fi (or hotspot) and EthanShare is open.', 'error');
        return;
      }
      diag.enabled = !!info.debug;
      if (info.paired) {
        setSession({ pcName: info.pcName, deviceName: info.deviceName, config: info.config });
        setPhase('home');
        return;
      }
      if (!token) {
        setPhase('welcome');
        return;
      }
      startPairing(token);
    })();
  }, [showMessage, startPairing]);

  const submitPin = async (pin) => {
    try {
      const r = await api('POST', '/api/pair/verify', { pairingId: pairing.pairingId, pin });
      setSession(r);
      setPhase('home');
      return null;
    } catch (err) {
      if (err.code === 'wrong_pin') return err.message;
      showMessage(err.code === 'pairing_rejected' ? 'Connection declined' : 'Pairing failed', err.message, 'error');
      return null;
    }
  };

  if (phase === 'home' && session) return <Home session={session} setSession={setSession} theme={theme} onSessionLost={onSessionLost} />;
  if (phase === 'pin' && pairing) return <PinScreen pairing={pairing} onSubmit={submitPin} />;
  if (phase === 'message' && message) return <MessageScreen {...message} />;
  if (phase === 'welcome') return <WelcomeScreen />;
  return <MessageScreen title={phase === 'pairing' ? 'Connecting…' : 'Loading…'} kind="loading" />;
}
