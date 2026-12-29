import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createRelayServer } from './server.js'
import { DEFAULT_VAPID_SUBJECT } from './push.js'
import { RelayStore } from './store.js'

const args = process.argv.slice(2)
const argValue = (flag: string, fallback: string): string => {
  const index = args.indexOf(flag)
  return index !== -1 && args[index + 1] ? args[index + 1]! : fallback
}

const port = Number(argValue('--port', process.env['OPENFOX_RELAY_PORT'] ?? '8787'))
const host = argValue('--host', process.env['OPENFOX_RELAY_HOST'] ?? '127.0.0.1')
const dataFile = argValue('--data', process.env['OPENFOX_RELAY_DATA'] ?? join(process.cwd(), 'relay-data.json'))
const publicDir = argValue('--public', fileURLToPath(new URL('../pwa', import.meta.url)))
const vapidSubject = argValue(
  '--vapid-subject',
  process.env['OPENFOX_RELAY_VAPID_SUBJECT'] ?? DEFAULT_VAPID_SUBJECT,
)

const store = new RelayStore({ dataFile })
const server = createRelayServer({
  store,
  publicDir,
  vapidSubject,
  logger: {
    info: (message) => console.log(`[relay] ${message}`),
    warn: (message) => console.warn(`[relay] ${message}`),
  },
})

server.listen(port, host, () => {
  console.log(`[relay] listening on http://${host}:${port} (data: ${dataFile}, pwa: ${publicDir})`)
  console.log(
    '[relay] the phone app needs WebCrypto: serve it over HTTPS (Caddy, nginx, tailscale serve, or a trusted reverse proxy).',
  )
})

const shutdown = (): void => {
  store.flush()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 2000).unref()
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
