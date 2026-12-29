import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRelayServer } from './server.js'
import { RelayStore } from './store.js'

function startRelay(store = new RelayStore()) {
  const server = createRelayServer({ store })
  return new Promise<{ base: string; close: () => Promise<void>; store: RelayStore }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('no port')
      resolve({
        base: `http://127.0.0.1:${address.port}`,
        store,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

const INSTALL = 'install-abc'
const TOKEN = 'token-plugin-secret'

describe('relay server', () => {
  let relay: Awaited<ReturnType<typeof startRelay>>

  beforeEach(async () => {
    relay = await startRelay()
  })

  afterEach(async () => {
    await relay.close()
  })

  it('registers an installation and refuses a conflicting token', async () => {
    const first = await fetch(`${relay.base}/v1/installations/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, token: TOKEN, publicKey: 'pub' }),
    })
    expect(first.status).toBe(200)
    const conflict = await fetch(`${relay.base}/v1/installations/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, token: 'other', publicKey: 'pub' }),
    })
    expect(conflict.status).toBe(409)
  })

  it('rejects every route without a valid bearer token', async () => {
    await fetch(`${relay.base}/v1/installations/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, token: TOKEN, publicKey: 'pub' }),
    })
    const noAuth = await fetch(`${relay.base}/v1/${INSTALL}/outbox`)
    expect(noAuth.status).toBe(401)
    const wrong = await fetch(`${relay.base}/v1/${INSTALL}/outbox`, {
      headers: { authorization: 'Bearer nope' },
    })
    expect(wrong.status).toBe(401)
    const push = await fetch(`${relay.base}/v1/${INSTALL}/outbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ epk: 'e', iv: 'i', ct: 'c' }),
    })
    expect(push.status).toBe(401)
  })

  it('pairs a device with a single-use code and separates device token from install token', async () => {
    await fetch(`${relay.base}/v1/installations/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, token: TOKEN, publicKey: 'plugin-pub' }),
    })
    const codeResponse = await fetch(`${relay.base}/v1/${INSTALL}/pair-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ code: 'ABCD2345', ttlMs: 60_000 }),
    })
    expect(codeResponse.status).toBe(200)

    const pair = await fetch(`${relay.base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, code: 'ABCD2345', devicePublicKey: 'device-pub' }),
    })
    expect(pair.status).toBe(200)
    const body = (await pair.json()) as { deviceToken: string; pluginPublicKey: string }
    expect(body.deviceToken).not.toBe(TOKEN)
    expect(body.pluginPublicKey).toBe('plugin-pub')

    const reused = await fetch(`${relay.base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, code: 'ABCD2345', devicePublicKey: 'device-pub' }),
    })
    expect(reused.status).toBe(403)
  })

  it('rejects an expired pairing code', async () => {
    await fetch(`${relay.base}/v1/installations/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, token: TOKEN, publicKey: 'plugin-pub' }),
    })
    await fetch(`${relay.base}/v1/${INSTALL}/pair-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ code: 'EXPIRED1', ttlMs: 1 }),
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const pair = await fetch(`${relay.base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, code: 'EXPIRED1', devicePublicKey: 'device-pub' }),
    })
    expect(pair.status).toBe(403)
  })

  it('stores only opaque envelopes and supports incremental listing + deletion', async () => {
    await fetch(`${relay.base}/v1/installations/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, token: TOKEN, publicKey: 'pub' }),
    })
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }
    const first = await fetch(`${relay.base}/v1/${INSTALL}/outbox`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'e1', kind: 'question', epk: 'EPK', iv: 'IV', ct: 'CT' }),
    })
    const second = await fetch(`${relay.base}/v1/${INSTALL}/outbox`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'chat', epk: 'EPK', iv: 'IV', ct: 'CT' }),
    })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)

    const listed = (await (await fetch(`${relay.base}/v1/${INSTALL}/outbox`, { headers })).json()) as {
      items: Array<{ id: string; ct: string }>
    }
    expect(listed.items).toHaveLength(2)
    expect(listed.items[0]!.id).toBe('e1')
    expect(JSON.stringify(listed)).not.toContain('questionText')

    const after = (await (
      await fetch(`${relay.base}/v1/${INSTALL}/outbox?after=e1`, { headers })
    ).json()) as { items: Array<{ id: string }> }
    expect(after.items).toHaveLength(1)

    const removed = await fetch(`${relay.base}/v1/${INSTALL}/outbox`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ ids: ['e1'] }),
    })
    expect(((await removed.json()) as { removed: number }).removed).toBe(1)
  })

  it('never writes plaintext or bearer tokens to the persisted data file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-'))
    const dataFile = join(dir, 'relay-data.json')
    const store = new RelayStore({ dataFile })
    const persistent = await startRelay(store)
    await fetch(`${persistent.base}/v1/installations/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, token: TOKEN, publicKey: 'pub' }),
    })
    await fetch(`${persistent.base}/v1/${INSTALL}/outbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ id: 'e1', kind: 'question', epk: 'EPK', iv: 'IV', ct: 'Q0lQSEVSVEVYVA' }),
    })
    store.flush()
    const raw = readFileSync(dataFile, 'utf8')
    expect(raw).not.toContain(TOKEN)
    expect(raw).not.toContain('question secrète')
    await persistent.close()
  })

  it('never logs bearer tokens or message bodies', async () => {
    const lines: string[] = []
    const store = new RelayStore()
    const server = createRelayServer({
      store,
      logger: { info: (m) => lines.push(m), warn: (m) => lines.push(m) },
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    const base = `http://127.0.0.1:${address.port}`
    await fetch(`${base}/v1/installations/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, token: TOKEN, publicKey: 'pub' }),
    })
    await fetch(`${base}/v1/${INSTALL}/outbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ id: 'e1', kind: 'question', epk: 'E', iv: 'I', ct: 'U0VDUkVU' }),
    })
    await fetch(`${base}/v1/${INSTALL}/outbox`, {
      headers: { authorization: 'Bearer nope' },
    })
    expect(lines.join('\n')).not.toContain(TOKEN)
    expect(lines.join('\n')).not.toContain('U0VDUkVU')
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('caps the number of installations and throttles pairing attempts', async () => {
    const capped = await startRelay(new RelayStore({ maxInstallations: 2 }))
    for (const id of ['a', 'b', 'c']) {
      const response = await fetch(`${capped.base}/v1/installations/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ installId: id, token: 't', publicKey: 'p' }),
      })
      expect(response.status).toBe(id === 'c' ? 503 : 200)
    }
    await capped.close()

    const server = createRelayServer({ store: new RelayStore(), pairAttemptsPerMinute: 2 })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    const base = `http://127.0.0.1:${address.port}`
    const statuses: number[] = []
    for (let i = 0; i < 3; i += 1) {
      const response = await fetch(`${base}/v1/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ installId: 'x', code: 'AAAAAAAA', devicePublicKey: 'p' }),
      })
      statuses.push(response.status)
    }
    expect(statuses.slice(0, 2)).not.toContain(429)
    expect(statuses[2]).toBe(429)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('never lets an intermediate cache keep the shell or the service worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-pwa-'))
    writeFileSync(join(dir, 'index.html'), '<!doctype html><meta name="build" content="abc">')
    writeFileSync(join(dir, 'sw.js'), 'self.addEventListener("install", () => {})')
    writeFileSync(join(dir, 'app.js'), 'console.log(1)')
    writeFileSync(join(dir, 'build.json'), '{"build":"abc"}')
    const server = createRelayServer({ store: new RelayStore(), publicDir: dir })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    const base = `http://127.0.0.1:${address.port}`

    for (const path of ['/', '/index.html', '/sw.js', '/build.json']) {
      const response = await fetch(`${base}${path}`)
      expect(response.headers.get('cache-control')).toContain('no-store')
      expect(response.headers.get('cdn-cache-control')).toBe('no-store')
      expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
    }
    const asset = await fetch(`${base}/app.js`)
    expect(asset.headers.get('cache-control')).toBe('no-cache')

    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('refuses unknown installations and oversized bodies', async () => {
    const unknown = await fetch(`${relay.base}/v1/unknown/outbox`, {
      headers: { authorization: 'Bearer x' },
    })
    expect(unknown.status).toBe(401)

    const small = await startRelay(new RelayStore({ maxBodyBytes: 200 }))
    await fetch(`${small.base}/v1/installations/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: INSTALL, token: TOKEN, publicKey: 'pub' }),
    })
    const tooBig = await fetch(`${small.base}/v1/${INSTALL}/outbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ epk: 'E', iv: 'I', ct: 'x'.repeat(400) }),
    })
    expect(tooBig.status).toBe(400)
    await small.close()
  })
})
