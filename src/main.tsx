import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App';
import './index.css';

// Register the custom service worker (src/sw.ts, injectManifest).
// The generated SW was never registered before — push notifications
// and the offline precache only work once it is. immediate: true
// registers on page load; registerType autoUpdate (vite.config.ts)
// activates waiting updates automatically.
registerSW({ immediate: true });

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
