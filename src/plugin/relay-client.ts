import type { Ciphertext, RelayEnvelope } from '../protocol.js'

export type { RelayEnvelope }

export interface RelayClientOptions {
  baseUrl: string
  installId: string
  token: string
  fetchImpl?: typeof fetch
}

export interface RelayClient {
  register(publicKey: string): Promise<void>
  createPairCode(code: string, ttlMs: number): Promise<void>
  push(box: 'outbox' | 'inbox', envelope: Ciphertext & { id?: string; kind?: string }): Promise<string>
  list(box: 'outbox' | 'inbox', afterId?: string): Promise<RelayEnvelope[]>
  remove(box: 'outbox' | 'inbox', ids: string[]): Promise<number>
  state(): Promise<Record<string, unknown>>
}

export class RelayHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'RelayHttpError'
  }
}

export function createRelayClient(options: RelayClientOptions): RelayClient {
  const fetchImpl = options.fetchImpl ?? fetch
  const base = options.baseUrl.replace(/\/+$/, '')
  const root = `${base}/v1/${encodeURIComponent(options.installId)}`

  const call = async <T>(path: string, init: RequestInit & { auth?: boolean } = {}): Promise<T> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (init.auth !== false) headers['authorization'] = `Bearer ${options.token}`
    const response = await fetchImpl(`${path.startsWith('http') ? path : `${root}${path}`}`, {
      ...init,
      headers: { ...headers, ...((init.headers as Record<string, string> | undefined) ?? {}) },
      signal: init.signal ?? AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new RelayHttpError(`relay ${response.status}: ${text.slice(0, 120)}`, response.status)
    }
    return (await response.json()) as T
  }

  return {
    async register(publicKey) {
      await call(`${base}/v1/installations/register`, {
        method: 'POST',
        auth: false,
        body: JSON.stringify({ installId: options.installId, token: options.token, publicKey }),
      })
    },
    async createPairCode(code, ttlMs) {
      await call('/pair-code', { method: 'POST', body: JSON.stringify({ code, ttlMs }) })
    },
    async push(box, envelope) {
      const result = await call<{ id: string }>(`/${box}`, {
        method: 'POST',
        body: JSON.stringify(envelope),
      })
      return result.id
    },
    async list(box, afterId) {
      const query = afterId ? `?after=${encodeURIComponent(afterId)}` : ''
      const result = await call<{ items: RelayEnvelope[] }>(`/${box}${query}`, { method: 'GET' })
      return result.items
    },
    async remove(box, ids) {
      const result = await call<{ removed: number }>(`/${box}`, {
        method: 'DELETE',
        body: JSON.stringify({ ids }),
      })
      return result.removed
    },
    async state() {
      return call<Record<string, unknown>>('/state', { method: 'GET' })
    },
  }
}
