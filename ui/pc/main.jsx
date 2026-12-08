import { createRoot } from 'react-dom/client';
import '../shared/tokens.css';
import './styles.css';
import App from './App.jsx';

// Dropping a file anywhere outside the drop zone must never navigate the window.
for (const type of ['dragover', 'drop']) window.addEventListener(type, (e) => e.preventDefault());

createRoot(document.getElementById('root')).render(<App />);
