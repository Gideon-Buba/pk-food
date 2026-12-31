// PK Food service worker: shows push notifications and opens the right screen
// when one is tapped. Lives at the site root so its scope covers the whole app.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data?.json() ?? {};
  } catch {
    payload = { body: event.data?.text() };
  }

  // Always show something: browsers withdraw push permission from apps that receive silently.
  event.waitUntil(
    self.registration.showNotification(payload.title ?? 'PK Food', {
      body: payload.body ?? '',
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      tag: payload.tag,
      // A later step of the same order replaces the earlier one, but should still buzz.
      renotify: Boolean(payload.tag),
      data: { url: payload.url ?? '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url ?? '/', self.location.origin);
  const path = target.origin === self.location.origin ? target.pathname + target.search : '/';

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Skip a window that's away on the payment page.
      const open = windows.find((c) => new URL(c.url).origin === self.location.origin);
      if (!open) return self.clients.openWindow(path);
      await open.focus().catch(() => undefined);
      // The app moves itself there, so nothing half-typed is lost to a reload.
      open.postMessage({ type: 'open-path', path });
    })(),
  );
});
