import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { startLanguage } from './i18n';
import './styles.css';
import './mobile.css';
import { installMobileTables } from './mobile';
import { registerServiceWorker } from './pwa/register';

// The language first: what the app imports may already show a text (src/i18n.tsx).
await startLanguage();
const [{ App }, { ErrorBoundary }] = await Promise.all([import('./App'), import('./session')]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

// Tables become labelled cards on a phone (src/mobile.ts, src/mobile.css).
installMobileTables();

// Installable: the module opens as an app of its own (src/pwa/sw.js).
registerServiceWorker();
