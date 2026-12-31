import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { listenForInstall } from './lib/install';
import { registerServiceWorker } from './lib/push';

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');

// Wait a moment for the fonts so text doesn't jump when they arrive. Never longer
// than a second, in case the connection is poor.
const FONTS = ['400 16px "Glacial Indifference"', '700 16px "Glacial Indifference"', '600 16px Montserrat', '400 16px "Cormorant Garamond"'];
const fontsReady = Promise.race([
  Promise.allSettled(FONTS.map((font) => document.fonts.load(font, 'A₦'))),
  new Promise((resolve) => setTimeout(resolve, 1000)),
]);

listenForInstall();
void fontsReady.then(() => createRoot(root).render(<App />));

void registerServiceWorker();
