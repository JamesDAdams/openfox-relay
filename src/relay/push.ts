import { webpush } from './webpush.js'
import type { PushSubscriptionRecord, VapidKeys } from './store.js'

/**
 * Web Push notifier. The payload carries no OpenFox content — only a fixed,
 * non-secret wake-up hint — so end-to-end encryption is preserved: the phone
 * decrypts the real message from the relay after the notification opens the app.
 */
export interface PushNotifier {
  /** Send one wake-up push. Returns `gone` when the browser subscription expired. */
  send(installId: string, subscription: PushSubscriptionRecord, subject: string): Promise<'sent' | 'gone' | 'failed'>
}

export interface PushNotifierOptions {
  vapid: VapidKeys
  /** VAPID `sub` claim: a mailto: or https: URL identifying the sender. */
  subject?: string
  /** Injectable for tests; defaults to the real web-push transport. */
  sendImpl?: typeof webpush.sendNotification
}

export function createPushNotifier(options: PushNotifierOptions): PushNotifier {
  const send = options.sendImpl ?? webpush.sendNotification
  const subject = options.subject ?? 'mailto:openfox-relay@localhost'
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
        return 'sent'
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode
        if (status === 404 || status === 410) return 'gone'
        return 'failed'
      }
    },
  }
}
