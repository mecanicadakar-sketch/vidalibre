self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Venta Libre Catalogo',
    body: 'Tienes una nueva actualización en tu catálogo o pedido.',
    url: '/?vista=admin',
    tag: 'vidalibre-notification',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    orderId: undefined,
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          ...payload,
          ...parsed,
          title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title : payload.title,
          body: typeof parsed.body === 'string' && parsed.body.trim() ? parsed.body : payload.body,
          icon: parsed.icon || '/icon-192.png',
          badge: parsed.badge || '/icon-192.png',
        };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  const safeUrl =
    typeof payload.url === 'string' && payload.url.startsWith('/')
      ? payload.url
      : '/?vista=admin';
  const resolvedTag =
    payload.tag ||
    (typeof payload.orderId === 'string' && payload.orderId
      ? `order-${payload.orderId}`
      : 'vidalibre-notification');

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: payload.icon,
        badge: payload.badge,
        tag: resolvedTag,
        renotify: true,
        vibrate: [150, 75, 150],
        data: { url: safeUrl, orderId: payload.orderId },
        requireInteraction: false,
      });

      try {
        const clientList = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        for (const client of clientList) {
          client.postMessage({
            type: 'VIDALIBRE_PUSH_RECEIVED',
            payload: {
              title: payload.title,
              body: payload.body,
              url: safeUrl,
              orderId: payload.orderId,
            },
          });
        }
      } catch {
        // Ignore postMessage failures when no clients are open
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl =
    event.notification.data && typeof event.notification.data.url === 'string'
      ? event.notification.data.url
      : '/?vista=admin';
  const targetUrl = new URL(
    rawUrl.startsWith('/') ? rawUrl : '/?vista=admin',
    self.location.origin
  ).toString();

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      const matchingClient =
        clientList.find((client) => client.url.includes('vista=admin')) ||
        clientList.find((client) => client.url.startsWith(self.location.origin));

      if (matchingClient && 'focus' in matchingClient) {
        try {
          if (matchingClient.url !== targetUrl && 'navigate' in matchingClient) {
            await matchingClient.navigate(targetUrl);
          }
        } catch {
          // Ignore navigation errors on controlled client
        }
        matchingClient.postMessage({ type: 'VIDALIBRE_NOTIFICATION_CLICK', url: targetUrl });
        return matchingClient.focus();
      }

      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        let applicationServerKey =
          event.oldSubscription &&
          event.oldSubscription.options &&
          event.oldSubscription.options.applicationServerKey;

        if (!applicationServerKey) {
          const res = await fetch('/api/push/vapid-public-key');
          if (res.ok) {
            const data = await res.json();
            if (data && typeof data.publicKey === 'string') {
              const base64 = (data.publicKey + '='.repeat((4 - (data.publicKey.length % 4)) % 4))
                .replace(/-/g, '+')
                .replace(/_/g, '/');
              const raw = atob(base64);
              const bytes = new Uint8Array(raw.length);
              for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
              applicationServerKey = bytes.buffer;
            }
          }
        }

        if (!applicationServerKey) return;

        const newSub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey,
        });

        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clients) {
          client.postMessage({
            type: 'VIDALIBRE_PUSH_SUBSCRIPTION_CHANGED',
            subscription: newSub.toJSON(),
          });
        }
      } catch {
        // Subscription renewal will be retried when the panel opens
      }
    })()
  );
});
