import { webpush } from './webpush.js'
import type { PushSubscriptionRecord, VapidKeys } from './store.js'

/**
 * Web Push notifier. The payload carries no OpenFox content — only a fixed,
 * non-secret wake-up hint — so end-to-end encryption is preserved: the phone
 * decrypts the real message from the relay after the notification opens the app.
 */
export interface PushResult {
  ok: boolean
  result: 'sent' | 'gone' | 'failed'
  status?: number
  error?: string
}

export interface PushNotifier {
  /** Send one wake-up push. `gone` means the browser subscription expired. */
  send(installId: string, subscription: PushSubscriptionRecord, subject: string): Promise<PushResult>
}

export interface PushNotifierOptions {
  vapid: VapidKeys
  /**
   * VAPID `sub` claim. Apple's push service rejects a localhost-based subject
   * with `403 BadJwtToken`, so this must be a real contact (mailto: or https:).
   */
  subject?: string
  /** Injectable for tests; defaults to the real web-push transport. */
  sendImpl?: typeof webpush.sendNotification
}

export const DEFAULT_VAPID_SUBJECT = 'mailto:openfox-relay@openfox.jamestech.fr'

export function createPushNotifier(options: PushNotifierOptions): PushNotifier {
  const send = options.sendImpl ?? webpush.sendNotification
  const subject = options.subject ?? DEFAULT_VAPID_SUBJECT
  let configured = false

  return {
    async send(installId, subscription, effectiveSubject) {
      if (!configured) {
        webpush.setVapidDetails(subject, options.vapid.publicKey, options.vapid.privateKey)
        configured = true
      }
      const payload = JSON.stringify({ type: 'openfox-relay', installId })
      try {
        await send(
          {
            endpoint: subscription.endpoint,
            keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
          },
          payload,
          {
            vapidDetails: {
              subject: effectiveSubject || subject,
              publicKey: options.vapid.publicKey,
              privateKey: options.vapid.privateKey,
            },
            TTL: 60,
            urgency: 'high',
          },
        )
        return { ok: true, result: 'sent' }
      } catch (error) {
        const failure = error as { statusCode?: number; body?: string; message?: string }
        const status = typeof failure.statusCode === 'number' ? failure.statusCode : undefined
        if (status === 404 || status === 410) return { ok: false, result: 'gone', ...(status ? { status } : {}) }
        return {
          ok: false,
          result: 'failed',
          ...(status ? { status } : {}),
          error: failure.body || failure.message || 'push failed',
        }
      }
    },
  }
}
