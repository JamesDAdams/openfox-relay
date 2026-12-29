import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { webpush } from './webpush.js'
import type { RelayEnvelope } from '../protocol.js'

export type { RelayEnvelope }

export interface PushSubscriptionRecord {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

interface Installation {
  installId: string
  installTokenHash: string
  pluginPublicKey: string
  deviceTokenHash: string | null
  devicePublicKey: string | null
  lastDeviceSeenAt: number | null
  pushSubscription: PushSubscriptionRecord | null
  outbox: RelayEnvelope[]
  inbox: RelayEnvelope[]
}

export interface VapidKeys {
  publicKey: string
  privateKey: string
}

interface PairCode {
  codeHash: string
  installId: string
  expiresAt: number
}

export interface RelayOptions {
  ttlMs?: number
  maxBoxSize?: number
  maxBodyBytes?: number
  maxInstallations?: number
  dataFile?: string
}

const DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000
const DEFAULT_MAX_BOX = 200
const DEFAULT_MAX_BODY = 256 * 1024
const DEFAULT_MAX_INSTALLATIONS = 1000
const SAVE_DEBOUNCE_MS = 2000

export function generateVapidKeys(): VapidKeys {
  const keys = webpush.generateVAPIDKeys()
  return { publicKey: keys.publicKey, privateKey: keys.privateKey }
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export class RelayStore {
  private readonly installations = new Map<string, Installation>()
  private readonly pairCodes = new Map<string, PairCode>()
  private readonly ttlMs: number
  private readonly maxBoxSize: number
  readonly maxBodyBytes: number
  readonly maxInstallations: number
  private readonly dataFile?: string
  private vapid: VapidKeys | null = null
  private dirty = false
  private saveTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: RelayOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.maxBoxSize = options.maxBoxSize ?? DEFAULT_MAX_BOX
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY
    this.maxInstallations = options.maxInstallations ?? DEFAULT_MAX_INSTALLATIONS
    if (options.dataFile) {
      this.dataFile = options.dataFile
      this.load()
    }
  }

  register(
    installId: string,
    installToken: string,
    pluginPublicKey: string,
  ): 'created' | 'exists' | 'conflict' | 'full' {
    const existing = this.installations.get(installId)
    if (existing) {
      return existing.installTokenHash === hash(installToken) ? 'exists' : 'conflict'
    }
    if (this.installations.size >= this.maxInstallations) return 'full'
    this.installations.set(installId, {
      installId,
      installTokenHash: hash(installToken),
      pluginPublicKey,
      deviceTokenHash: null,
      devicePublicKey: null,
      lastDeviceSeenAt: null,
      pushSubscription: null,
      outbox: [],
      inbox: [],
    })
    this.markDirty()
    return 'created'
  }

  createPairCode(installId: string, code: string, ttlMs: number): void {
    this.pairCodes.set(hash(code), {
      codeHash: hash(code),
      installId,
      expiresAt: Date.now() + ttlMs,
    })
  }

  pair(
    installId: string,
    code: string,
    devicePublicKey: string,
  ): { ok: true; deviceToken: string; pluginPublicKey: string } | { ok: false; reason: 'invalid' | 'unknown' } {
    const key = hash(code)
    const entry = this.pairCodes.get(key)
    if (!entry || entry.installId !== installId || entry.expiresAt < Date.now()) {
      this.pairCodes.delete(key)
      return { ok: false, reason: 'invalid' }
    }
    const installation = this.installations.get(installId)
    if (!installation) return { ok: false, reason: 'unknown' }
    this.pairCodes.delete(key)
    const deviceToken = randomBytes(32).toString('base64url')
    installation.deviceTokenHash = hash(deviceToken)
    installation.devicePublicKey = devicePublicKey
    installation.lastDeviceSeenAt = Date.now()
    this.markDirty()
    return { ok: true, deviceToken, pluginPublicKey: installation.pluginPublicKey }
  }

  authorize(installId: string, token: string): { role: 'plugin' } | { role: 'device' } | null {
    const installation = this.installations.get(installId)
    if (!installation) return null
    const tokenHash = hash(token)
    if (tokenHash === installation.installTokenHash) return { role: 'plugin' }
    if (installation.deviceTokenHash && tokenHash === installation.deviceTokenHash) return { role: 'device' }
    return null
  }

  push(box: 'outbox' | 'inbox', installId: string, envelope: RelayEnvelope): boolean {
    const installation = this.installations.get(installId)
    if (!installation) return false
    this.sweep(installation)
    const list = installation[box]
    if (list.length >= this.maxBoxSize) list.shift()
    list.push(envelope)
    this.markDirty()
    return true
  }

  list(box: 'outbox' | 'inbox', installId: string, afterId?: string): RelayEnvelope[] {
    const installation = this.installations.get(installId)
    if (!installation) return []
    this.sweep(installation)
    const list = installation[box]
    if (!afterId) return [...list]
    const index = list.findIndex((item) => item.id === afterId)
    return index === -1 ? [...list] : list.slice(index + 1)
  }

  remove(box: 'outbox' | 'inbox', installId: string, ids: string[]): number {
    const installation = this.installations.get(installId)
    if (!installation) return 0
    const before = installation[box].length
    const drop = new Set(ids)
    installation[box] = installation[box].filter((item) => !drop.has(item.id))
    if (installation[box].length !== before) this.markDirty()
    return before - installation[box].length
  }

  /** Volatile: `lastDeviceSeenAt` is only flushed with the next real mutation. */
  touchDevice(installId: string): void {
    const installation = this.installations.get(installId)
    if (installation) installation.lastDeviceSeenAt = Date.now()
  }

  view(installId: string):
    | {
        installId: string
        paired: boolean
        devicePublicKey: string | null
        pluginPublicKey: string
        pendingOutbox: number
        pendingInbox: number
        lastDeviceSeenAt: number | null
      }
    | null {
    const installation = this.installations.get(installId)
    if (!installation) return null
    this.sweep(installation)
    return {
      installId: installation.installId,
      paired: Boolean(installation.deviceTokenHash),
      devicePublicKey: installation.devicePublicKey,
      pluginPublicKey: installation.pluginPublicKey,
      pendingOutbox: installation.outbox.length,
      pendingInbox: installation.inbox.length,
      lastDeviceSeenAt: installation.lastDeviceSeenAt,
    }
  }

  setPushSubscription(installId: string, subscription: PushSubscriptionRecord): boolean {
    const installation = this.installations.get(installId)
    if (!installation) return false
    installation.pushSubscription = subscription
    this.markDirty()
    return true
  }

  clearPushSubscription(installId: string): boolean {
    const installation = this.installations.get(installId)
    if (!installation) return false
    if (installation.pushSubscription === null) return false
    installation.pushSubscription = null
    this.markDirty()
    return true
  }

  getPushSubscription(installId: string): PushSubscriptionRecord | null {
    return this.installations.get(installId)?.pushSubscription ?? null
  }

  pairedInstallations(): string[] {
    return [...this.installations.values()]
      .filter((item) => Boolean(item.deviceTokenHash) && Boolean(item.pushSubscription))
      .map((item) => item.installId)
  }

  /** VAPID key pair for Web Push; generated once and persisted with the store. */
  vapidKeys(): VapidKeys {
    if (this.vapid) return this.vapid
    this.vapid = generateVapidKeys()
    this.markDirty()
    return this.vapid
  }

  /** Flush pending writes immediately (called on shutdown). */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (this.dirty) this.save()
  }

  private markDirty(): void {
    this.dirty = true
    if (!this.dataFile) return
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.flush()
    }, SAVE_DEBOUNCE_MS)
    this.saveTimer.unref?.()
  }

  private sweep(installation: Installation): void {
    const cutoff = Date.now() - this.ttlMs
    const expired = (item: RelayEnvelope): boolean => item.createdAt < cutoff
    const before = installation.outbox.length + installation.inbox.length
    installation.outbox = installation.outbox.filter((item) => !expired(item))
    installation.inbox = installation.inbox.filter((item) => !expired(item))
    if (installation.outbox.length + installation.inbox.length !== before) this.markDirty()
    for (const [key, entry] of this.pairCodes) {
      if (entry.expiresAt < Date.now()) this.pairCodes.delete(key)
    }
  }

  private load(): void {
    if (!this.dataFile) return
    try {
      const raw = JSON.parse(readFileSync(this.dataFile, 'utf8')) as Record<string, unknown>
      const vapid = raw['vapid']
      if (vapid && typeof vapid === 'object') {
        const candidate = vapid as VapidKeys
        if (typeof candidate.publicKey === 'string' && typeof candidate.privateKey === 'string') {
          this.vapid = candidate
        }
      }
      const installations = raw['installations']
      if (Array.isArray(installations)) {
        for (const item of installations) {
          if (item && typeof item === 'object') {
            const entry = item as Installation
            if (entry.pushSubscription === undefined) entry.pushSubscription = null
            this.installations.set(entry.installId, entry)
          }
        }
      }
    } catch {
      // missing or corrupt data file: start empty
    }
  }

  private save(): void {
    if (!this.dataFile || !this.dirty) return
    this.dirty = false
    mkdirSync(dirname(this.dataFile), { recursive: true })
    const payload = JSON.stringify({
      installations: [...this.installations.values()],
      ...(this.vapid ? { vapid: this.vapid } : {}),
    })
    const tmp = `${this.dataFile}.tmp`
    writeFileSync(tmp, payload, { mode: 0o600 })
    renameSync(tmp, this.dataFile)
  }
}

export function newEnvelopeId(): string {
  return randomBytes(9).toString('base64url')
}
