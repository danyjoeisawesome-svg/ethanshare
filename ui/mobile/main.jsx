import { createRoot } from 'react-dom/client';
import '../shared/tokens.css';
import './styles.css';
import App from './App.jsx';
import { clientLog } from './api.js';

window.addEventListener('error', (e) => clientLog('js-error', `${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => clientLog('js-error', e.reason?.message || String(e.reason)));

createRoot(document.getElementById('root')).render(<App />);
