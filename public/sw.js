'use strict';

self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', event => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { body: event.data.text() };
    }
  }

  const severity = String(payload.severity || 'warning').toLowerCase();
  const isCrit = severity === 'critical';
  const title = String(
    payload.title || (isCrit ? 'CRITICAL · Hydrobot.Ai Alert' : 'Hydrobot.Ai Alert')
  ).slice(0, 120);
  const body = String(
    payload.body || 'Check Smart Alerts for sensor or greenhouse status.'
  ).slice(0, 280);
  const targetUrl = typeof payload.url === 'string' && payload.url.startsWith('/') && !payload.url.startsWith('//')
    ? payload.url
    : '/#alerts';

  const options = {
    body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: payload.alertId ? `hydrobot-alert-${payload.alertId}` : 'hydrobot-alert',
    renotify: true,
    requireInteraction: true,
    vibrate: [300, 150, 300],
    data: {
      url: targetUrl,
      alertId: payload.alertId || null,
      severity,
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const rawPath = event.notification?.data?.url;
  const targetPath = typeof rawPath === 'string' && rawPath.startsWith('/') && !rawPath.startsWith('//') ? rawPath : '/#alerts';
  const parsedUrl = new URL(targetPath, self.location.origin);
  const targetUrl = parsedUrl.origin === self.location.origin ? parsedUrl.href : `${self.location.origin}/#alerts`;

  event.waitUntil((async () => {
    const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windowClients) {
      if (client.url.startsWith(self.location.origin)) {
        try {
          if ('navigate' in client) await client.navigate(targetUrl);
        } catch {}
        if ('focus' in client) return client.focus();
      }
    }
    if (self.clients.openWindow) {
      return self.clients.openWindow(targetUrl);
    }
  })());
});
