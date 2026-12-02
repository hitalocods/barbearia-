const CACHE_NAME = 'barbearia-shell-v4';
const STATIC_SHELL = [
  '/',
  '/index.html',
  '/comprovante.html',
  '/login.html',
  '/assets/icons/icon-192.png',
  '/assets/icons/icon-512.png',
  '/assets/icons/admin-icon-192.png',
  '/assets/icons/admin-icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // NUNCA cachear /api/* nem manifests dinâmicos
  if (url.pathname.startsWith('/api/') || url.pathname.endsWith('.webmanifest')) {
    return;
  }

  // Estratégia Network-First para documentos HTML (evita ficar preso em versão antiga)
  const isHtmlNav = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  if (isHtmlNav) {
    event.respondWith(
      fetch(req)
        .then((networkRes) => {
          if (networkRes && networkRes.status === 200 && url.pathname !== '/admin.html' && url.pathname !== '/admin') {
            const copy = networkRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return networkRes;
        })
        .catch(() => caches.match(req).then((cached) => cached || caches.match('/index.html')))
    );
    return;
  }

  // Cache-first com fallback de rede para assets estáticos (imagens, ícones, fontes)
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((networkRes) => {
        if (networkRes && networkRes.status === 200 && url.origin === self.location.origin) {
          const copy = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return networkRes;
      });
    })
  );
});

// =========================================================================
// RECEBIMENTO E CLIQUE EM NOTIFICAÇÕES WEB PUSH (BLOCO 5)
// =========================================================================
self.addEventListener('push', (event) => {
  let payload = {
    title: 'Atualização na Agenda',
    body: 'Um novo agendamento foi registrado.',
    url: '/admin.html',
    icon: '/assets/icons/admin-icon-192.png'
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch (_) {
      payload.body = event.data.text();
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: payload.icon || '/assets/icons/admin-icon-192.png',
      badge: '/assets/icons/admin-icon-192.png',
      data: { url: payload.url || '/admin.html' },
      vibrate: [150, 80, 150]
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/admin.html';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes('/admin') && 'focus' in client) {
          client.navigate(targetUrl).catch(() => {});
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
