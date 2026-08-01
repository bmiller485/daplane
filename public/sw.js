/**
 * Service worker: shows pushed alerts and keeps a small offline shell so the
 * app opens instantly from the home screen.
 */

const CACHE = 'daplane-v1';
const SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/icon.svg',
  '/manifest.webmanifest',
  '/shared/geo.js',
  '/shared/gate.js',
  '/shared/overhead.js',
  '/shared/schedule.js',
  '/shared/settings.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // API responses must always be live; only the shell is cached.
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => {});
        return response;
      })
      .catch(() => caches.match(event.request).then((cached) => cached ?? caches.match('/index.html'))),
  );
});

self.addEventListener('push', (event) => {
  let payload = { title: '✈︎ Flight overhead', body: 'A flight is passing over you.' };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {
    if (event.data) payload.body = event.data.text();
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag ?? 'daplane',
      renotify: false,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      // Overhead alerts are inherently time-critical; a silent buzz is enough.
      silent: false,
      data: payload.data ?? {},
      actions: [{ action: 'snooze', title: 'Snooze 30 min' }],
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  if (event.action === 'snooze') {
    // Nudge any open tab to apply the snooze; the page owns the settings.
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
        for (const client of clients) client.postMessage({ type: 'snooze', minutes: 30 });
        if (clients.length === 0) return self.clients.openWindow('/?snooze=30');
        return clients[0].focus();
      }),
    );
    return;
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const existing = clients.find((client) => client.url.includes(self.location.origin));
      if (existing) return existing.focus();
      return self.clients.openWindow('/');
    }),
  );
});
