/// <reference lib="webworker" />
import { cleanupOutdatedCaches, precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkOnly } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';

/**
 * Kelany custom service worker (vite-plugin-pwa `injectManifest`,
 * srcDir 'src', filename 'sw.ts').
 *
 * - Precaches the app shell the build generates (injected into
 *   `self.__WB_MANIFEST`); drops caches from older, incompatible
 *   precache versions.
 * - /api/ traffic is NEVER cached: every API request goes straight
 *   to the network, so no mutating call is cached and no stale
 *   financial data is ever served as fresh.
 * - 'push' shows the notification (title / body / link from the
 *   payload, tag = notification id so a re-send replaces instead of
 *   stacking); 'notificationclick' focuses the open tab on that page
 *   or opens a new window.
 * - 'message' { type: 'SKIP_WAITING' } lets the page (virtual:pwa-
 *   register, registerType autoUpdate) activate a waiting update.
 * - install -> skipWaiting + activate -> clients.claim: REQUIRED with
 *   registerType autoUpdate + injectManifest. The generated register
 *   code never sends SKIP_WAITING in auto mode (it only reloads on
 *   'activated'), so without skipWaiting here a new deploy's worker
 *   waits forever while any tab stays open and the phone keeps
 *   running the old bundle indefinitely (2026-12-20: Muhammad's
 *   phone still ran pre-crop-fix JS a day after the fix deployed).
 */

declare const self: ServiceWorkerGlobalScope;

self.addEventListener('install', () => {
  void self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

registerRoute(({ url }) => url.pathname.startsWith('/api/'), new NetworkOnly());

// QA 2026-12-27 (perf): heavy manager/department page chunks are no
// longer precached (see vite.config.ts globIgnores). Hashed /assets/
// files are immutable, so CacheFirst is safe: first visit downloads,
// later visits (including offline) serve from cache. Precached shell
// files are handled by precacheAndRoute above and never reach here.
registerRoute(
  ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith('/assets/'),
  new CacheFirst({
    cacheName: 'kelany-assets-v1',
    plugins: [new ExpirationPlugin({ maxEntries: 200, maxAgeSeconds: 60 * 60 * 24 * 30 })]
  })
);

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

interface PushPayload {
  title?: string;
  body?: string;
  /** Real payloads use `link` (test payload too); `url` is accepted as an alias. */
  link?: string;
  url?: string;
  notificationId?: number | string;
  id?: number | string;
  tag?: string;
}

self.addEventListener('push', (event) => {
  let data: PushPayload = {};
  try {
    data = event.data ? (event.data.json() as PushPayload) : {};
  } catch {
    data = { body: event.data?.text() || '' };
  }
  const title = data.title || 'كيلاني — إشعار جديد';
  // One notification per id: a re-send replaces the old one instead
  // of stacking identical rows on the phone.
  const tag = String(data.tag ?? data.notificationId ?? data.id ?? 'kelany-notification');
  const url = data.link || data.url || '/notifications';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || '',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag,
      data: { url }
    })
  );
});

// The browser rotated/expired the subscription: re-subscribe at
// once with the same key so a live endpoint exists. The server row
// is refreshed by syncCurrentSubscription() on the next app open
// (the SW has no auth token — it lives in localStorage).
self.addEventListener('pushsubscriptionchange', (event) => {
  const oldKey = event.oldSubscription?.options?.applicationServerKey;
  event.waitUntil(
    (async () => {
      try {
        await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          ...(oldKey ? { applicationServerKey: oldKey } : {})
        });
      } catch {
        // Permission revoked: nothing to heal; the devices page
        // shows the denied state with Arabic recovery steps.
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = ((event.notification.data as { url?: string } | undefined)?.url || '/notifications');
  const target = new URL(url, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Reuse an open Kelany window: focus it and navigate to the
      // notification's page (exact-match tab first).
      const client =
        clients.find((c) => c.url === target) ||
        clients.find((c) => new URL(c.url).origin === self.location.origin);
      if (client) {
        await client.focus();
        if (client.url !== target && 'navigate' in client) {
          await client.navigate(target).catch(() => undefined);
        }
        return;
      }
      await self.clients.openWindow(target);
    })()
  );
});
