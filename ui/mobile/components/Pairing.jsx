import { useEffect, useRef, useState } from 'react';
import { Icon, Logo } from '../../shared/icons.jsx';
import { useNow } from '../../shared/theme.js';

export function WelcomeScreen() {
  return (
    <div className="m-center">
      <div className="m-hero-logo">
        <Logo size={64} />
      </div>
      <h1 className="m-h1">EthanShare</h1>
      <p className="m-lead">Fast, private file sharing between this phone and your PC — no app, no cloud.</p>
      <Steps
        items={[
          <>
            Open <b>EthanShare</b> on your PC.
          </>,
          'Scan the QR code with your phone’s camera.',
          'Type the 6-digit PIN shown on the PC.',
        ]}
      />
      <div className="m-note">
        <Icon name="lock" size={15} /> Everything stays on your local network, encrypted with TLS.
      </div>
    </div>
  );
}

function Steps({ items }) {
  return (
    <ol className="m-steps">
      {items.map((content, i) => (
        <li key={i}>
          <span>{i + 1}</span>
          <div>{content}</div>
        </li>
      ))}
    </ol>
  );
}

export function PinScreen({ pairing, onSubmit }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [shake, setShake] = useState(false);
  const input = useRef(null);
  const now = useNow(1000);
  const left = Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000));

  useEffect(() => {
    input.current?.focus();
  }, []);

  const submit = async (value) => {
    if (busy || value.length !== 6) return;
    setBusy(true);
    setError('');
    const err = await onSubmit(value);
    setBusy(false);
    if (err) {
      setError(err);
      setPin('');
      setShake(true);
      setTimeout(() => setShake(false), 450);
      input.current?.focus();
    }
  };

  const onChange = (e) => {
    const v = e.target.value.replace(/\D/g, '').slice(0, 6);
    setPin(v);
    if (v.length === 6) submit(v);
  };

  return (
    <div className="m-center">
      <div className="m-pin-icon">
        <Icon name="shield" size={30} />
      </div>
      <h1 className="m-h1">Enter the PIN</h1>
      <p className="m-lead">
        Type the 6-digit code shown on <b>{pairing.pcName}</b> to connect <b>{pairing.deviceName}</b>.
      </p>
      <label className={`m-pin ${shake ? 'shake' : ''}`} onClick={() => input.current?.focus()}>
        <input
          ref={input}
          className="m-pin-input"
          value={pin}
          onChange={onChange}
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="one-time-code"
          maxLength={6}
          aria-label="6-digit PIN"
          disabled={busy || left === 0}
        />
        {Array.from({ length: 6 }, (_, i) => (
          <span key={i} className={`m-pin-box ${i === pin.length && !busy ? 'cursor' : ''} ${i === 3 ? 'gap' : ''}`}>
            {pin[i] || ''}
          </span>
        ))}
      </label>
      {error ? (
        <p className="m-error">{error}</p>
      ) : (
        <p className="m-muted">{left > 0 ? `Expires in ${left}s` : 'This request expired — scan the QR code again.'}</p>
      )}
      <button className="m-btn primary wide" disabled={pin.length !== 6 || busy || left === 0} onClick={() => submit(pin)}>
        {busy ? 'Checking…' : 'Connect'}
      </button>
    </div>
  );
}

export function MessageScreen({ title, text, kind }) {
  return (
    <div className="m-center">
      {kind === 'loading' ? (
        <div className="m-spinner" aria-hidden="true" />
      ) : (
        <div className={`m-msg-icon ${kind}`}>
          <Icon name={kind === 'error' ? 'alert' : kind === 'disconnected' ? 'power' : 'info'} size={30} />
        </div>
      )}
      <h1 className="m-h1">{title}</h1>
      {text && <p className="m-lead">{text}</p>}
      {kind === 'disconnected' && (
        <div className="m-note">
          <Icon name="scan" size={15} /> Unfinished uploads resume automatically when you pick the same files again.
        </div>
      )}
    </div>
  );
}
