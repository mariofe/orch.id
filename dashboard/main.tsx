import { createRoot } from 'react-dom/client';

import { applyTheme, loadTheme } from './theme.js';
import { App } from './app.js';
import './fonts/figtree.css';
import './style.css';

applyTheme(loadTheme());
const root = document.getElementById('root');
if (!root) throw new Error('Dashboard root is missing');
createRoot(root).render(<App />);
