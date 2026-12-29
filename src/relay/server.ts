import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { newEnvelopeId, RelayStore } from './store.js'
import { createPushNotifier, DEFAULT_VAPID_SUBJECT, type PushNotifier } from './push.js'

export interface RelayServerOptions {
  store: RelayStore
  publicDir?: string
  logger?: { info: (m: string) => void; warn: (m: string) => void }
  /** Per-IP throttle on the unauthenticated endpoints. Disable in tests. */
  pairAttemptsPerMinute?: number
  registerAttemptsPerMinute?: number
  /** Injectable Web Push sender. Tests pass a stub; production uses web-push. */
  push?: PushNotifier
  /** VAPID `sub` claim (mailto: or https: URL identifying this relay). */
  vapidSubject?: string
}

const MAX_ID_LENGTH = 128
/** Only prompts that need an answer wake the phone; chat/resolved/session stay silent. */
const PUSH_KINDS = new Set(['question', 'confirmation', 'workflow'])
const DEFAULT_PAIR_ATTEMPTS_PER_MINUTE = 30
const DEFAULT_REGISTER_ATTEMPTS_PER_MINUTE = 60

/** Tiny fixed-window per-IP throttle: enough to keep a 40-bit code unguessable. */
class Throttle {
  private readonly hits = new Map<string, { count: number; resetAt: number }>()
  constructor(private readonly limit: number) {}

  allow(key: string): boolean {
    const now = Date.now()
    const entry = this.hits.get(key)
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + 60_000 })
      if (this.hits.size > 4096) {
        for (const [ip, item] of this.hits) if (item.resetAt <= now) this.hits.delete(ip)
      }
      return true
    }
    entry.count += 1
    return entry.count <= this.limit
  }
}

function parsePushSubscription(value: unknown): { endpoint: string; keys: { p256dh: string; auth: string } } | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const endpoint = record['endpoint']
  const keys = record['keys']
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) return null
  if (!keys || typeof keys !== 'object') return null
  const keyRecord = keys as Record<string, unknown>
  const p256dh = keyRecord['p256dh']
  const auth = keyRecord['auth']
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null
  return { endpoint, keys: { p256dh, auth } }
}

function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.length > 0) return forwarded.split(',')[0]!.trim()
  return req.socket.remoteAddress ?? 'unknown'
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) return null
    chunks.push(buffer)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization
  if (typeof header !== 'string') return ''
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match ? match[1]! : ''
}

function contentTypeFor(path: string): string {
  if (path.endsWith('.js')) return 'text/javascript'
  if (path.endsWith('.css')) return 'text/css'
  if (path.endsWith('.html')) return 'text/html'
  if (path.endsWith('.json')) return 'application/json'
  if (path.endsWith('.webmanifest')) return 'application/manifest+json'
  if (path.endsWith('.svg')) return 'image/svg+xml'
  if (path.endsWith('.png')) return 'image/png'
  if (path.endsWith('.woff2')) return 'font/woff2'
  if (path.endsWith('.ico')) return 'image/x-icon'
  return 'text/plain'
}

type Box = 'outbox' | 'inbox'

function boxOf(value: string | undefined): Box | null {
  return value === 'outbox' || value === 'inbox' ? value : null
}

export function createRelayServer(options: RelayServerOptions): Server {
  const { store } = options
  const publicDir = options.publicDir ?? fileURLToPath(new URL('../pwa', import.meta.url))
  const log = options.logger ?? { info: () => {}, warn: () => {} }
  const pairThrottle = new Throttle(options.pairAttemptsPerMinute ?? DEFAULT_PAIR_ATTEMPTS_PER_MINUTE)
  const registerThrottle = new Throttle(
    options.registerAttemptsPerMinute ?? DEFAULT_REGISTER_ATTEMPTS_PER_MINUTE,
  )
  const notifier =
    options.push ??
    createPushNotifier({
      vapid: store.vapidKeys(),
      ...(options.vapidSubject ? { subject: options.vapidSubject } : {}),
    })

  async function serveStatic(pathname: string, res: ServerResponse): Promise<void> {
    const relative = decodeURIComponent(pathname).replace(/^[/\\]+/, '')
    const wantsAsset = /\.[a-z0-9]+$/i.test(relative)
    const target = normalize(join(publicDir, wantsAsset ? relative : 'index.html'))
    if (!target.startsWith(normalize(publicDir) + sep) && target !== normalize(join(publicDir, 'index.html'))) {
      return json(res, 400, { error: 'invalid path' })
    }
    try {
      const content = await readFile(target)
      const isHtml = target.endsWith('.html')
      const isServiceWorker = target.endsWith('sw.js')
      // The phone must always revalidate the shell and the service worker:
      // index.html carries the hashed asset URLs and sw.js drives the updates.
      // Intermediate caches (Cloudflare in front of the relay) are told not to
      // store them at all, otherwise they rewrite our headers to max-age=4h.
      res.writeHead(200, {
        'content-type': contentTypeFor(target),
        'cache-control': isHtml || isServiceWorker ? 'no-store, no-cache, must-revalidate' : 'no-cache',
        ...(isHtml || isServiceWorker ? { 'cdn-cache-control': 'no-store', 'cloudflare-cdn-cache-control': 'no-store' } : {}),
      })
      res.end(content)
    } catch {
      json(res, 404, { error: 'not found' })
    }
  }

  /** Send a content-free wake-up push to the paired phone; drop dead subscriptions. */
  async function notifyDevice(installId: string): Promise<{ ok: boolean; result: string; error?: string }> {
    const subscription = store.getPushSubscription(installId)
    if (!subscription) return { ok: false, result: 'missing' }
    const outcome = await notifier.send(installId, subscription, options.vapidSubject ?? DEFAULT_VAPID_SUBJECT)
    if (outcome.result === 'gone') store.clearPushSubscription(installId)
    if (outcome.result === 'failed') {
      log.warn(`relay: push delivery failed (${outcome.status ?? '?'}): ${outcome.error ?? 'unknown'}`)
    }
    return {
      ok: outcome.ok,
      result: outcome.result,
      ...(outcome.error ? { error: outcome.error } : {}),
    }
  }

  async function handleApi(segments: string[], req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET'

    if (segments[1] === 'installations' && segments[2] === 'register') {
      if (method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!registerThrottle.allow(clientIp(req))) return json(res, 429, { error: 'too many requests' })
      const body = await readJson(req, store.maxBodyBytes)
      if (!body) return json(res, 400, { error: 'invalid body' })
      const id = body['installId']
      const token = body['token']
      const publicKey = body['publicKey']
      if (typeof id !== 'string' || typeof token !== 'string' || typeof publicKey !== 'string') {
        return json(res, 400, { error: 'installId, token and publicKey are required' })
      }
      if (id.length > MAX_ID_LENGTH) return json(res, 400, { error: 'installId too long' })
      const result = store.register(id, token, publicKey)
      if (result === 'conflict') return json(res, 409, { error: 'installation conflict' })
      if (result === 'full') return json(res, 503, { error: 'installation limit reached' })
      return json(res, 200, { ok: true, created: result === 'created' })
    }

    if (segments[1] === 'vapid') {
      if (method !== 'GET') return json(res, 405, { error: 'method not allowed' })
      return json(res, 200, { publicKey: store.vapidKeys().publicKey })
    }

    if (segments[1] === 'pair') {
      if (method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!pairThrottle.allow(clientIp(req))) return json(res, 429, { error: 'too many requests' })
      const body = await readJson(req, store.maxBodyBytes)
      if (!body) return json(res, 400, { error: 'invalid body' })
      const installId = body['installId']
      const code = body['code']
      const devicePublicKey = body['devicePublicKey']
      if (typeof installId !== 'string' || typeof code !== 'string' || typeof devicePublicKey !== 'string') {
        return json(res, 400, { error: 'installId, code and devicePublicKey are required' })
      }
      const result = store.pair(installId, code, devicePublicKey)
      if (!result.ok) {
        return result.reason === 'invalid'
          ? json(res, 403, { error: 'pair code expired or already used' })
          : json(res, 404, { error: 'unknown installation' })
      }
      return json(res, 200, {
        deviceToken: result.deviceToken,
        pluginPublicKey: result.pluginPublicKey,
        installId,
      })
    }

    const installId = segments[1]
    if (!installId) return json(res, 404, { error: 'not found' })

    const auth = store.authorize(installId, bearer(req))
    if (!auth) return json(res, 401, { error: 'unauthorized' })

    if (segments[2] === 'state' && method === 'GET') {
      const view = store.view(installId)
      if (!view) return json(res, 404, { error: 'unknown installation' })
      return json(res, 200, { ...view, pushEnabled: store.getPushSubscription(installId) !== null })
    }

    if (segments[2] === 'pair-code') {
      if (method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (auth.role !== 'plugin') return json(res, 403, { error: 'plugin token required' })
      const body = await readJson(req, store.maxBodyBytes)
      if (!body) return json(res, 400, { error: 'invalid body' })
      const code = body['code']
      const ttlMs = body['ttlMs']
      if (typeof code !== 'string') return json(res, 400, { error: 'code is required' })
      store.createPairCode(installId, code, typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : 5 * 60 * 1000)
      return json(res, 200, { ok: true })
    }

    if (segments[2] === 'push' && segments[3] === 'test') {
      if (method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (auth.role !== 'device') return json(res, 403, { error: 'device token required' })
      return json(res, 200, await notifyDevice(installId))
    }

    if (segments[2] === 'push') {
      if (auth.role !== 'device') return json(res, 403, { error: 'device token required' })
      if (method === 'POST') {
        const body = await readJson(req, store.maxBodyBytes)
        if (!body) return json(res, 400, { error: 'invalid body' })
        const subscription = parsePushSubscription(body['subscription'] ?? body)
        if (!subscription) return json(res, 400, { error: 'invalid push subscription' })
        store.setPushSubscription(installId, subscription)
        return json(res, 200, { ok: true })
      }
      if (method === 'DELETE') {
        store.clearPushSubscription(installId)
        return json(res, 200, { ok: true })
      }
      return json(res, 405, { error: 'method not allowed' })
    }

    const box = boxOf(segments[2])
    if (!box) return json(res, 404, { error: 'not found' })

    if (method === 'GET') {
      if (auth.role === 'device') store.touchDevice(installId)
      return json(res, 200, { items: store.list(box, installId, url.searchParams.get('after') ?? undefined) })
    }

    if (method === 'POST') {
      const body = await readJson(req, store.maxBodyBytes)
      if (!body) return json(res, 400, { error: 'invalid body' })
      const epk = body['epk']
      const iv = body['iv']
      const ct = body['ct']
      const kind = body['kind']
      const clientId = body['id']
      if (typeof epk !== 'string' || typeof iv !== 'string' || typeof ct !== 'string') {
        return json(res, 400, { error: 'epk, iv and ct are required' })
      }
      if (clientId !== undefined && (typeof clientId !== 'string' || clientId.length > MAX_ID_LENGTH)) {
        return json(res, 400, { error: 'invalid id' })
      }
      const envelope = {
        id: typeof clientId === 'string' ? clientId : newEnvelopeId(),
        kind: typeof kind === 'string' ? kind : 'unknown',
        createdAt: Date.now(),
        epk,
        iv,
        ct,
      }
      if (!store.push(box, installId, envelope)) return json(res, 404, { error: 'unknown installation' })
      if (box === 'outbox' && auth.role === 'plugin' && PUSH_KINDS.has(envelope.kind)) {
        await notifyDevice(installId)
      }
      return json(res, 200, { id: envelope.id })
    }

    if (method === 'DELETE') {
      const body = await readJson(req, store.maxBodyBytes)
      if (!body) return json(res, 400, { error: 'invalid body' })
      const raw = body['ids']
      const ids = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []
      return json(res, 200, { removed: store.remove(box, installId, ids) })
    }

    json(res, 405, { error: 'method not allowed' })
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://relay.local')
      const segments = url.pathname.split('/').filter(Boolean)
      if (segments[0] !== 'v1') {
        if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(url.pathname, res)
        return json(res, 405, { error: 'method not allowed' })
      }
      await handleApi(segments, req, res, url)
    })().catch((error: unknown) => {
      log.warn(`relay: ${error instanceof Error ? error.message : String(error)}`)
      if (!res.headersSent) json(res, 500, { error: 'internal' })
    })
  })

  return server
}
