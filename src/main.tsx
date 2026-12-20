import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App';
import './index.css';

// Register the custom service worker (src/sw.ts, injectManifest).
// Push notifications and the offline precache only work once it is.
// immediate: true registers on page load. registerType autoUpdate
// reloads the page when a new worker activates, and src/sw.ts
// skipWaiting+clients.claim makes it activate at once — but a tab
// left open for days never re-checks for a new worker on its own,
// so poll registration.update() hourly and whenever the tab becomes
// visible again (2026-12-20: a phone tab kept serving the pre-fix
// bundle a day after the fix deployed).
registerSW({
  immediate: true,
  onRegisteredSW(_swUrl, registration) {
    if (!registration) return;
    const checkForUpdate = () => {
      void registration.update().catch(() => {
        // Offline or transient failure: next poll retries.
      });
    };
    window.setInterval(checkForUpdate, 60 * 60 * 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkForUpdate();
    });
  },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
