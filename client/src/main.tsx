import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { listenForInstall } from './lib/install';
import { registerServiceWorker } from './lib/push';

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');

listenForInstall();
createRoot(root).render(<App />);

void registerServiceWorker();
