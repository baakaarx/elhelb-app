/**
 * The office dashboard's service worker: the only place a browser push can be shown from —
 * a page in the background has no say in the matter, which is why this file exists.
 *
 * The server sends { title, body, data }; this worker turns it into a notification and, on a
 * click, brings the dashboard forward (focus an open window, or open one). Nothing else lives
 * here: no caching, no sync, no routing — the smallest surface that delivers the message.
 */
self.addEventListener('push', event => {
  let message = { title: 'الهلب جروب', body: '' };
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') message = { ...message, ...parsed };
    }
  } catch {
    if (event.data) message.body = event.data.text();
  }
  const title = typeof message.title === 'string' && message.title ? message.title : 'طلبية جديدة';
  const body = typeof message.body === 'string' ? message.body : '';
  const data = message.data && typeof message.data === 'object' ? message.data : {};
  event.waitUntil(self.registration.showNotification(title, {
    body,
    icon: '/elhelb-mark.png',
    badge: '/elhelb-mark.png',
    // One tag for order alerts so a burst stacks into one place instead of burying the screen;
    // a test notification keeps its own tag and never replaces a real order.
    tag: data.type === 'new_order' ? 'elhelp-new-order' : 'elhelp-push',
    data,
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if ('focus' in client) { await client.focus(); return; }
    }
    await self.clients.openWindow('/');
  })());
});
