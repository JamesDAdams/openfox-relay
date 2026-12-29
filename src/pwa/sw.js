self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = {}
  }
  const title = 'OpenFox'
  const body =
    data.installId && data.type === 'openfox-relay'
      ? 'Nouvelle demande en attente — ouvrez pour déchiffrer'
      : 'Nouvelle activité'
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: 'openfox-relay',
      renotify: true,
      icon: 'icon.svg',
      badge: 'icon.svg',
      data: { url: './' },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = (event.notification.data && event.notification.data.url) || './'
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const existing = clients.find((client) => 'focus' in client)
      if (existing) {
        await existing.focus()
        return
      }
      await self.clients.openWindow(target)
    })(),
  )
})
