/* Replaced at build time by scripts/stamp-pwa.mjs so every deploy is a byte change. */
const BUILD = 'dev'

self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

const ICON = 'icon-192.png'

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
      // iOS will not render an SVG notification icon; use the PNG.
      icon: ICON,
      badge: ICON,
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

/**
 * Safari rotates the push subscription on its own. Ask any open page to
 * re-register it with the relay (the page holds the device token); if no page
 * is open, the app fixes it on next launch (`ensurePushSubscription`).
 */
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) client.postMessage({ type: 'openfox-relay:refresh-push' })
      })
      .catch(() => {}),
  )
})
