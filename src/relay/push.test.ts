import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createPushNotifier } from './push.js'
import { createRelayServer } from './server.js'
import { RelayStore } from './store.js'

const TOKEN = 'token-plugin-secret'
const DEVICE_KEY = 'device-pub'
const INSTALL = 'install-push'

async function startRelay(options: { sendImpl?: typeof import('web-push').sendNotification } = {}) {
  const store = new RelayStore()
  const sends: Array<{ subscription: { endpoint: string; keys: { p256dh: string; auth: string } }; payload: string }> = []
  const sendImpl = options.sendImpl ?? (async (subscription, payload) => {
    sends.push({ subscription, payload: String(payload) })
    return { statusCode: 201, body: '', headers: {} }
  })
  const push = createPushNotifier({ vapid: store.vapidKeys(), sendImpl: sendImpl as never })
  const server = createRelayServer({ store, push })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return {
    base: `http://127.0.0.1:${address.port}`,
    store,
    sends,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function setup(relay: Awaited<ReturnType<typeof startRelay>>) {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }
  await fetch(`${relay.base}/v1/installations/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installId: INSTALL, token: TOKEN, publicKey: 'plugin-pub' }),
  })
  await fetch(`${relay.base}/v1/${INSTALL}/pair-code`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: 'PAIRCODE', ttlMs: 60_000 }),
  })
  const paired = (await (
    await fetch(`${relay.base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, code: 'PAIRCODE', devicePublicKey: DEVICE_KEY }),
    })
  ).json()) as { deviceToken: string }
  return {
    pluginHeaders: headers,
    deviceHeaders: { 'content-type': 'application/json', authorization: `Bearer ${paired.deviceToken}` },
    deviceToken: paired.deviceToken,
  }
}

const SUBSCRIPTION = {
  endpoint: 'https://push.example/abc',
  keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
}

describe('web push', () => {
  it('generates and persists a VAPID key pair with the store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-push-'))
    const dataFile = join(dir, 'relay-data.json')
    const store = new RelayStore({ dataFile })
    const keys = store.vapidKeys()
    expect(keys.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/)
    expect(keys.privateKey).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    store.flush()

    const reloaded = new RelayStore({ dataFile })
    expect(reloaded.vapidKeys().publicKey).toBe(keys.publicKey)
  })

  it('delivers a self-test push to the registered device and reports the outcome', async () => {
    const relay = await startRelay()
    const { pluginHeaders, deviceHeaders } = await setup(relay)

    const unregistered = await fetch(`${relay.base}/v1/${INSTALL}/push/test`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({}),
    })
    expect(unregistered.status).toBe(200)
    expect(await unregistered.json()).toMatchObject({ ok: false, result: 'missing' })

    await fetch(`${relay.base}/v1/${INSTALL}/push`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ subscription: SUBSCRIPTION }),
    })
    const sent = await fetch(`${relay.base}/v1/${INSTALL}/push/test`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({}),
    })
    expect(await sent.json()).toMatchObject({ ok: true, result: 'sent' })
    expect(relay.sends).toHaveLength(1)

    const asPlugin = await fetch(`${relay.base}/v1/${INSTALL}/push/test`, {
      method: 'POST',
      headers: pluginHeaders,
      body: JSON.stringify({}),
    })
    expect(asPlugin.status).toBe(403)
    await relay.close()
  })

  it('publishes the VAPID public key without authentication', async () => {
    const relay = await startRelay()
    const response = await fetch(`${relay.base}/v1/vapid`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { publicKey: string }
    expect(body.publicKey).toBe(relay.store.vapidKeys().publicKey)
    await relay.close()
  })

  it('registers a device push subscription and reports it in the state', async () => {
    const relay = await startRelay()
    const { deviceHeaders } = await setup(relay)
    const before = (await (
      await fetch(`${relay.base}/v1/${INSTALL}/state`, { headers: deviceHeaders })
    ).json()) as { pushEnabled: boolean }
    expect(before.pushEnabled).toBe(false)

    const response = await fetch(`${relay.base}/v1/${INSTALL}/push`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ subscription: SUBSCRIPTION }),
    })
    expect(response.status).toBe(200)

    const after = (await (
      await fetch(`${relay.base}/v1/${INSTALL}/state`, { headers: deviceHeaders })
    ).json()) as { pushEnabled: boolean }
    expect(after.pushEnabled).toBe(true)

    const deleted = await fetch(`${relay.base}/v1/${INSTALL}/push`, { method: 'DELETE', headers: deviceHeaders })
    expect(deleted.status).toBe(200)
    expect(relay.store.getPushSubscription(INSTALL)).toBeNull()
    await relay.close()
  })

  it('refuses push registration without a device token or with a bad subscription', async () => {
    const relay = await startRelay()
    const { pluginHeaders, deviceHeaders } = await setup(relay)
    const anonymous = await fetch(`${relay.base}/v1/${INSTALL}/push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscription: SUBSCRIPTION }),
    })
    expect(anonymous.status).toBe(401)
    const asPlugin = await fetch(`${relay.base}/v1/${INSTALL}/push`, {
      method: 'POST',
      headers: pluginHeaders,
      body: JSON.stringify({ subscription: SUBSCRIPTION }),
    })
    expect(asPlugin.status).toBe(403)
    const malformed = await fetch(`${relay.base}/v1/${INSTALL}/push`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ subscription: { endpoint: 'https://push.example/abc' } }),
    })
    expect(malformed.status).toBe(400)
    await relay.close()
  })

  it('sends a content-free wake-up push when the plugin queues an outbox item', async () => {
    const relay = await startRelay()
    const { pluginHeaders, deviceHeaders } = await setup(relay)
    await fetch(`${relay.base}/v1/${INSTALL}/push`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ subscription: SUBSCRIPTION }),
    })

    await fetch(`${relay.base}/v1/${INSTALL}/outbox`, {
      method: 'POST',
      headers: pluginHeaders,
      body: JSON.stringify({ id: 'e1', kind: 'question', epk: 'EPK', iv: 'IV', ct: 'U0VDUkVU' }),
    })

    expect(relay.sends).toHaveLength(1)
    const [sent] = relay.sends
    expect(sent!.subscription.endpoint).toBe(SUBSCRIPTION.endpoint)
    expect(sent!.subscription.keys.p256dh).toBe('p256dh-key')
    // The payload reveals nothing about the queued content.
    expect(sent!.payload).not.toContain('U0VDUkVU')
    expect(sent!.payload).not.toContain('question')
    await relay.close()
  })

  it('only pushes for questions, confirmations and workflow steps — not chat/resolved/session', async () => {
    const relay = await startRelay()
    const { pluginHeaders, deviceHeaders } = await setup(relay)
    await fetch(`${relay.base}/v1/${INSTALL}/push`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ subscription: SUBSCRIPTION }),
    })
    const push = (id: string, kind: string) =>
      fetch(`${relay.base}/v1/${INSTALL}/outbox`, {
        method: 'POST',
        headers: pluginHeaders,
        body: JSON.stringify({ id, kind, epk: 'E', iv: 'I', ct: 'C' }),
      })

    for (const kind of ['chat', 'resolved', 'session']) await push(`e-${kind}`, kind)
    expect(relay.sends).toHaveLength(0)

    for (const kind of ['question', 'confirmation', 'workflow']) await push(`e-${kind}`, kind)
    expect(relay.sends).toHaveLength(3)
    await relay.close()
  })

  it('does not push for device inbox writes or when no subscription is registered', async () => {
    const relay = await startRelay()
    const { pluginHeaders, deviceHeaders } = await setup(relay)
    await fetch(`${relay.base}/v1/${INSTALL}/outbox`, {
      method: 'POST',
      headers: pluginHeaders,
      body: JSON.stringify({ id: 'e1', kind: 'question', epk: 'E', iv: 'I', ct: 'C' }),
    })
    expect(relay.sends).toHaveLength(0)

    await fetch(`${relay.base}/v1/${INSTALL}/push`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ subscription: SUBSCRIPTION }),
    })
    await fetch(`${relay.base}/v1/${INSTALL}/inbox`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ id: 'r1', kind: 'answer', epk: 'E', iv: 'I', ct: 'C' }),
    })
    expect(relay.sends).toHaveLength(0)
    await relay.close()
  })

  it('drops a subscription the push service reports as gone', async () => {
    const relay = await startRelay({
      sendImpl: (async () => {
        const error = new Error('Gone') as Error & { statusCode: number }
        error.statusCode = 410
        throw error
      }) as never,
    })
    const { pluginHeaders, deviceHeaders } = await setup(relay)
    await fetch(`${relay.base}/v1/${INSTALL}/push`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ subscription: SUBSCRIPTION }),
    })
    await fetch(`${relay.base}/v1/${INSTALL}/outbox`, {
      method: 'POST',
      headers: pluginHeaders,
      body: JSON.stringify({ id: 'e1', kind: 'question', epk: 'E', iv: 'I', ct: 'C' }),
    })
    expect(relay.store.getPushSubscription(INSTALL)).toBeNull()
    await relay.close()
  })

  it('maps transport failures to failed without touching the subscription', async () => {
    const sendImpl = vi.fn(async () => {
      throw new Error('network down')
    })
    const store = new RelayStore()
    const notifier = createPushNotifier({ vapid: store.vapidKeys(), sendImpl: sendImpl as never })
    expect(await notifier.send(INSTALL, SUBSCRIPTION, 'mailto:a@b.c')).toMatchObject({
      ok: false,
      result: 'failed',
      error: 'network down',
    })
    sendImpl.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 404 }))
    expect(await notifier.send(INSTALL, SUBSCRIPTION, 'mailto:a@b.c')).toMatchObject({
      ok: false,
      result: 'gone',
      status: 404,
    })
  })
})
