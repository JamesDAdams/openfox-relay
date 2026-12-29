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

interface SessionInfo {
  id: string
  title: string
  project?: string
  lastAt: number
  pending: number
}

const STORAGE_KEY = 'openfox-relay-device'
const CACHE_KEY = 'openfox-relay-cache'
const SHOWN_KEY = 'openfox-relay-shown'
const DISMISSED_KEY = 'openfox-relay-dismissed'
const MAX_CACHED = 200
const MAX_SHOWN = 500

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
  forget: { en: 'Erase this phone', fr: 'Effacer ce téléphone' },
  conversations: { en: 'Conversations', fr: 'Conversations' },
  allConversations: { en: 'All conversations', fr: 'Toutes les conversations' },
  settings: { en: 'Settings', fr: 'Paramètres' },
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
  unknownKind: { en: 'Message', fr: 'Message' },
  relabelQuestion: { en: 'Question', fr: 'Question' },
  relabelConfirmation: { en: 'Permission', fr: 'Permission' },
  relabelWorkflow: { en: 'Workflow', fr: 'Workflow' },
  relabelResolved: { en: 'Resolved', fr: 'Résolu' },
  relabelChat: { en: 'Message', fr: 'Message' },
  noMessages: { en: 'Nothing to answer yet.', fr: 'Aucune demande pour le moment.' },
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
  relayOk: { en: 'Relay reachable', fr: 'Relais joignable' },
  relayDown: { en: 'Relay unreachable — check your network', fr: 'Relais injoignable — vérifiez votre réseau' },
  unpairedByServer: {
    en: 'This device was unpaired. Erase this phone and pair it again.',
    fr: 'Cet appareil a été dépairé. Effacez ce téléphone puis réappairez-le.',
  },
  notifications: { en: 'Enable notifications', fr: 'Activer les notifications' },
  notificationsOn: { en: 'Notifications enabled', fr: 'Notifications activées' },
  notificationsBlocked: { en: 'Notifications blocked by the browser', fr: 'Notifications bloquées par le navigateur' },
  notificationsUnsupported: {
    en: 'iOS requires the app to be added to the home screen first (Share → Add to Home Screen), then opened from there.',
    fr: 'Sur iOS, ajoutez d’abord l’app à l’écran d’accueil (Partager → Sur l’écran d’accueil), puis ouvrez-la depuis cet icône.',
  },
  notificationsDenied: { en: 'Permission denied', fr: 'Permission refusée' },
  notificationsWorking: { en: 'Requesting permission…', fr: 'Demande d’autorisation…' },
  pushTest: { en: 'Send a test notification', fr: 'Envoyer une notification test' },
  pushTestSent: { en: 'Test notification sent to this phone.', fr: 'Notification test envoyée à ce téléphone.' },
  pushTestGone: {
    en: 'Subscription expired — enable notifications again.',
    fr: 'Abonnement expiré — réactivez les notifications.',
  },
  pushTestFailed: { en: 'Push rejected: %s', fr: 'Push refusé : %s' },
  pushNotRegistered: {
    en: 'Not registered yet — tap "Enable notifications" first.',
    fr: 'Pas encore enregistré — appuyez d’abord sur « Activer les notifications ».',
  },
  buildLine: { en: 'Build %s', fr: 'Build %s' },
  updateAvailable: { en: 'New version available — reloading…', fr: 'Nouvelle version disponible — rechargement…' },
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
let lastPollOkAt = 0
let pollFailed = false
let unpairedByServer = false
let shown: string[] = []
let activeSession: string | null = null
let toastTimer: number | undefined
const sessions = new Map<string, SessionInfo>()
let cacheBuffer: Array<{ id: string; payload: OutboundPayload }> = []
let dismissed: string[] = []
let pollInFlight = false
let reloading = false

function loadShown(): string[] {
  const raw = localStorage.getItem(SHOWN_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

function persistShown(): void {
  localStorage.setItem(SHOWN_KEY, JSON.stringify(shown.slice(-MAX_SHOWN)))
}

function loadDismissed(): string[] {
  const raw = localStorage.getItem(DISMISSED_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

function dismiss(id: string): void {
  if (dismissed.includes(id)) return
  dismissed = [...dismissed, id].slice(-500)
  localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed))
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
  localStorage.removeItem('openfox-relay-push')
  state = null
  shown = []
  localStorage.removeItem(SHOWN_KEY)
  sessions.clear()
  cacheBuffer = []
  dismissed = []
  cursor = undefined
  activeSession = null
  unpairedByServer = false
  closeDrawer()
  $('feed').replaceChildren()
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
      status.textContent = response.status === 403 ? t('pairExpired') : t('pairRefused', String(response.status))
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
  toast(t('sent', payload.kind))
}

function toast(text: string): void {
  const node = $('toast')
  node.textContent = text
  node.hidden = false
  if (toastTimer) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    node.hidden = true
  }, 2600)
}

async function poll(): Promise<void> {
  if (!state) return
  if (pollInFlight) return
  pollInFlight = true
  try {
    const query = cursor ? `?after=${encodeURIComponent(cursor)}` : ''
    const result = await api<{ items: RelayEnvelope[] }>(`/v1/${encodeURIComponent(state.installId)}/outbox${query}`)
    lastPollOkAt = Date.now()
    pollFailed = false
    updatePollStatus()
    if (result.items.length === 0) return
    const acked: string[] = []
    let lastId = cursor
    for (const item of result.items) {
      lastId = item.id
      acked.push(item.id)
      rememberShown(item.id)
      // Already on screen (restored from cache, or re-delivered after a failed
      // ack): nothing to render, just acknowledge it again.
      if (hasCard(item.id)) continue
      try {
        const plain = await decrypt(state.identity, item, messageAad(state.installId, 'p2d', item.id))
        renderItem(item.id, JSON.parse(plain) as OutboundPayload)
      } catch {
        toast(t('unreadable'))
      }
    }
    await api(`/v1/${encodeURIComponent(state.installId)}/outbox`, {
      method: 'DELETE',
      body: JSON.stringify({ ids: acked }),
    })
    cursor = lastId
  } catch {
    pollFailed = true
    updatePollStatus()
  } finally {
    pollInFlight = false
  }
}

function hasCard(id: string): boolean {
  return Boolean($('feed').querySelector(`[data-item-id="${CSS.escape(id)}"]`))
}

function rememberShown(id: string): void {
  if (shown.includes(id)) return
  shown.push(id)
  if (shown.length > MAX_SHOWN) shown = shown.slice(-MAX_SHOWN)
  persistShown()
}

function updatePollStatus(): void {
  const line = $('pollStatus')
  const dot = $('statusDot')
  if (unpairedByServer) {
    line.textContent = t('unpairedByServer')
    dot.className = 'dot bad'
    return
  }
  if (pollFailed || lastPollOkAt === 0) {
    line.textContent = t('relayDown')
    dot.className = 'dot bad'
    return
  }
  line.textContent = t('relayOk')
  dot.className = 'dot ok'
}

let clockTimer: number | undefined

function startPolling(): void {
  if (pollTimer) window.clearInterval(pollTimer)
  pollTimer = window.setInterval(() => void poll(), 3000)
  if (!clockTimer)
    clockTimer = window.setInterval(() => {
      updatePollStatus()
      void checkForNewBuild()
    }, 30_000)
  void poll()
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
      rememberShown(entry.id)
      renderItem(entry.id, entry.payload)
    }
  } catch {
    localStorage.removeItem(CACHE_KEY)
  }
}

function sessionOf(payload: OutboundPayload): SessionInfo | null {
  const sessionId = 'sessionId' in payload ? payload.sessionId : undefined
  if (!sessionId) return null
  const existing = sessions.get(sessionId)
  const title =
    'sessionTitle' in payload && payload.sessionTitle
      ? payload.sessionTitle
      : (existing?.title ?? sessionId.slice(0, 8))
  const project = 'projectName' in payload && payload.projectName ? payload.projectName : existing?.project
  const next: SessionInfo = {
    id: sessionId,
    title,
    ...(project ? { project } : {}),
    lastAt: Date.now(),
    pending: existing?.pending ?? 0,
  }
  sessions.set(sessionId, next)
  return next
}

function renderItem(id: string, payload: OutboundPayload): void {
  if (dismissed.includes(id)) return
  if (hasCard(id)) return
  void remember(id, payload).catch(() => {})

  const session = sessionOf(payload)
  if (payload.kind === 'session') {
    renderSessionList()
    return
  }

  const card = document.createElement('article')
  card.className = 'card'
  card.dataset.sessionId = session?.id ?? ''
  card.dataset.itemId = id
  if (payload.kind === 'chat') card.classList.add('chat-only')

  const hidden = visibleHidden(session?.id ?? null, payload.kind === 'chat')
  card.hidden = hidden
  attachSwipe(card, id)

  const head = document.createElement('div')
  head.className = 'card-head'
  const kindLabel =
    payload.kind === 'question'
      ? t('relabelQuestion')
      : payload.kind === 'confirmation'
        ? t('relabelConfirmation')
        : payload.kind === 'workflow'
          ? t('relabelWorkflow')
          : payload.kind === 'resolved'
            ? t('relabelResolved')
            : t('relabelChat')
  const kind = document.createElement('span')
  kind.className = `kind ${payload.kind}`
  kind.textContent = kindLabel
  head.append(kind)

  const project = 'projectName' in payload ? payload.projectName : undefined
  if (project) {
    const chip = document.createElement('span')
    chip.className = 'project-chip'
    chip.textContent = project
    head.append(chip)
  }
  const title = 'sessionTitle' in payload ? payload.sessionTitle : undefined
  if (title) {
    const sessionLabel = document.createElement('span')
    sessionLabel.textContent = title
    head.append(sessionLabel)
  }
  card.append(head)

  const body = document.createElement('div')
  body.className = 'body'
  card.append(body)

  if (payload.kind === 'question') {
    body.textContent = payload.question
    const actions = document.createElement('div')
    actions.className = 'card-actions'
    if (payload.qtype === 'choice') {
      for (const option of payload.options) {
        actions.append(
          button(
            buttonLabel(option.label),
            () => wire(card, session, { kind: 'answer', id, callId: payload.callId, answer: option.value, skip: false }, `✅ ${option.label}`),
            'btn',
          ),
        )
      }
    } else if (payload.qtype === 'confirm') {
      actions.append(
        button(t('yes'), () => wire(card, session, { kind: 'answer', id, callId: payload.callId, answer: 'yes', skip: false }, t('yes')), 'btn'),
        button(t('no'), () => wire(card, session, { kind: 'answer', id, callId: payload.callId, answer: 'no', skip: false }, t('no')), 'btn'),
      )
    }
    actions.append(
      button(t('skip'), () => wire(card, session, { kind: 'answer', id, callId: payload.callId, answer: '', skip: true }, t('skipped')), 'btn'),
    )
    card.append(actions)

    const inputWrap = document.createElement('div')
    inputWrap.className = 'answer-input'
    const input = document.createElement('input')
    input.placeholder = t('freeAnswer')
    inputWrap.append(input)
    inputWrap.append(
      button(
        t('sendButton'),
        () => {
          const value = input.value.trim()
          if (!value) return
          void wire(card, session, { kind: 'answer', id, callId: payload.callId, answer: value, skip: false }, `✅ ${value}`)
        },
        'btn btn-primary',
      ),
    )
    card.append(inputWrap)
    if (session) session.pending += 1
  } else if (payload.kind === 'confirmation') {
    body.textContent = `${payload.tool}\n${payload.reason}\n${payload.paths.join('\n')}`
    const actions = document.createElement('div')
    actions.className = 'card-actions'
    actions.append(
      button(t('allow'), () => wire(card, session, { kind: 'confirm', id, callId: payload.callId, approved: true, alwaysAllow: false }, t('allow')), 'btn btn-primary'),
      button(t('deny'), () => wire(card, session, { kind: 'confirm', id, callId: payload.callId, approved: false, alwaysAllow: false }, t('deny')), 'btn'),
      button(t('allowAlways'), () => wire(card, session, { kind: 'confirm', id, callId: payload.callId, approved: true, alwaysAllow: true }, t('allowAlways')), 'btn'),
    )
    card.append(actions)
    if (session) session.pending += 1
  } else if (payload.kind === 'workflow') {
    body.textContent = `${payload.workflowName}\n${t('step', payload.stepName)}`
    const actions = document.createElement('div')
    actions.className = 'card-actions'
    for (const choice of payload.choices) {
      actions.append(
        button(
          choice.nextStepName ? `${choice.label} → ${choice.nextStepName}` : choice.label,
          () => wire(card, session, { kind: 'workflow', id, sessionId: payload.sessionId, choiceId: choice.id }, `✅ ${choice.label}`),
          'btn',
        ),
      )
    }
    card.append(actions)
    if (session) session.pending += 1
  } else if (payload.kind === 'resolved') {
    body.className = 'body muted'
    body.textContent = payload.status
    card.classList.add('resolved')
  } else {
    body.textContent = payload.text
  }

  $('feed').prepend(card)
  updateEmptyState()
  renderSessionList()
}

function buttonLabel(text: string): string {
  return text
}

/**
 * The main page ("all conversations") only lists what needs an answer: questions,
 * permission requests and workflow steps. Assistant messages are shown inside a
 * conversation (session view) only.
 */
function visibleHidden(sessionId: string | null, isChat: boolean): boolean {
  if (activeSession === null) return isChat
  return sessionId !== activeSession
}

/** Swipe a card left past half its width to remove it from the page. */
function attachSwipe(card: HTMLElement, id: string): void {
  let startX = 0
  let startY = 0
  let dx = 0
  let tracking = false

  const reset = (): void => {
    card.classList.remove('swiping')
    card.style.transform = ''
  }

  card.addEventListener(
    'touchstart',
    (event) => {
      const touch = event.touches[0]
      if (!touch) return
      startX = touch.clientX
      startY = touch.clientY
      dx = 0
      tracking = true
    },
    { passive: true },
  )

  card.addEventListener(
    'touchmove',
    (event) => {
      if (!tracking) return
      const touch = event.touches[0]
      if (!touch) return
      const moveX = touch.clientX - startX
      const moveY = touch.clientY - startY
      if (Math.abs(moveY) > Math.abs(moveX)) {
        tracking = false
        reset()
        return
      }
      dx = Math.min(0, moveX)
      if (dx < 0) {
        card.classList.add('swiping')
        card.style.transform = `translateX(${dx}px)`
      }
    },
    { passive: true },
  )

  const end = (): void => {
    if (!tracking) return
    tracking = false
    card.classList.remove('swiping')
    if (dx < -Math.min(120, card.offsetWidth * 0.35)) {
      card.classList.add('dismissing')
      dismiss(id)
      window.setTimeout(() => {
        card.remove()
        updateEmptyState()
      }, 180)
      return
    }
    reset()
  }

  card.addEventListener('touchend', end)
  card.addEventListener('touchcancel', end)
}

/** Disable the card while posting, lock on success, re-enable and warn on failure. */
function wire(card: HTMLElement, session: SessionInfo | null, payload: InboundPayload, lockText: string): Promise<void> {
  const buttons = Array.from(card.querySelectorAll('button'))
  const setDisabled = (disabled: boolean): void => {
    for (const node of buttons) node.disabled = disabled
  }
  card.querySelectorAll('.meta.error').forEach((node) => node.remove())
  setDisabled(true)
  return send(payload)
    .then(() => {
      lock(card, lockText)
      if (session) {
        session.pending = Math.max(0, session.pending - 1)
        renderSessionList()
      }
    })
    .catch(() => {
      setDisabled(false)
      const warn = document.createElement('div')
      warn.className = 'meta error'
      warn.textContent = t('sendFailed')
      card.append(warn)
    })
}

function button(text: string, onClick: () => void, className = 'btn'): HTMLButtonElement {
  const node = document.createElement('button')
  node.type = 'button'
  node.textContent = text
  node.className = className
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

function updateEmptyState(): void {
  const feed = $('feed')
  const empty = feed.querySelector('.empty')
  const hasVisible = Array.from(feed.querySelectorAll('.card')).some((card) => !(card as HTMLElement).hidden)
  if (!hasVisible && !empty) {
    const node = document.createElement('p')
    node.className = 'empty'
    node.textContent = t('noMessages')
    feed.append(node)
  } else if (hasVisible && empty) {
    empty.remove()
  }
}

function renderSessionList(): void {
  const list = $('sessionList')
  list.replaceChildren()

  const all = document.createElement('button')
  all.type = 'button'
  all.className = `session-item${activeSession === null ? ' active' : ''}`
  const allTitle = document.createElement('span')
  allTitle.className = 's-title'
  allTitle.textContent = t('allConversations')
  const allMeta = document.createElement('span')
  allMeta.className = 's-meta'
  const totalPending = [...sessions.values()].reduce((sum, item) => sum + item.pending, 0)
  allMeta.textContent = `${sessions.size} · ${totalPending}`
  all.append(allTitle, allMeta)
  all.addEventListener('click', () => selectSession(null))
  list.append(all)

  const ordered = [...sessions.values()].sort((a, b) => b.lastAt - a.lastAt)
  for (const session of ordered) {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = `session-item${activeSession === session.id ? ' active' : ''}`
    const title = document.createElement('span')
    title.className = 's-title'
    title.textContent = session.title
    const meta = document.createElement('span')
    meta.className = 's-meta'
    if (session.project) {
      const chip = document.createElement('span')
      chip.className = 'project-chip'
      chip.textContent = session.project
      meta.append(chip)
    }
    if (session.pending > 0) {
      const badge = document.createElement('span')
      badge.className = 'badge'
      badge.textContent = String(session.pending)
      meta.append(badge)
    }
    item.append(title, meta)
    item.addEventListener('click', () => selectSession(session.id))
    list.append(item)
  }
}

function selectSession(sessionId: string | null): void {
  activeSession = sessionId
  for (const card of Array.from($('feed').querySelectorAll<HTMLElement>('.card'))) {
    const owner = card.dataset.sessionId || ''
    card.hidden = visibleHidden(owner === '' ? null : owner, card.classList.contains('chat-only'))
  }
  $('sessionTitle').textContent = sessionId
    ? (sessions.get(sessionId)?.title ?? t('allConversations'))
    : t('allConversations')
  updateEmptyState()
  renderSessionList()
  closeDrawer()
}

function openDrawer(): void {
  $('drawer').classList.add('open')
  $('drawer').setAttribute('aria-hidden', 'false')
  $('scrim').hidden = false
}

function closeDrawer(): void {
  $('drawer').classList.remove('open')
  $('drawer').setAttribute('aria-hidden', 'true')
  $('scrim').hidden = true
}

function applyStaticStrings(): void {
  document.documentElement.lang = lang
  for (const node of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n]'))) {
    const key = node.dataset['i18n'] as StringKey | undefined
    if (key && key in STRINGS) node.textContent = t(key)
  }
}

type PushSupport = 'ready' | 'needs-install' | 'unsupported' | 'denied'

function pushSupport(): PushSupport {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return 'unsupported'
  }
  if (Notification.permission === 'denied') return 'denied'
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

const MY_BUILD = document.querySelector<HTMLMetaElement>('meta[name="build"]')?.content ?? ''
const RELOADED_KEY = 'openfox-relay-reloaded'

/**
 * Compare our build stamp with the server's: reload once when a newer build is
 * deployed. Guarded so a stale/missing build.json can never make us reload in a
 * loop (one reload per target build, and never while a poll or an answer is in flight).
 */
async function checkForNewBuild(): Promise<void> {
  if (!MY_BUILD || reloading) return
  try {
    const response = await fetch(`build.json?t=${Date.now()}`, { cache: 'no-store' })
    if (!response.ok) return
    const data = (await response.json()) as { build?: string }
    const next = data.build
    if (!next || next === MY_BUILD) return
    if (sessionStorage.getItem(RELOADED_KEY) === next) return
    if (pollInFlight) return
    reloading = true
    sessionStorage.setItem(RELOADED_KEY, next)
    toast(t('updateAvailable'))
    window.setTimeout(() => location.reload(), 800)
  } catch {
    // offline: try again on the next poll
  }
}

function setNotifyStatus(text: string): void {
  $('notifyStatus').textContent = text
}

async function registerPush(): Promise<void> {
  if (!state) throw new Error('not paired')
  const registration = await navigator.serviceWorker.register('sw.js', {
    scope: './',
    updateViaCache: 'none',
  })
  const vapid = await api<{ publicKey: string }>('/v1/vapid', {}, { auth: false })
  const key = base64UrlToBytes(vapid.publicKey)
  let subscription = await registration.pushManager.getSubscription()
  if (subscription) {
    // A subscription created with another server key cannot be reused.
    const existing = subscription.options?.applicationServerKey
    const sameKey =
      existing !== null &&
      existing !== undefined &&
      new Uint8Array(existing).length === key.length &&
      new Uint8Array(existing).every((byte, index) => byte === key[index])
    if (!sameKey) {
      await subscription.unsubscribe().catch(() => {})
      subscription = null
    }
  }
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: key,
    })
  }
  const keys = subscription.toJSON().keys ?? {}
  await api(`/v1/${encodeURIComponent(state.installId)}/push`, {
    method: 'POST',
    body: JSON.stringify({
      subscription: { endpoint: subscription.endpoint, keys: { p256dh: keys['p256dh'], auth: keys['auth'] } },
    }),
  })
}

async function enableNotifications(): Promise<void> {
  if (!state) return
  const support = pushSupport()
  if (support === 'unsupported' || support === 'needs-install') {
    setNotifyStatus(t('notificationsUnsupported'))
    return
  }
  if (support === 'denied') {
    setNotifyStatus(t('notificationsDenied'))
    return
  }
  setNotifyStatus(t('notificationsWorking'))
  try {
    const permission = await Notification.requestPermission()
    if (permission !== 'granted') {
      setNotifyStatus(t('notificationsDenied'))
      return
    }
    await registerPush()
    localStorage.setItem('openfox-relay-push', '1')
    setNotifyStatus(t('notificationsOn'))
  } catch (error) {
    setNotifyStatus(t('error', error instanceof Error ? error.message : String(error)))
  }
}

/** Re-register silently on every start: Safari may drop the subscription. */
async function ensurePushSubscription(): Promise<void> {
  if (!state || pushSupport() !== 'ready' || Notification.permission !== 'granted') return
  try {
    await registerPush()
    localStorage.setItem('openfox-relay-push', '1')
  } catch {
    // the phone keeps polling without push
  }
}

async function sendTestPush(): Promise<void> {
  if (!state) return
  setNotifyStatus(t('notificationsWorking'))
  try {
    const result = await api<{ ok: boolean; result: string; error?: string }>(
      `/v1/${encodeURIComponent(state.installId)}/push/test`,
      { method: 'POST', body: JSON.stringify({}) },
    )
    if (result.ok) setNotifyStatus(t('pushTestSent'))
    else if (result.result === 'gone') setNotifyStatus(t('pushTestGone'))
    else if (result.result === 'missing') setNotifyStatus(t('pushNotRegistered'))
    else setNotifyStatus(t('pushTestFailed', result.error ?? 'unknown'))
  } catch (error) {
    setNotifyStatus(t('error', error instanceof Error ? error.message : String(error)))
  }
}

function render(): void {
  const paired = Boolean(state)
  const secure = window.isSecureContext && subtleAvailable()
  $('insecureNotice').style.display = secure ? 'none' : 'block'
  $('pairSection').style.display = secure && !paired ? 'block' : 'none'
  $('app').style.display = secure && paired ? 'block' : 'none'
  if (!paired || !state) return
  $('pairInfo').textContent = t('installLine', state.installId)
  if (MY_BUILD) $('buildInfo').textContent = t('buildLine', MY_BUILD)
  const notifyButton = $<HTMLButtonElement>('notifyButton')
  const support = pushSupport()
  notifyButton.style.display = support === 'unsupported' ? 'none' : ''
  if (support === 'needs-install') {
    notifyButton.textContent = t('notificationsUnsupported')
    notifyButton.disabled = true
  } else if (support === 'denied') {
    notifyButton.textContent = t('notificationsBlocked')
    notifyButton.disabled = true
  } else {
    notifyButton.textContent = t('notifications')
  }
  renderSessionList()
  updateEmptyState()
}

function boot(): void {
  applyStaticStrings()
  state = loadState()
  dismissed = loadDismissed()
  shown = loadShown()
  const installId = params.get('installId')
  if (installId) $<HTMLInputElement>('installId').value = installId
  const code = params.get('code')
  if (code) $<HTMLInputElement>('pairCode').value = code.toUpperCase()
  $<HTMLInputElement>('relayUrl').value = state?.baseUrl ?? location.origin
  $('pairButton').addEventListener('click', () => void pair())
  $('forgetButton').addEventListener('click', () => clearState())
  $('notifyButton').addEventListener('click', () => void enableNotifications())
  $('testPushButton').addEventListener('click', () => void sendTestPush())
  $('menuButton').addEventListener('click', openDrawer)
  $('scrim').addEventListener('click', closeDrawer)
  window.addEventListener('unhandledrejection', (event) => {
    toast(t('error', event.reason instanceof Error ? event.reason.message : String(event.reason)))
    event.preventDefault()
  })
  navigator.serviceWorker?.addEventListener('message', (event) => {
    if ((event.data as { type?: string } | null)?.type === 'openfox-relay:refresh-push') {
      void ensurePushSubscription()
    }
  })
  void render()
  if (state && window.isSecureContext && subtleAvailable()) {
    void restoreCache()
    startPolling()
    void ensurePushSubscription()
  }
}

boot()
