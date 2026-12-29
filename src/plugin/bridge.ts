import { decrypt, encrypt, generateKeyPair, messageAad, randomToken } from '../crypto.js'
import { CONFIRMATION_REASON_LABELS, type InboundPayload, type OutboundPayload } from '../protocol.js'
import type { RelayEnvelope } from '../protocol.js'
import { createRelayClient, RelayHttpError, type RelayClient } from './relay-client.js'
import { parseSettings } from './settings.js'
import type {
  PairCode,
  PluginContext,
  PluginHookPayload,
  RelayIdentity,
  RelaySettings,
} from './types.js'

const POLL_INTERVAL_MS = 3000
const PAIR_CODE_TTL_MS = 5 * 60 * 1000
const DEVICE_STALE_MS = 2 * 60 * 1000
const STATE_KEY = 'relayIdentity'
const PAIR_KEY = 'pairCode'
const SEEN_KEY = 'seenEnvelopes'
const MAX_CHUNK_LENGTH = 3000

export class RelayBridge {
  private identity: RelayIdentity | null = null
  private pairCode: PairCode | null = null
  private relayUrl: string | null = null
  private client: RelayClient | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private polling = false
  private lastError: string | null = null
  private lastPushAt: number | null = null
  private lastPollAt: number | null = null
  private lastDeviceSeenAt: number | null = null
  private pushEnabled = false
  private relayReachable = false
  private failureCount = 0
  private nextAttemptAt = 0
  private seen = new Set<string>()
  private readonly pushedRefs = new Set<string>()
  private readonly handlers = new Map<string, (payload: InboundPayload) => void>()

  constructor(private readonly context: PluginContext) {
    this.identity = readJson<RelayIdentity>(context, STATE_KEY)
    this.pairCode = readJson<PairCode>(context, PAIR_KEY)
    const seenRaw = readJson<string[]>(context, SEEN_KEY)
    if (Array.isArray(seenRaw)) this.seen = new Set(seenRaw)
  }

  start(): void {
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => {
      void this.tick()
    }, POLL_INTERVAL_MS)
    this.pollTimer.unref?.()
    this.publishStatus()
    void this.tick()
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
    this.polling = false
  }

  onInbound(handler: (payload: InboundPayload) => void): void {
    this.handlers.set('inbound', handler)
  }

  getSettings(): RelaySettings {
    return parseSettings(this.context.settings())
  }

  getIdentity(): RelayIdentity | null {
    return this.identity
  }

  private persistIdentity(next: RelayIdentity): void {
    this.identity = next
    this.context.storage.set(STATE_KEY, JSON.stringify(next))
  }

  private persistPairCode(next: PairCode | null): void {
    this.pairCode = next
    this.context.storage.set(PAIR_KEY, next ? JSON.stringify(next) : '')
  }

  /** Create the install identity (id + token + X25519 keypair) if missing, or rotate it. */
  async ensureIdentity(settings: RelaySettings): Promise<RelayIdentity> {
    if (this.identity && this.identity.registeredUrl === settings.relayUrl) return this.identity
    const keys = await generateKeyPair()
    const next: RelayIdentity = {
      installId: randomToken(16),
      token: randomToken(32),
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      registeredUrl: settings.relayUrl,
    }
    this.persistIdentity(next)
    return next
  }

  private async ensureClient(settings: RelaySettings): Promise<{ client: RelayClient; identity: RelayIdentity } | null> {
    if (!settings.relayUrl) return null
    if (!this.identity || this.identity.registeredUrl !== settings.relayUrl) {
      return null
    }
    if (!this.client || this.relayUrl !== settings.relayUrl) {
      this.relayUrl = settings.relayUrl
      this.client = createRelayClient({
        baseUrl: settings.relayUrl,
        installId: this.identity.installId,
        token: this.identity.token,
      })
    }
    return { client: this.client, identity: this.identity }
  }

  async register(): Promise<{ ok: boolean; error?: string }> {
    const settings = this.getSettings()
    if (!settings.relayUrl) return { ok: false, error: 'Relay URL manquante' }
    const identity = await this.ensureIdentity(settings)
    const client = createRelayClient({
      baseUrl: settings.relayUrl,
      installId: identity.installId,
      token: identity.token,
    })
    try {
      await client.register(identity.publicKey)
      this.client = client
      this.relayUrl = settings.relayUrl
      this.relayReachable = true
      this.lastError = null
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = message
      return { ok: false, error: message }
    }
  }

  async newPairCode(): Promise<{ ok: boolean; code: string; expiresAt: number; error?: string }> {
    const created = await this.register()
    if (!created.ok) {
      return { ok: false, code: '', expiresAt: 0, error: created.error ?? 'Relais injoignable' }
    }
    const code = randomPairCode()
    const expiresAt = Date.now() + PAIR_CODE_TTL_MS
    try {
      await this.client!.createPairCode(code, PAIR_CODE_TTL_MS)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = message
      return { ok: false, code: '', expiresAt: 0, error: message }
    }
    this.persistPairCode({ code, expiresAt })
    this.publishStatus()
    return { ok: true, code, expiresAt }
  }

  getPairState(): { code: string | null; expiresAt: number | null } {
    if (!this.pairCode) return { code: null, expiresAt: null }
    if (this.pairCode.expiresAt < Date.now()) {
      this.persistPairCode(null)
      return { code: null, expiresAt: null }
    }
    return { code: this.pairCode.code, expiresAt: this.pairCode.expiresAt }
  }

  private async tick(): Promise<void> {
    if (this.polling) return
    if (Date.now() < this.nextAttemptAt) return
    const settings = this.getSettings()
    if (!settings.enabled) {
      this.relayReachable = false
      return
    }
    const prepared = await this.ensureClient(settings)
    if (!prepared) return
    this.polling = true
    try {
      const items = await prepared.client.list('inbox')
      this.relayReachable = true
      this.lastError = null
      this.failureCount = 0
      this.lastPollAt = Date.now()
      const acked: string[] = []
      for (const item of items) {
        if (this.seen.has(item.id)) {
          acked.push(item.id)
          continue
        }
        const plaintext = await decrypt(prepared.identity, item, messageAad(prepared.identity.installId, 'd2p', item.id))
          .catch((error: unknown) => {
            this.context.logger.warn('Relay envelope could not be decrypted', {
              id: item.id,
              error: error instanceof Error ? error.message : String(error),
            })
            return null
          })
        acked.push(item.id)
        this.seen.add(item.id)
        if (!plaintext) continue
        const payload = safeJson<InboundPayload>(plaintext)
        if (!payload) continue
        this.handlers.get('inbound')?.(payload)
      }
      if (acked.length > 0) {
        this.trimSeen()
        await prepared.client.remove('inbox', acked)
      }
    } catch (error) {
      this.relayReachable = false
      this.lastError = error instanceof Error ? error.message : String(error)
      this.failureCount += 1
      const backoffMs = Math.min(60_000, POLL_INTERVAL_MS * 2 ** Math.min(this.failureCount, 5))
      this.nextAttemptAt = Date.now() + backoffMs
      if (!(error instanceof RelayHttpError && error.status === 401)) {
        this.context.logger.debug('Relay poll failed', { error: this.lastError, backoffMs })
      }
    } finally {
      this.polling = false
      this.publishStatus()
    }
  }

  private trimSeen(): void {
    if (this.seen.size <= 500) return
    this.seen = new Set([...this.seen].slice(-200))
    this.context.storage.set(SEEN_KEY, JSON.stringify([...this.seen]))
  }

  /**
   * Remember that this interaction was already pushed. The set is bounded and
   * in-memory: after a restart the worst case is one duplicate, never a loop.
   */
  private claimRef(ref: string): boolean {
    if (this.pushedRefs.has(ref)) return false
    this.pushedRefs.add(ref)
    if (this.pushedRefs.size > 500) {
      const oldest = this.pushedRefs.values().next().value
      if (oldest) this.pushedRefs.delete(oldest)
    }
    return true
  }

  /** A resolved/closed interaction may legitimately be asked again later. */
  private releaseRef(ref: string): void {
    this.pushedRefs.delete(ref)
  }

  private async push(settings: RelaySettings, payload: OutboundPayload, tag: string): Promise<boolean> {
    const prepared = await this.ensureClient(settings)
    if (!prepared) return false
    const envelopeId = randomToken(12)
    try {
      const sealed = await this.sealForDevice(prepared.identity, JSON.stringify(payload), envelopeId)
      if (!sealed) return false
      await prepared.client.push('outbox', { ...sealed, id: envelopeId, kind: tag })
      this.lastPushAt = Date.now()
      this.relayReachable = true
      this.lastError = null
      return true
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.context.logger.warn('Relay push failed', { error: this.lastError })
      return false
    }
  }

  private async sealForDevice(
    identity: RelayIdentity,
    plaintext: string,
    envelopeId: string,
  ): Promise<{ epk: string; iv: string; ct: string } | null> {
    const deviceKey = await this.getDevicePublicKey()
    if (!deviceKey) return null
    return encrypt(deviceKey, plaintext, messageAad(identity.installId, 'p2d', envelopeId))
  }

  private deviceKeyCache: string | null = null
  private deviceKeyFetchedAt = 0

  private async getDevicePublicKey(): Promise<string | null> {
    if (this.deviceKeyCache && Date.now() - this.deviceKeyFetchedAt < 30_000) return this.deviceKeyCache
    if (!this.client) return null
    const state = await this.client.state()
    const key = typeof state['devicePublicKey'] === 'string' ? state['devicePublicKey'] : null
    if (key) {
      this.deviceKeyCache = key
      this.deviceKeyFetchedAt = Date.now()
    }
    return key
  }

  async handleHook(payload: PluginHookPayload): Promise<void> {
    const settings = this.getSettings()
    if (!settings.enabled || !settings.relayUrl) return
    if (!this.identity) return

    switch (payload.event) {
      case 'session.created': {
        await this.pushSession(payload, settings)
        return
      }
      case 'user.question': {
        if (!settings.notifyOnQuestions) return
        await this.pushQuestion(payload, settings)
        return
      }
      case 'user.question.resolved': {
        const ref = stringField(payload.data['callId'], 'q')
        if (!ref) return
        this.releaseRef(ref)
        const cancelled = payload.data['cancelled'] === true
        await this.push(settings, {
          kind: 'resolved',
          ref,
          status: cancelled ? 'Question annulée dans OpenFox' : 'Répondu depuis OpenFox',
          sessionId: payload.sessionId,
        }, 'resolved')
        return
      }
      case 'user.confirmation': {
        if (!settings.notifyOnConfirmations) return
        await this.pushConfirmation(payload, settings)
        return
      }
      case 'user.confirmation.resolved': {
        const ref = stringField(payload.data['callId'], 'c')
        if (!ref) return
        this.releaseRef(ref)
        const cancelled = payload.data['cancelled'] === true
        const approved = payload.data['approved'] === true
        await this.push(settings, {
          kind: 'resolved',
          ref,
          status: cancelled
            ? 'Confirmation annulée dans OpenFox'
            : approved
              ? 'Autorisé depuis OpenFox'
              : 'Refusé depuis OpenFox',
          sessionId: payload.sessionId,
        }, 'resolved')
        return
      }
      case 'workflow.execution.changed': {
        const status = typeof payload.data['status'] === 'string' ? payload.data['status'] : ''
        const executionId = typeof payload.data['executionId'] === 'string' ? payload.data['executionId'] : ''
        const ref = executionId ? `w:${executionId}` : `w:${payload.sessionId}`
        if (status === 'waiting') {
          if (!settings.notifyOnWorkflowWait) return
          await this.pushWorkflow(payload, ref, settings)
        } else {
          this.releaseRef(ref)
          await this.push(settings, { kind: 'resolved', ref, status: 'Workflow repris depuis OpenFox' }, 'resolved')
        }
        return
      }
      case 'message.created': {
        if (settings.mode !== 'conversation' || !settings.forwardAiMessages) return
        if (payload.data['role'] !== 'assistant') return
        if (payload.data['isSubAgent'] === true) return
        if (payload.data['isSystemGenerated'] === true) return
        await this.pushChat(payload, settings)
        return
      }
      default:
        return
    }
  }

  private header(sessionId: string): { sessionTitle?: string; projectName?: string } {
    const summary = this.context.interactions?.getSessionSummary(sessionId)
    if (!summary) return {}
    return {
      sessionTitle: summary.title,
      ...(summary.projectName ? { projectName: summary.projectName } : {}),
    }
  }

  /** Announce a new conversation so the phone lists it before any prompt arrives. */
  private async pushSession(payload: PluginHookPayload, settings: RelaySettings): Promise<void> {
    const title =
      typeof payload.data['title'] === 'string' && payload.data['title'].trim()
        ? payload.data['title'].trim()
        : 'Nouvelle conversation'
    const summary = this.context.interactions?.getSessionSummary(payload.sessionId)
    await this.push(
      settings,
      {
        kind: 'session',
        sessionId: payload.sessionId,
        sessionTitle: summary?.title ?? title,
        ...(summary?.projectName ? { projectName: summary.projectName } : {}),
      },
      'session',
    )
  }

  private async pushQuestion(payload: PluginHookPayload, settings: RelaySettings): Promise<void> {
    const callId = typeof payload.data['callId'] === 'string' ? payload.data['callId'] : ''
    const question = typeof payload.data['question'] === 'string' ? payload.data['question'] : ''
    if (!callId || !question) return
    // The hook can fire twice for the same interaction (event store replay,
    // re-emit): never put the same question in the outbox twice.
    if (!this.claimRef(`q:${callId}`)) return
    const rawType = payload.data['type']
    const qtype = rawType === 'confirm' || rawType === 'choice' ? rawType : 'text'
    const options = normalizeOptions(payload.data['options'])
    await this.push(
      settings,
      {
        kind: 'question',
        sessionId: payload.sessionId,
        ...this.header(payload.sessionId),
        ref: `q:${callId}`,
        callId,
        question,
        qtype,
        options,
        source: payload.data['source'] === 'script' ? 'Script' : 'Agent IA',
      },
      'question',
    )
  }

  private async pushConfirmation(payload: PluginHookPayload, settings: RelaySettings): Promise<void> {
    const callId = typeof payload.data['callId'] === 'string' ? payload.data['callId'] : ''
    if (!callId) return
    if (!this.claimRef(`c:${callId}`)) return
    const tool = typeof payload.data['tool'] === 'string' ? payload.data['tool'] : 'outil'
    const reason = typeof payload.data['reason'] === 'string' ? payload.data['reason'] : 'outside_workdir'
    const paths = Array.isArray(payload.data['paths'])
      ? payload.data['paths'].filter((p): p is string => typeof p === 'string')
      : []
    await this.push(
      settings,
      {
        kind: 'confirmation',
        sessionId: payload.sessionId,
        ...this.header(payload.sessionId),
        ref: `c:${callId}`,
        callId,
        tool,
        reason: CONFIRMATION_REASON_LABELS[reason] ?? reason,
        paths,
      },
      'confirmation',
    )
  }

  private async pushWorkflow(payload: PluginHookPayload, ref: string, settings: RelaySettings): Promise<void> {
    if (!this.claimRef(ref)) return
    const workflowName =
      typeof payload.data['workflowName'] === 'string' ? payload.data['workflowName'] : 'Workflow'
    const stepName =
      typeof payload.data['currentStepName'] === 'string' ? payload.data['currentStepName'] : 'Étape utilisateur'
    const rawChoices = Array.isArray(payload.data['pendingChoices']) ? payload.data['pendingChoices'] : []
    const choices = rawChoices
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        id: typeof c['id'] === 'string' ? c['id'] : 'continue',
        label: typeof c['label'] === 'string' ? c['label'] : 'Continuer',
        ...(typeof c['nextStepName'] === 'string' ? { nextStepName: c['nextStepName'] } : {}),
      }))
    await this.push(
      settings,
      {
        kind: 'workflow',
        sessionId: payload.sessionId,
        ...this.header(payload.sessionId),
        ref,
        workflowName,
        stepName,
        choices: choices.length > 0 ? choices : [{ id: 'continue', label: 'Continuer' }],
      },
      'workflow',
    )
  }

  private async pushChat(payload: PluginHookPayload, settings: RelaySettings): Promise<void> {
    const text = extractMessageText(payload.data)
    if (!text) return
    const chunks = splitMessageChunks(text, MAX_CHUNK_LENGTH)
    for (let index = 0; index < chunks.length; index += 1) {
      await this.push(
        settings,
        {
          kind: 'chat',
          sessionId: payload.sessionId,
          ...this.header(payload.sessionId),
          text: chunks[index]!,
          chunk: index,
          chunks: chunks.length,
        },
        'chat',
      )
    }
  }

  private handleInbound(payload: InboundPayload): void {
    const interactions = this.context.interactions
    if (!interactions) return
    let ok = false
    if (payload.kind === 'answer') {
      ok = interactions.answerQuestion(payload.callId, payload.answer, payload.skip)
    } else if (payload.kind === 'confirm') {
      ok = interactions.confirmPath(payload.callId, payload.approved, payload.alwaysAllow)
    } else if (payload.kind === 'workflow') {
      ok = interactions.resumeWorkflow(payload.sessionId, payload.choiceId)
    }
    if (!ok) {
      this.context.logger.debug('Relay answer could not be applied (interaction already closed)', {
        kind: payload.kind,
      })
    }
  }

  /** Wire the inbound handler. Called once at register time. */
  attachInbound(): void {
    this.onInbound((payload) => this.handleInbound(payload))
  }

  async sendTest(): Promise<{ ok: boolean; sent: boolean; error?: string }> {
    const settings = this.getSettings()
    const created = await this.register()
    if (!created.ok) return { ok: false, sent: false, error: created.error ?? 'Relais injoignable' }
    this.deviceKeyCache = null
    const sent = await this.push(settings, { kind: 'resolved', ref: 'test', status: 'Message de test chiffré' }, 'test')
    if (sent) return { ok: true, sent: true }
    if (this.lastError) return { ok: false, sent: false, error: this.lastError }
    return { ok: false, sent: false, error: 'Aucun téléphone appairé : générez un code d’appairage puis appairez-le.' }
  }

  async checkStatus(): Promise<{
    ok: boolean
    text: string
    statusText: string
    statusTone: 'success' | 'warning' | 'danger' | 'neutral'
    details: Record<string, unknown>
  }> {
    const settings = this.getSettings()
    if (!settings.relayUrl) {
      const text = 'URL du relais manquante'
      return { ok: false, text, statusText: text, statusTone: 'warning', details: this.getStatus() }
    }
    let reachable = false
    let paired = false
    let lastDeviceSeenAt: number | null = null
    let pushEnabled = false
    let error: string | null = null
    try {
      await this.ensureIdentity(settings)
      const created = await this.register()
      if (!created.ok) throw new Error(created.error ?? 'relais injoignable')
      const state = await this.client!.state()
      reachable = true
      paired = state['paired'] === true
      lastDeviceSeenAt = typeof state['lastDeviceSeenAt'] === 'number' ? state['lastDeviceSeenAt'] : null
      pushEnabled = state['pushEnabled'] === true
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }
    this.relayReachable = reachable
    this.lastError = error
    this.lastDeviceSeenAt = lastDeviceSeenAt
    this.pushEnabled = pushEnabled
    const modeLabel = settings.mode === 'conversation' ? 'conversation complète' : 'interactions seulement'
    const stale = paired && (!lastDeviceSeenAt || Date.now() - lastDeviceSeenAt > DEVICE_STALE_MS)
    let text: string
    let tone: 'success' | 'warning' | 'danger'
    if (!reachable) {
      text = `Relais injoignable : ${error ?? 'erreur inconnue'}`
      tone = 'danger'
    } else if (!paired) {
      text = 'Relais joignable · téléphone non appairé (générez un code d’appairage)'
      tone = 'warning'
    } else if (stale) {
      const seen = lastDeviceSeenAt ? `vu il y a ${formatAge(Date.now() - lastDeviceSeenAt)}` : 'jamais vu'
      text = pushEnabled
        ? `Téléphone appairé (${seen}) · notifications push activées · ${modeLabel}`
        : `Téléphone appairé mais ${seen} — ouvrez la page sur le téléphone, aucune notification push n’est activée (· ${modeLabel})`
      tone = 'warning'
    } else {
      text = pushEnabled
        ? `Relais joignable · téléphone appairé · push activé · ${modeLabel}`
        : `Relais joignable · téléphone appairé · ${modeLabel}`
      tone = 'success'
    }
    const details = { ...this.getStatus(), paired, lastDeviceSeenAt, pushEnabled }
    return { ok: reachable, text, statusText: text, statusTone: tone, details }
  }

  pairCodeStatus(): { text: string; statusTone: 'success' | 'warning' | 'neutral' } {
    const identity = this.identity
    const pair = this.getPairState()
    if (!identity) {
      return { text: 'Cliquez sur « Nouveau code d’appairage » pour initialiser', statusTone: 'neutral' }
    }
    if (!pair.code) {
      return { text: `Installation ${identity.installId} · aucun code actif`, statusTone: 'warning' }
    }
    const minutes = Math.max(1, Math.ceil(((pair.expiresAt ?? Date.now()) - Date.now()) / 60000))
    return { text: `Installation ${identity.installId} · code ${pair.code} (${minutes} min)`, statusTone: 'success' }
  }

  getStatus(): Record<string, unknown> {
    const settings = this.getSettings()
    return {
      enabled: settings.enabled,
      configured: Boolean(settings.relayUrl && this.identity),
      relayUrl: settings.relayUrl || null,
      installId: this.identity?.installId ?? null,
      relayReachable: this.relayReachable,
      polling: this.pollTimer !== null,
      lastPollAt: this.lastPollAt,
      lastPushAt: this.lastPushAt,
      lastError: this.lastError,
      pairCode: this.getPairState().code,
      pairCodeExpiresAt: this.getPairState().expiresAt,
      lastDeviceSeenAt: this.lastDeviceSeenAt,
      pushEnabled: this.pushEnabled,
      mode: settings.mode,
      pairingUrl: this.buildPairingUrl(),
    }
  }

  /** Deep link the user can copy or share to the phone; empty until a code is active. */
  buildPairingUrl(): string | null {
    const settings = this.getSettings()
    const identity = this.identity
    const pair = this.getPairState()
    if (!settings.relayUrl || !identity || !pair.code) return null
    return `${settings.relayUrl}/?installId=${encodeURIComponent(identity.installId)}&code=${encodeURIComponent(pair.code)}`
  }

  publishStatus(): void {
    const status = this.getStatus()
    this.context.publish('relay-panel', 'stateText', status['enabled'] ? (this.relayReachable ? 'Actif' : 'Relais injoignable') : 'Désactivé')
    this.context.publish('relay-panel', 'relayText', status['relayUrl'] ? String(status['relayUrl']) : 'Non configuré')
    this.context.publish('relay-panel', 'installIdText', status['installId'] ? String(status['installId']) : '—')
    this.context.publish('relay-panel', 'pairCodeText', status['pairCode'] ? String(status['pairCode']) : '—')
    this.context.publish('relay-panel', 'pairUrlText', this.buildPairingUrl() ?? '—')
  }
}

export function randomPairCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = new Uint8Array(8)
  const source = globalThis.crypto.getRandomValues(bytes)
  let out = ''
  for (const byte of source) out += alphabet[byte % alphabet.length]
  return out
}

function stringField(value: unknown, prefix: string): string | null {
  return typeof value === 'string' && value.length > 0 ? `${prefix}:${value}` : null
}

function formatAge(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${Math.max(1, minutes)} min`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h`
  return `${Math.round(hours / 24)} j`
}

function readJson<T>(context: PluginContext, key: string): T | null {
  const raw = context.storage.get(key)
  if (typeof raw !== 'string' || raw.length === 0) return null
  return safeJson<T>(raw)
}

function safeJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function normalizeOptions(raw: unknown): Array<{ value: string; label: string; description?: string }> {
  if (!Array.isArray(raw)) return []
  const result: Array<{ value: string; label: string; description?: string }> = []
  for (const entry of raw) {
    if (typeof entry === 'string') {
      result.push({ value: entry, label: entry })
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>
      const label =
        typeof obj['label'] === 'string' ? obj['label'] : typeof obj['value'] === 'string' ? obj['value'] : ''
      const value = typeof obj['value'] === 'string' ? obj['value'] : label
      if (label) {
        result.push({
          value,
          label,
          ...(typeof obj['description'] === 'string' ? { description: obj['description'] } : {}),
        })
      }
    }
  }
  return result
}

function extractMessageText(data: Record<string, unknown>): string {
  if (typeof data['text'] === 'string') return data['text'].trim()
  if (Array.isArray(data['segments'])) {
    return data['segments']
      .filter(
        (seg): seg is { type: string; content: string } =>
          Boolean(seg && typeof seg === 'object') &&
          (seg as { type?: unknown }).type === 'text' &&
          typeof (seg as { content?: unknown }).content === 'string',
      )
      .map((seg) => seg.content.trim())
      .filter((part) => part.length > 0)
      .join('\n\n')
  }
  return ''
}

function splitMessageChunks(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text]
  const chunks: string[] = []
  let remaining = text
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf('\n', maxLen)
    if (splitIdx < Math.floor(maxLen * 0.5)) splitIdx = remaining.lastIndexOf(' ', maxLen)
    if (splitIdx <= 0) splitIdx = maxLen
    chunks.push(remaining.slice(0, splitIdx).trim())
    remaining = remaining.slice(splitIdx).trimStart()
  }
  if (remaining.length > 0) chunks.push(remaining)
  return chunks
}

export type { RelayEnvelope }
