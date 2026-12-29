import {
  decrypt,
  encrypt,
  fingerprint,
  generateKeyPair,
  messageAad,
  openLocal,
  sealLocal,
  subtleAvailable,
  type Identity,
} from '../crypto.js'
import type { InboundPayload, OutboundPayload, PairResponse, RelayEnvelope } from '../protocol.js'

interface StoredState {
  identity: Identity
  deviceToken: string
  installId: string
  pluginPublicKey: string
  baseUrl: string
}

const STORAGE_KEY = 'openfox-relay-device'
const CACHE_KEY = 'openfox-relay-cache'
const MAX_CACHED = 200
const MAX_SHOWN = 500
const MAX_CHAT_CARDS = 30

const STRINGS = {
  insecureTitle: { en: 'HTTPS required', fr: 'HTTPS requis' },
  insecureBody: {
    en: "This page must be opened over HTTPS (or from localhost): the browser's WebCrypto API, which performs all local encryption, is unavailable on plain HTTP.",
    fr: 'Cette page doit être ouverte en HTTPS (ou depuis localhost) : l’API WebCrypto du navigateur, qui fait tout le chiffrement local, est indisponible en HTTP simple.',
  },
  pairTitle: { en: 'Pair this phone', fr: 'Appairer ce téléphone' },
  pairIntro: {
    en: 'Everything is decrypted locally. The relay only stores ciphertext and never sees your data.',
    fr: 'Tout est déchiffré localement. Le relais ne stocke que du chiffré et ne voit jamais vos données.',
  },
  relayUrl: { en: 'Relay URL', fr: 'URL du relais' },
  installId: { en: 'Installation ID', fr: 'Identifiant d’installation' },
  pairCode: { en: 'Pairing code', fr: 'Code d’appairage' },
  pairAction: { en: 'Pair', fr: 'Appairer' },
  showAll: { en: 'Full conversation', fr: 'Conversation complète' },
  forget: { en: 'Erase this phone', fr: 'Effacer ce téléphone' },
  needFields: {
    en: 'Enter the installation ID and the pairing code.',
    fr: 'Renseignez l’identifiant d’installation et le code d’appairage.',
  },
  pairing: { en: 'Pairing…', fr: 'Appairage…' },
  pairExpired: {
    en: 'Code expired or already used. Generate a new one in OpenFox.',
    fr: 'Code expiré ou déjà utilisé. Générez-en un nouveau dans OpenFox.',
  },
  pairRefused: { en: 'Pairing refused (HTTP %s).', fr: 'Appairage refusé (HTTP %s).' },
  pairDone: { en: 'Paired · plugin key fingerprint: %s', fr: 'Appairé · empreinte de la clé du plugin : %s' },
  error: { en: 'Error: %s', fr: 'Erreur : %s' },
  sent: { en: 'Reply sent (%s).', fr: 'Réponse envoyée (%s).' },
  sendFailed: { en: 'Sending failed — check the connection and retry.', fr: 'Envoi échoué — vérifiez la connexion et réessayez.' },
  unreadable: { en: 'Message unreadable (wrong key?)', fr: 'Message illisible (mauvaise clé ?)' },
  unknownKind: { en: 'unknown', fr: 'inconnu' },
  relabelQuestion: { en: 'Question', fr: 'Question' },
  relabelConfirmation: { en: 'Confirmation', fr: 'Confirmation' },
  relabelWorkflow: { en: 'Workflow', fr: 'Workflow' },
  relabelResolved: { en: 'Resolved', fr: 'Résolu' },
  conversation: { en: 'Conversation', fr: 'Conversation' },
  installLine: { en: 'Installation %s', fr: 'Installation %s' },
  yes: { en: '✅ Yes', fr: '✅ Oui' },
  no: { en: '❌ No', fr: '❌ Non' },
  skip: { en: '⏭️ Skip', fr: '⏭️ Ignorer' },
  skipped: { en: '⏭️ Skipped', fr: '⏭️ Ignoré' },
  freeAnswer: { en: 'Free-text answer…', fr: 'Réponse libre…' },
  sendButton: { en: 'Send', fr: 'Envoyer' },
  allow: { en: '✅ Allow', fr: '✅ Autoriser' },
  deny: { en: '❌ Deny', fr: '❌ Refuser' },
  allowAlways: { en: '🔓 Always allow', fr: '🔓 Toujours autoriser' },
  step: { en: 'Step: %s', fr: 'Étape : %s' },
  relayOk: { en: 'Relay reachable · %s s ago', fr: 'Relais joignable · il y a %s s' },
  relayDown: { en: 'Relay unreachable — check your network', fr: 'Relais injoignable — vérifiez votre réseau' },
  unpairedByServer: {
    en: 'This device was unpaired. Erase this phone and pair it again.',
    fr: 'Cet appareil a été dépairé. Effacez ce téléphone puis réappairez-le.',
  },
  notifications: { en: 'Enable notifications', fr: 'Activer les notifications' },
  notificationsOn: { en: 'Notifications enabled', fr: 'Notifications activées' },
  notificationsBlocked: { en: 'Notifications blocked by the browser', fr: 'Notifications bloquées par le navigateur' },
  notificationsUnsupported: {
    en: 'Notifications unavailable here (iOS needs the app added to the home screen)',
    fr: 'Notifications indisponibles ici (sur iOS, ajoutez l’app à l’écran d’accueil)',
  },
  notificationsDenied: { en: 'Permission denied', fr: 'Permission refusée' },
  allowNotifs: { en: 'Enable notifications for %s?', fr: 'Autoriser les notifications pour %s ?' },
} as const

type StringKey = keyof typeof STRINGS

const params = new URLSearchParams(location.search)
const lang: 'en' | 'fr' =
  params.get('lang') === 'fr' || (params.get('lang') === null && navigator.language.startsWith('fr')) ? 'fr' : 'en'

function t(key: StringKey, ...args: string[]): string {
  let value: string = STRINGS[key][lang]
  for (const arg of args) value = value.replace('%s', arg)
  return value
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

let state: StoredState | null = null
let cursor: string | undefined
let pollTimer: number | undefined
let filter: 'interactions' | 'all' = 'interactions'
let lastPollOkAt = 0
let pollFailed = false
let unpairedByServer = false
let shown: string[] = []
const chats = new Map<string, HTMLElement>()
let cacheBuffer: Array<{ id: string; payload: OutboundPayload }> = []

function labelFor(kind: string): string {
  if (kind === 'question') return t('relabelQuestion')
  if (kind === 'confirmation') return t('relabelConfirmation')
  if (kind === 'workflow') return t('relabelWorkflow')
  if (kind === 'resolved') return t('relabelResolved')
  return t('unknownKind')
}

function loadState(): StoredState | null {
  const raw = localStorage.getItem(STORAGE_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw) as StoredState
  } catch {
    return null
  }
}

function saveState(next: StoredState): void {
  state = next
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
}

function clearState(): void {
  localStorage.removeItem(STORAGE_KEY)
  localStorage.removeItem(CACHE_KEY)
  state = null
  shown = []
  chats.clear()
  cacheBuffer = []
  cursor = undefined
  unpairedByServer = false
  if (pollTimer) window.clearInterval(pollTimer)
  pollTimer = undefined
  void render()
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

async function api<T>(path: string, init: RequestInit = {}, options: { auth?: boolean } = {}): Promise<T> {
  const base = state?.baseUrl ?? ($<HTMLInputElement>('relayUrl').value.trim().replace(/\/+$/, '') || location.origin)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.auth !== false && state) headers['authorization'] = `Bearer ${state.deviceToken}`
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { ...headers, ...((init.headers as Record<string, string> | undefined) ?? {}) },
  })
  if (!response.ok) {
    if (response.status === 401 && options.auth !== false) {
      unpairedByServer = true
      updatePollStatus()
    }
    throw new HttpError(response.status)
  }
  return (await response.json()) as T
}

async function pair(): Promise<void> {
  const baseUrl = $<HTMLInputElement>('relayUrl').value.trim().replace(/\/+$/, '') || location.origin
  const installId = $<HTMLInputElement>('installId').value.trim()
  const code = $<HTMLInputElement>('pairCode').value.trim().toUpperCase()
  const status = $<HTMLParagraphElement>('pairStatus')
  if (!installId || !code) {
    status.textContent = t('needFields')
    return
  }
  status.textContent = t('pairing')
  try {
    const identity = await generateKeyPair()
    const response = await fetch(`${baseUrl}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId, code, devicePublicKey: identity.publicKey }),
    })
    if (!response.ok) {
      status.textContent =
        response.status === 403 ? t('pairExpired') : t('pairRefused', String(response.status))
      return
    }
    const payload = (await response.json()) as PairResponse
    saveState({
      identity,
      deviceToken: payload.deviceToken,
      installId,
      pluginPublicKey: payload.pluginPublicKey,
      baseUrl,
    })
    unpairedByServer = false
    status.textContent = t('pairDone', await fingerprint(payload.pluginPublicKey))
    startPolling()
    void render()
  } catch (error) {
    status.textContent = t('error', error instanceof Error ? error.message : String(error))
  }
}

/** POST one encrypted answer; throws when the relay refuses it. */
async function send(payload: InboundPayload): Promise<void> {
  if (!state) throw new Error('not paired')
  const id = `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const sealed = await encrypt(state.pluginPublicKey, JSON.stringify(payload), messageAad(state.installId, 'd2p', id))
  await api(`/v1/${encodeURIComponent(state.installId)}/inbox`, {
    method: 'POST',
    body: JSON.stringify({ id, kind: payload.kind, ...sealed }),
  })
  note(t('sent', payload.kind))
}

function note(text: string): void {
  const node = document.createElement('p')
  node.className = 'muted'
  node.textContent = text
  $('feed').prepend(node)
}

async function poll(): Promise<void> {
  if (!state) return
  try {
    const query = cursor ? `?after=${encodeURIComponent(cursor)}` : ''
    const result = await api<{ items: RelayEnvelope[] }>(`/v1/${encodeURIComponent(state.installId)}/outbox${query}`)
    lastPollOkAt = Date.now()
    pollFailed = false
    updatePollStatus()
    if (result.items.length === 0) return
    const acked: string[] = []
    for (const item of result.items) {
      cursor = item.id
      acked.push(item.id)
      if (shown.includes(item.id)) continue
      rememberShown(item.id)
      try {
        const plain = await decrypt(state.identity, item, messageAad(state.installId, 'p2d', item.id))
        renderItem(item.id, JSON.parse(plain) as OutboundPayload)
      } catch {
        note(t('unreadable'))
      }
    }
    await api(`/v1/${encodeURIComponent(state.installId)}/outbox`, {
      method: 'DELETE',
      body: JSON.stringify({ ids: acked }),
    })
  } catch {
    pollFailed = true
    updatePollStatus()
  }
}

function rememberShown(id: string): void {
  shown.push(id)
  if (shown.length > MAX_SHOWN) shown = shown.slice(-MAX_SHOWN)
}

function updatePollStatus(): void {
  const line = $('pollStatus')
  if (unpairedByServer) {
    line.textContent = t('unpairedByServer')
    return
  }
  if (pollFailed || lastPollOkAt === 0) {
    line.textContent = t('relayDown')
    return
  }
  line.textContent = t('relayOk', String(Math.max(0, Math.round((Date.now() - lastPollOkAt) / 1000))))
}

let clockTimer: number | undefined

function startPolling(): void {
  if (pollTimer) window.clearInterval(pollTimer)
  pollTimer = window.setInterval(() => void poll(), 3000)
  if (!clockTimer) clockTimer = window.setInterval(updatePollStatus, 1000)
  void poll()
}

function chatCard(key: string, title: string): HTMLElement {
  const existing = chats.get(key)
  if (existing) return existing
  const card = document.createElement('article')
  card.className = 'card chat-card'
  card.style.display = filter === 'all' ? '' : 'none'
  const meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = `${t('conversation')} — ${title}`
  card.append(meta)
  const body = document.createElement('div')
  body.className = 'body chat'
  card.append(body)
  $('feed').prepend(card)
  chats.set(key, card)
  while (chats.size > MAX_CHAT_CARDS) {
    const oldest = chats.keys().next()
    if (oldest.done) break
    chats.get(oldest.value)?.remove()
    chats.delete(oldest.value)
  }
  return card
}

async function remember(id: string, payload: OutboundPayload): Promise<void> {
  if (!state) return
  if (cacheBuffer.some((existing) => existing.id === id)) return
  cacheBuffer = [...cacheBuffer, { id, payload }].slice(-MAX_CACHED)
  const sealed = await sealLocal(state.identity, JSON.stringify(cacheBuffer))
  localStorage.setItem(CACHE_KEY, JSON.stringify(sealed))
}

async function restoreCache(): Promise<void> {
  if (!state) return
  const raw = localStorage.getItem(CACHE_KEY)
  if (!raw) return
  try {
    const sealed = JSON.parse(raw) as { iv: string; ct: string }
    cacheBuffer = JSON.parse(await openLocal(state.identity, sealed)) as Array<{ id: string; payload: OutboundPayload }>
    for (const entry of cacheBuffer) {
      if (shown.includes(entry.id)) continue
      rememberShown(entry.id)
      renderItem(entry.id, entry.payload)
    }
  } catch {
    localStorage.removeItem(CACHE_KEY)
  }
}

/** Disable the card while posting, lock on success, re-enable and warn on failure. */
function wire(card: HTMLElement, payload: InboundPayload, lockText: string): void {
  const buttons = Array.from(card.querySelectorAll('button'))
  const setDisabled = (disabled: boolean): void => {
    for (const node of buttons) node.disabled = disabled
  }
  if (card.querySelector('.meta.error')) card.querySelectorAll('.meta.error').forEach((n) => n.remove())
  setDisabled(true)
  void send(payload)
    .then(() => {
      lock(card, lockText)
    })
    .catch(() => {
      setDisabled(false)
      const warn = document.createElement('div')
      warn.className = 'meta error'
      warn.textContent = t('sendFailed')
      card.append(warn)
    })
}

function renderItem(id: string, payload: OutboundPayload): void {
  void remember(id, payload).catch(() => {})

  if (payload.kind === 'chat') {
    const where = `${payload.projectName ? `${payload.projectName} · ` : ''}${payload.sessionTitle ?? payload.sessionId}`
    const card = chatCard(payload.sessionId, where)
    const line = document.createElement('div')
    line.className = 'chunk'
    line.textContent = payload.text
    const body = card.querySelector('.body.chat')
    if (body) body.append(line)
    return
  }

  const card = document.createElement('article')
  card.className = 'card'
  const meta = document.createElement('div')
  meta.className = 'meta'
  if (payload.kind !== 'resolved') {
    const where = `${payload.projectName ? `${payload.projectName} · ` : ''}${payload.sessionTitle ?? payload.sessionId}`
    meta.textContent = `${labelFor(payload.kind)} — ${where}`
    card.append(meta)
  } else {
    meta.textContent = labelFor(payload.kind)
    card.append(meta)
  }

  const body = document.createElement('div')
  body.className = 'body'
  card.append(body)

  if (payload.kind === 'question') {
    body.textContent = payload.question
    const buttons: HTMLElement[] = []
    if (payload.qtype === 'choice') {
      for (const option of payload.options) {
        buttons.push(
          button(option.label, () => {
            wire(card, { kind: 'answer', id, callId: payload.callId, answer: option.value, skip: false }, `✅ ${option.label}`)
          }),
        )
      }
    } else if (payload.qtype === 'confirm') {
      buttons.push(
        button(t('yes'), () => {
          wire(card, { kind: 'answer', id, callId: payload.callId, answer: 'yes', skip: false }, t('yes'))
        }),
        button(t('no'), () => {
          wire(card, { kind: 'answer', id, callId: payload.callId, answer: 'no', skip: false }, t('no'))
        }),
      )
    }
    buttons.push(
      button(
        t('skip'),
        () => {
          wire(card, { kind: 'answer', id, callId: payload.callId, answer: '', skip: true }, t('skipped'))
        },
        'ghost',
      ),
    )
    card.append(...buttons)

    const input = document.createElement('input')
    input.placeholder = t('freeAnswer')
    card.append(input)
    const submit = button(t('sendButton'), () => {
      const value = input.value.trim()
      if (!value) return
      wire(card, { kind: 'answer', id, callId: payload.callId, answer: value, skip: false }, `✅ ${value}`)
    })
    card.append(submit)
  } else if (payload.kind === 'confirmation') {
    body.textContent = `${payload.tool}\n${payload.reason}\n${payload.paths.join('\n')}`
    card.append(
      button(t('allow'), () => {
        wire(card, { kind: 'confirm', id, callId: payload.callId, approved: true, alwaysAllow: false }, t('allow'))
      }),
      button(t('deny'), () => {
        wire(card, { kind: 'confirm', id, callId: payload.callId, approved: false, alwaysAllow: false }, t('deny'))
      }),
      button(
        t('allowAlways'),
        () => {
          wire(card, { kind: 'confirm', id, callId: payload.callId, approved: true, alwaysAllow: true }, t('allowAlways'))
        },
        'ghost',
      ),
    )
  } else if (payload.kind === 'workflow') {
    body.textContent = `${payload.workflowName}\n${t('step', payload.stepName)}`
    for (const choice of payload.choices) {
      card.append(
        button(choice.nextStepName ? `${choice.label} → ${choice.nextStepName}` : choice.label, () => {
          wire(card, { kind: 'workflow', id, sessionId: payload.sessionId, choiceId: choice.id }, `✅ ${choice.label}`)
        }),
      )
    }
  } else {
    body.className = 'body muted'
    body.textContent = payload.status
  }

  $('feed').prepend(card)
}

function button(text: string, onClick: () => void, className = ''): HTMLButtonElement {
  const node = document.createElement('button')
  node.type = 'button'
  node.textContent = text
  if (className) node.className = className
  node.addEventListener('click', onClick)
  return node
}

function lock(card: HTMLElement, text: string): void {
  for (const child of Array.from(card.querySelectorAll('button'))) {
    child.setAttribute('disabled', 'true')
  }
  const node = document.createElement('div')
  node.className = 'meta'
  node.textContent = text
  card.append(node)
}

function applyStaticStrings(): void {
  document.documentElement.lang = lang
  for (const node of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n]'))) {
    const key = node.dataset['i18n'] as StringKey | undefined
    if (key && key in STRINGS) node.textContent = t(key)
  }
}

type PushSupport = 'ready' | 'needs-install' | 'unsupported' | 'denied' | 'off'

function pushSupport(): PushSupport {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return 'unsupported'
  }
  if (Notification.permission === 'denied') return 'denied'
  // iOS Safari exposes PushManager only for home-screen web apps.
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) && !standalone) return 'needs-install'
  return 'ready'
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  const binary = atob(padded)
  const out = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

async function subscribeToPush(): Promise<void> {
  if (!state) return
  const line = $('pollStatus')
  const support = pushSupport()
  if (support === 'unsupported' || support === 'needs-install') {
    line.textContent = t('notificationsUnsupported')
    return
  }
  if (support === 'denied') {
    line.textContent = t('notificationsDenied')
    return
  }
  if (!window.confirm(t('allowNotifs', location.host))) return
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') {
    line.textContent = t('notificationsDenied')
    return
  }
  try {
    const registration = await navigator.serviceWorker.register('sw.js')
    const vapid = await api<{ publicKey: string }>('/v1/vapid', {}, { auth: false })
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(vapid.publicKey),
    })
    const keys = subscription.toJSON().keys ?? {}
    await api(`/v1/${encodeURIComponent(state.installId)}/push`, {
      method: 'POST',
      body: JSON.stringify({
        subscription: { endpoint: subscription.endpoint, keys: { p256dh: keys['p256dh'], auth: keys['auth'] } },
      }),
    })
    line.textContent = t('notificationsOn')
    localStorage.setItem('openfox-relay-push', '1')
  } catch (error) {
    line.textContent = t('error', error instanceof Error ? error.message : String(error))
  }
}

async function ensurePushSubscription(): Promise<void> {
  if (!state || pushSupport() !== 'ready' || Notification.permission !== 'granted') return
  try {
    const registration = await navigator.serviceWorker.register('sw.js')
    const subscription = await registration.pushManager.getSubscription()
    if (!subscription) {
      await subscribeToPush()
      return
    }
    const keys = subscription.toJSON().keys ?? {}
    await api(`/v1/${encodeURIComponent(state.installId)}/push`, {
      method: 'POST',
      body: JSON.stringify({
        subscription: { endpoint: subscription.endpoint, keys: { p256dh: keys['p256dh'], auth: keys['auth'] } },
      }),
    })
  } catch {
    // best effort: the phone keeps polling without push
  }
}

function render(): void {
  const paired = Boolean(state)
  const secure = window.isSecureContext && subtleAvailable()
  $('insecureNotice').style.display = secure ? 'none' : 'block'
  $('pairSection').style.display = secure && !paired ? 'block' : 'none'
  $('feedSection').style.display = secure && paired ? 'block' : 'none'
  if (paired && state) $('pairInfo').textContent = t('installLine', state.installId)
  const notifyButton = $<HTMLButtonElement>('notifyButton')
  const support = pushSupport()
  notifyButton.style.display = support === 'unsupported' ? 'none' : ''
  if (support === 'needs-install') notifyButton.textContent = t('notificationsUnsupported')
  else if (support === 'denied') notifyButton.textContent = t('notificationsBlocked')
  else notifyButton.textContent = t('notifications')
}

function toggleChats(): void {
  filter = $<HTMLInputElement>('showAll').checked ? 'all' : 'interactions'
  for (const card of chats.values()) {
    card.style.display = filter === 'all' ? '' : 'none'
  }
}

function boot(): void {
  applyStaticStrings()
  state = loadState()
  const installId = params.get('installId')
  if (installId) $<HTMLInputElement>('installId').value = installId
  const code = params.get('code')
  if (code) $<HTMLInputElement>('pairCode').value = code.toUpperCase()
  $<HTMLInputElement>('relayUrl').value = state?.baseUrl ?? location.origin
  $('pairButton').addEventListener('click', () => void pair())
  $('forgetButton').addEventListener('click', () => clearState())
  $('showAll').addEventListener('change', toggleChats)
  $('notifyButton').addEventListener('click', () => void subscribeToPush())
  window.addEventListener('unhandledrejection', (event) => {
    note(t('error', event.reason instanceof Error ? event.reason.message : String(event.reason)))
    event.preventDefault()
  })
  void render()
  if (state && window.isSecureContext && subtleAvailable()) {
    void restoreCache()
    startPolling()
    void ensurePushSubscription()
  }
}

boot()
