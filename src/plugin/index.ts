import { RelayBridge } from './bridge.js'
import { SETTINGS_SCHEMA } from './settings.js'
import type { PluginHookEvent, PluginRegistry } from './types.js'

export { RelayBridge } from './bridge.js'
export { SETTINGS_SCHEMA, parseSettings } from './settings.js'
export { createRelayClient } from './relay-client.js'
export * as crypto from '../crypto.js'
export type * from './types.js'

let activeBridge: RelayBridge | null = null

const HOOK_EVENTS: PluginHookEvent[] = [
  'session.created',
  'user.question',
  'user.question.resolved',
  'user.confirmation',
  'user.confirmation.resolved',
  'workflow.execution.changed',
  'message.created',
]

export function register(registry: PluginRegistry): void {
  const { context } = registry
  const bridge = new RelayBridge(context)
  activeBridge = bridge
  bridge.attachInbound()

  registry.registerSettings(SETTINGS_SCHEMA)

  for (const event of HOOK_EVENTS) {
    registry.registerHook(event, async (payload) => {
      await bridge.handleHook(payload)
    })
  }

  registry.registerUiAction({
    id: 'relay-open-panel',
    slot: 'plugin.menu',
    label: { en: 'Encrypted Relay', fr: 'Relais chiffré' },
    tooltip: {
      en: 'Pair a phone and receive OpenFox prompts encrypted end to end',
      fr: 'Appairer un téléphone et recevoir les demandes OpenFox chiffrées de bout en bout',
    },
    onActivate: { kind: 'openPanel', panelId: 'relay-panel' },
  })

  registry.registerUiPanel({
    id: 'relay-panel',
    title: { en: 'Encrypted Relay', fr: 'Relais chiffré' },
    size: 'md',
    kind: 'declarative',
    content: [
      {
        type: 'card',
        title: { en: 'Connection Status', fr: 'État de la connexion' },
        children: [
          {
            type: 'keyValue',
            items: [
              { key: { en: 'State', fr: 'État' }, value: '{{stateText}}' },
              { key: { en: 'PWA / relay URL', fr: 'URL PWA / relais' }, value: '{{relayText}}' },
              { key: { en: 'Installation ID', fr: 'Identifiant d’installation' }, value: '{{installIdText}}' },
              { key: { en: 'Pairing code', fr: 'Code d’appairage' }, value: '{{pairCodeText}}' },
              { key: { en: 'Pairing link', fr: 'Lien d’appairage' }, value: '{{pairUrlText}}' },
            ],
          },
        ],
      },
      {
        type: 'details',
        title: { en: 'Pairing a phone', fr: 'Appairer un téléphone' },
        defaultOpen: true,
        className: 'mt-3',
        children: [
          {
            type: 'callout',
            tone: 'info',
            text: {
              en: '1. Enable the bridge.\n2. Click "New pairing code" — valid 5 minutes, single use.\n3. Open the pairing link on your phone.\n4. On the phone, tap "Enable notifications".',
              fr: '1. Activez le pont.\n2. Cliquez sur « Nouveau code d’appairage » — valable 5 minutes, à usage unique.\n3. Ouvrez le lien d’appairage sur votre téléphone.\n4. Sur le téléphone, appuyez sur « Activer les notifications ».',
            },
          },
        ],
      },
      {
        type: 'stack',
        direction: 'row',
        gap: 'sm',
        align: 'center',
        justify: 'between',
        className: 'mt-4',
        children: [
          {
            type: 'button',
            label: { en: 'New pairing code', fr: 'Nouveau code d’appairage' },
            variant: 'primary',
            onActivate: { kind: 'rpc', method: 'relay.newPairCode' },
          },
          {
            type: 'button',
            label: { en: 'Send test', fr: 'Tester l’envoi' },
            variant: 'default',
            onActivate: { kind: 'rpc', method: 'relay.test' },
          },
          {
            type: 'button',
            label: { en: 'Settings', fr: 'Paramètres' },
            variant: 'ghost',
            onActivate: { kind: 'openSettings', tab: 'plugins' },
          },
        ],
      },
    ],
  })

  registry.registerRpc('relay.checkStatus', async () => bridge.checkStatus())
  registry.registerRpc('relay.status', async () => bridge.getStatus())
  registry.registerRpc('relay.pairCodeStatus', async () => bridge.pairCodeStatus())
  registry.registerRpc('relay.newPairCode', async () => {
    const result = await bridge.newPairCode()
    context.notify(
      result.ok
        ? {
            title: { en: 'Pairing code generated', fr: 'Code d’appairage généré' },
            body: {
              en: `Code ${result.code} — valid for 5 minutes, single use.`,
              fr: `Code ${result.code} — valable 5 minutes, à usage unique.`,
            },
            level: 'success',
          }
        : {
            title: { en: 'Pairing failed', fr: 'Échec de l’appairage' },
            body: { en: result.error ?? 'Unknown error', fr: result.error ?? 'Erreur inconnue' },
            level: 'error',
          },
    )
    bridge.publishStatus()
    return result
  })
  registry.registerRpc('relay.test', async () => {
    const result = await bridge.sendTest()
    context.notify(
      result.ok
        ? {
            title: { en: 'Encrypted test sent', fr: 'Message test chiffré envoyé' },
            body: {
              en: 'Open the paired phone to verify it decrypts.',
              fr: 'Ouvrez le téléphone appairé pour vérifier qu’il se déchiffre.',
            },
            level: 'success',
          }
        : {
            title: { en: 'Encrypted test failed', fr: 'Échec du test chiffré' },
            body: { en: result.error ?? 'Unknown error', fr: result.error ?? 'Erreur inconnue' },
            level: 'error',
          },
    )
    return result
  })

  bridge.start()
}

export function deactivate(): void {
  activeBridge?.stop()
  activeBridge = null
}
