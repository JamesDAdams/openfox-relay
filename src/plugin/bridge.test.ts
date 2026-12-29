import { describe, expect, it, vi } from 'vitest'
import { decrypt, encrypt, generateKeyPair, messageAad } from '../crypto.js'
import { createRelayServer } from '../relay/server.js'
import { RelayStore } from '../relay/store.js'
import { randomPairCode, RelayBridge } from './bridge.js'
import { parseSettings, SETTINGS_SCHEMA } from './settings.js'
import type { PluginContext, PluginHookPayload, PluginSettingValue } from './types.js'

function createMockContext(initial: Record<string, PluginSettingValue> = {}) {
  let settings: Record<string, PluginSettingValue> = { enabled: true, ...initial }
  const storage = new Map<string, PluginSettingValue>()
  const answerQuestion = vi.fn(() => true)
  const confirmPath = vi.fn(() => true)
  const resumeWorkflow = vi.fn(() => true)
  const context: PluginContext = {
    id: 'openfox-relay',
    version: '0.1.0',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {
      get: (key) => storage.get(key),
      set: (key, value) => {
        storage.set(key, value)
      },
    },
    interactions: {
      answerQuestion,
      confirmPath,
      resumeWorkflow,
      getSessionSummary: (sessionId) => ({
        sessionId,
        title: 'Session title',
        workdir: '/repo',
        projectId: 'proj-1',
        projectName: 'MyApp',
      }),
    },
    settings: () => settings,
    notify: vi.fn(),
    publish: vi.fn(),
  }
  return {
    context,
    storage,
    answerQuestion,
    confirmPath,
    resumeWorkflow,
    setSettings: (next: Record<string, PluginSettingValue>) => {
      settings = { enabled: true, ...next }
    },
  }
}

function hook(event: PluginHookPayload['event'], data: Record<string, unknown>): PluginHookPayload {
  return { event, sessionId: 'sess-1', timestamp: new Date().toISOString(), data }
}

async function startRelay() {
  const store = new RelayStore()
  const server = createRelayServer({ store })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return {
    base: `http://127.0.0.1:${address.port}`,
    store,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('RelayBridge', () => {
  it('parses settings with interactions-only as the default mode', () => {
    const defaults = parseSettings({})
    expect(defaults.mode).toBe('interactions')
    expect(defaults.enabled).toBe(false)
    expect(parseSettings({ mode: 'conversation' }).mode).toBe('conversation')
    expect(parseSettings({ mode: 'weird' }).mode).toBe('interactions')
  })

  it('defaults the relay URL to the hosted relay and honours an explicit value', () => {
    expect(parseSettings({}).relayUrl).toBe('https://openfox.jamestech.fr')
    expect(parseSettings({ relayUrl: 'https://relay.example.com/' }).relayUrl).toBe('https://relay.example.com')
    expect(parseSettings({ relayUrl: '   ' }).relayUrl).toBe('https://openfox.jamestech.fr')
  })

  it('exposes no setup guide setting anymore', () => {
    const keys = SETTINGS_SCHEMA.fields.map((field) => field.key)
    expect(keys).not.toContain('setupGuide')
  })

  it('generates an 8-character pairing code alphabetically safe', () => {
    const code = randomPairCode()
    expect(code).toHaveLength(8)
    expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/)
    expect(randomPairCode()).not.toBe(code)
  })

  it('pushes a question only once even when the hook fires twice', async () => {
    const relay = await startRelay()
    const mock = createMockContext()
    const bridge = new RelayBridge(mock.context)
    mock.setSettings({ relayUrl: relay.base, mode: 'interactions' })
    await bridge.register()
    const identity = bridge.getIdentity()!
    const created = await bridge.newPairCode()
    const device = await generateKeyPair()
    await fetch(`${relay.base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: identity.installId, code: created.code, devicePublicKey: device.publicKey }),
    })

    const payload = hook('user.question', { callId: 'dup-1', question: 'Une seule fois ?', type: 'text' })
    await bridge.handleHook(payload)
    await bridge.handleHook(payload)
    await bridge.handleHook(payload)

    const listed = (await (
      await fetch(`${relay.base}/v1/${identity.installId}/outbox`, {
        headers: { authorization: `Bearer ${identity.token}` },
      })
    ).json()) as { items: Array<{ id: string; kind: string }> }
    expect(listed.items).toHaveLength(1)

    // After it is resolved, the same callId may ask again.
    await bridge.handleHook(hook('user.question.resolved', { callId: 'dup-1', answer: 'oui' }))
    await bridge.handleHook(hook('user.question', { callId: 'dup-1', question: 'Une seule fois ?', type: 'text' }))
    const after = (await (
      await fetch(`${relay.base}/v1/${identity.installId}/outbox`, {
        headers: { authorization: `Bearer ${identity.token}` },
      })
    ).json()) as { items: Array<{ kind: string }> }
    expect(after.items.filter((item) => item.kind === 'question')).toHaveLength(2)
    bridge.stop()
    await relay.close()
  })

  it('encrypts outgoing questions end to end and applies phone answers through interactions', async () => {
    const relay = await startRelay()
    const mock = createMockContext()
    const bridge = new RelayBridge(mock.context)
    bridge.attachInbound()
    mock.setSettings({ relayUrl: relay.base, mode: 'interactions' })
    await bridge.register()
    const identity = bridge.getIdentity()!

    const created = await bridge.newPairCode()
    const device = await generateKeyPair()
    const pairResponse = await fetch(`${relay.base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: identity.installId, code: created.code, devicePublicKey: device.publicKey }),
    })
    expect(pairResponse.status).toBe(200)
    const pairBody = (await pairResponse.json()) as { deviceToken: string; pluginPublicKey: string }
    expect(pairBody.pluginPublicKey).toBe(identity.publicKey)

    await bridge.handleHook(
      hook('user.question', {
        callId: 'call-1',
        question: 'Quel fichier veux-tu modifier ?',
        type: 'choice',
        options: [{ value: 'a', label: 'Fichier A' }, { value: 'b', label: 'Fichier B' }],
        source: 'agent',
      }),
    )

    const deviceHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${pairBody.deviceToken}`,
    }
    const listed = (await (
      await fetch(`${relay.base}/v1/${identity.installId}/outbox`, { headers: deviceHeaders })
    ).json()) as { items: Array<{ id: string; ct: string; iv: string; epk: string; kind: string }> }
    expect(listed.items).toHaveLength(1)
    const envelope = listed.items[0]!
    expect(envelope.kind).toBe('question')
    // The relay only ever holds ciphertext.
    expect(JSON.stringify(envelope)).not.toContain('Quel fichier')

    const plain = JSON.parse(await decrypt(device, envelope, messageAad(identity.installId, 'p2d', envelope.id)))
    expect(plain).toMatchObject({ kind: 'question', callId: 'call-1', qtype: 'choice', sessionTitle: 'Session title' })
    expect(plain.options).toHaveLength(2)

    const replyId = 'reply-1'
    const sealed = await encrypt(
      pairBody.pluginPublicKey,
      JSON.stringify({ kind: 'answer', id: replyId, callId: 'call-1', answer: 'b', skip: false }),
      messageAad(identity.installId, 'd2p', replyId),
    )
    await fetch(`${relay.base}/v1/${identity.installId}/inbox`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ id: replyId, kind: 'answer', ...sealed }),
    })

    // Give the poll cycle one tick.
    await new Promise((resolve) => setTimeout(resolve, 60))
    await (bridge as unknown as { tick: () => Promise<void> }).tick()
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(mock.answerQuestion).toHaveBeenCalledWith('call-1', 'b', false)
    bridge.stop()
    await relay.close()
  })

  it('applies confirmations and workflow choices from the phone', async () => {
    const relay = await startRelay()
    const mock = createMockContext()
    const bridge = new RelayBridge(mock.context)
    bridge.attachInbound()
    mock.setSettings({ relayUrl: relay.base, mode: 'interactions' })
    await bridge.register()
    const identity = bridge.getIdentity()!

    const created = await bridge.newPairCode()
    const device = await generateKeyPair()
    const pair = (await (
      await fetch(`${relay.base}/v1/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ installId: identity.installId, code: created.code, devicePublicKey: device.publicKey }),
      })
    ).json()) as { deviceToken: string; pluginPublicKey: string }
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${pair.deviceToken}` }

    const send = async (id: string, payload: Record<string, unknown>) => {
      const sealed = await encrypt(
        pair.pluginPublicKey,
        JSON.stringify(payload),
        messageAad(identity.installId, 'd2p', id),
      )
      await fetch(`${relay.base}/v1/${identity.installId}/inbox`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id, kind: String(payload['kind']), ...sealed }),
      })
    }

    await send('r1', { kind: 'confirm', id: 'r1', callId: 'call-9', approved: true, alwaysAllow: true })
    await send('r2', { kind: 'workflow', id: 'r2', sessionId: 'sess-1', choiceId: 'continue' })

    await (bridge as unknown as { tick: () => Promise<void> }).tick()
    expect(mock.confirmPath).toHaveBeenCalledWith('call-9', true, true)
    expect(mock.resumeWorkflow).toHaveBeenCalledWith('sess-1', 'continue')
    bridge.stop()
    await relay.close()
  })

  it('announces a new conversation so the phone lists it in the drawer', async () => {
    const relay = await startRelay()
    const mock = createMockContext()
    const bridge = new RelayBridge(mock.context)
    mock.setSettings({ relayUrl: relay.base, mode: 'interactions' })
    await bridge.register()
    const identity = bridge.getIdentity()!
    const created = await bridge.newPairCode()
    const device = await generateKeyPair()
    await fetch(`${relay.base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: identity.installId, code: created.code, devicePublicKey: device.publicKey }),
    })

    await bridge.handleHook({
      event: 'session.created',
      sessionId: 'sess-new',
      timestamp: new Date().toISOString(),
      data: { title: 'Ma nouvelle conversation' },
    })

    const listed = (await (
      await fetch(`${relay.base}/v1/${identity.installId}/outbox`, {
        headers: { authorization: `Bearer ${identity.token}` },
      })
    ).json()) as { items: Array<{ id: string; kind: string; epk: string; iv: string; ct: string }> }
    expect(listed.items).toHaveLength(1)
    const envelope = listed.items[0]!
    expect(envelope.kind).toBe('session')
    expect(JSON.stringify(envelope)).not.toContain('Ma nouvelle conversation')
    const plain = JSON.parse(
      await decrypt(device, envelope, messageAad(identity.installId, 'p2d', envelope.id)),
    ) as { kind: string; sessionId: string; sessionTitle: string }
    expect(plain).toMatchObject({
      kind: 'session',
      sessionId: 'sess-new',
      sessionTitle: 'Session title',
      projectName: 'MyApp',
    })
    bridge.stop()
    await relay.close()
  })

  it('forwards full conversations only in conversation mode', async () => {
    const relay = await startRelay()
    const mock = createMockContext()
    const bridge = new RelayBridge(mock.context)
    mock.setSettings({ relayUrl: relay.base, mode: 'interactions' })
    await bridge.register()
    const identity = bridge.getIdentity()!
    const created = await bridge.newPairCode()
    const device = await generateKeyPair()
    await fetch(`${relay.base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: identity.installId, code: created.code, devicePublicKey: device.publicKey }),
    })
    await bridge.handleHook(hook('message.created', { role: 'assistant', text: 'hello' }))
    const state = await fetch(`${relay.base}/v1/${identity.installId}/state`, {
      headers: { authorization: `Bearer ${identity.token}` },
    }).then((r) => r.json() as Promise<{ pendingOutbox: number }>)
    expect(state.pendingOutbox).toBe(0)

    mock.setSettings({ relayUrl: relay.base, mode: 'conversation' })
    await bridge.handleHook(hook('message.created', { role: 'assistant', text: 'hello world' }))
    await bridge.handleHook(hook('message.created', { role: 'assistant', text: 'sub', isSubAgent: true }))
    await bridge.handleHook(hook('message.created', { role: 'user', text: 'not forwarded' }))
    const after = await fetch(`${relay.base}/v1/${identity.installId}/state`, {
      headers: { authorization: `Bearer ${identity.token}` },
    }).then((r) => r.json() as Promise<{ pendingOutbox: number }>)
    expect(after.pendingOutbox).toBe(1)
    bridge.stop()
    await relay.close()
  })

  it('publishes status and reports relay availability', async () => {
    const relay = await startRelay()
    const mock = createMockContext()
    const bridge = new RelayBridge(mock.context)
    mock.setSettings({ relayUrl: relay.base })
    const status = await bridge.checkStatus()
    expect(status.ok).toBe(true)
    expect(String(status.text)).toContain('non appairé')

    mock.setSettings({ relayUrl: 'http://127.0.0.1:1' })
    const offline = await bridge.checkStatus()
    expect(offline.ok).toBe(false)
    expect(offline.statusTone).toBe('danger')
    bridge.stop()
    await relay.close()
  })

  it('warns when the paired phone has not polled recently', async () => {
    const relay = await startRelay()
    const mock = createMockContext()
    const bridge = new RelayBridge(mock.context)
    mock.setSettings({ relayUrl: relay.base })
    await bridge.register()
    const identity = bridge.getIdentity()!
    const created = await bridge.newPairCode()
    const device = await generateKeyPair()
    const paired = await fetch(`${relay.base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId: identity.installId, code: created.code, devicePublicKey: device.publicKey }),
    })
    expect(paired.status).toBe(200)

    // Right after pairing the device counts as freshly seen.
    const fresh = await bridge.checkStatus()
    expect(fresh.statusTone).toBe('success')

    // Age the recorded device timestamp: no push, so the panel must warn.
    const stored = (relay.store as unknown as { installations: Map<string, { lastDeviceSeenAt: number }> })
      .installations.get(identity.installId)!
    stored.lastDeviceSeenAt = Date.now() - 3 * 3600 * 1000
    const stale = await bridge.checkStatus()
    expect(stale.statusTone).toBe('warning')
    expect(String(stale.text)).toContain('notification push')
    bridge.stop()
    await relay.close()
  })

  it('builds a pairing deep link once a code is active', async () => {
    const relay = await startRelay()
    const mock = createMockContext()
    const bridge = new RelayBridge(mock.context)
    mock.setSettings({ relayUrl: relay.base })
    await bridge.register()
    expect(bridge.buildPairingUrl()).toBeNull()
    const created = await bridge.newPairCode()
    const url = bridge.buildPairingUrl()
    expect(url).toContain(`${relay.base}/?installId=`)
    expect(url).toContain(`code=${created.code}`)
    bridge.stop()
    await relay.close()
  })
})
