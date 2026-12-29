import type { PluginSettingValue, PluginSettingsSchema, RelayMode, RelaySettings } from './types.js'

export const SETTINGS_SCHEMA: PluginSettingsSchema = {
  fields: [
    {
      key: 'setupGuide',
      type: 'info',
      label: { en: 'How it works', fr: 'Comment ça marche' },
      description: {
        en: [
          '1. Deploy the relay server (openfox-plugins/openfox-relay → npm run relay) behind an HTTPS reverse proxy, so both your phone and this machine can reach it. The phone app needs WebCrypto, which browsers only expose over HTTPS (or localhost).',
          '2. Paste the HTTPS URL below and click Save. The plugin generates an installation id, a plugin token and an X25519 key pair; the private key never leaves this machine.',
          '3. In the Encrypted Relay panel, click "New pairing code" and open the pairing link on your phone (or enter the installation id + 8-character code). The phone creates its own key pair and keeps the private key in its localStorage.',
          '4. Send a test message from the panel and verify it decrypts on the phone.',
        ].join('\n'),
        fr: [
          '1. Déployez le serveur relais (openfox-plugins/openfox-relay → npm run relay) derrière un reverse proxy HTTPS, pour que votre téléphone et cette machine puissent l’atteindre. L’app téléphone a besoin de WebCrypto, que les navigateurs n’exposent qu’en HTTPS (ou sur localhost).',
          '2. Collez l’URL HTTPS ci-dessous puis cliquez sur Enregistrer. Le plugin génère un identifiant d’installation, un jeton de plugin et une paire de clés X25519 ; la clé privée ne quitte jamais cette machine.',
          '3. Dans le panneau Encrypted Relay, cliquez sur « Nouveau code d’appairage » puis ouvrez le lien d’appairage sur votre téléphone (ou saisissez l’identifiant d’installation + le code à 8 caractères). Le téléphone crée sa propre paire de clés et garde la clé privée dans son localStorage.',
          '4. Envoyez un message test depuis le panneau et vérifiez qu’il se déchiffre sur le téléphone.',
        ].join('\n'),
      },
    },
    {
      key: 'enabled',
      type: 'boolean',
      label: { en: 'Enable Encrypted Relay', fr: 'Activer le relais chiffré' },
      description: {
        en: 'Forward OpenFox interactions (and optionally full conversations) to the encrypted relay',
        fr: 'Transférer les interactions OpenFox (et éventuellement les conversations complètes) vers le relais chiffré',
      },
      default: false,
    },
    {
      key: 'relayUrl',
      type: 'text',
      label: { en: 'Relay URL', fr: 'URL du relais' },
      description: {
        en: 'Base URL of the self-hosted relay, e.g. https://relay.example.com — must be HTTPS for the phone app to decrypt',
        fr: 'URL de base du relais auto-hébergé, ex. https://relais.example.com — doit être en HTTPS pour que l’app téléphone puisse déchiffrer',
      },
      placeholder: 'https://relay.example.com',
    },
    {
      key: 'mode',
      type: 'select',
      label: { en: 'Forwarding mode', fr: 'Mode de transfert' },
      description: {
        en: 'Interactions only (default) forwards questions, security confirmations and workflow user steps. Full conversation also forwards every assistant text message.',
        fr: 'Interactions seulement (défaut) transfère les questions, confirmations de sécurité et étapes utilisateur de workflow. Conversation complète transfère aussi chaque message texte de l’assistant.',
      },
      options: [
        {
          value: 'interactions',
          label: { en: 'Interactions only (default)', fr: 'Interactions seulement (défaut)' },
        },
        {
          value: 'conversation',
          label: { en: 'Full conversation', fr: 'Conversation complète' },
        },
      ],
      default: 'interactions',
    },
    {
      key: 'forwardAiMessages',
      type: 'boolean',
      label: { en: 'Forward AI text messages (full mode)', fr: 'Envoyer les messages texte de l’IA (mode complet)' },
      description: {
        en: 'Only used in Full conversation mode: sends every assistant message (excluding tool calls, sub-agents and system-generated text).',
        fr: 'Utilisé uniquement en mode Conversation complète : envoie chaque message de l’assistant (hors appels d’outils, sous-agents et textes système).',
      },
      default: true,
      width: 'half',
    },
    {
      key: 'notifyOnQuestions',
      type: 'boolean',
      label: { en: 'Forward AI & script questions', fr: 'Transférer les questions IA et scripts' },
      default: true,
      width: 'half',
    },
    {
      key: 'notifyOnConfirmations',
      type: 'boolean',
      label: { en: 'Forward security confirmations', fr: 'Transférer les confirmations de sécurité' },
      default: true,
      width: 'half',
    },
    {
      key: 'notifyOnWorkflowWait',
      type: 'boolean',
      label: { en: 'Forward workflow user steps', fr: 'Transférer les étapes utilisateur de workflow' },
      default: true,
      width: 'half',
    },
    {
      key: 'pairingCode',
      type: 'status',
      label: { en: 'Installation id & pairing code', fr: 'Identifiant d’installation et code d’appairage' },
      description: {
        en: 'Enter the installation id and this code on the phone. Codes expire after 5 minutes and work once.',
        fr: 'Saisissez l’identifiant d’installation et ce code sur le téléphone. Les codes expirent après 5 minutes et ne servent qu’une fois.',
      },
      rpcMethod: 'relay.pairCodeStatus',
    },
    {
      key: 'connectionStatus',
      type: 'status',
      label: { en: 'Relay status', fr: 'Statut du relais' },
      rpcMethod: 'relay.checkStatus',
    },
    {
      key: 'newPairCode',
      type: 'button',
      label: { en: 'Phone pairing', fr: 'Appairage du téléphone' },
      buttonLabel: { en: 'New pairing code', fr: 'Nouveau code d’appairage' },
      buttonVariant: 'default',
      rpcMethod: 'relay.newPairCode',
    },
    {
      key: 'testRelay',
      type: 'button',
      label: { en: 'Test encrypted push', fr: 'Tester l’envoi chiffré' },
      buttonLabel: { en: 'Send a test message', fr: 'Envoyer un message test' },
      buttonVariant: 'primary',
      rpcMethod: 'relay.test',
    },
  ],
}

export function parseSettings(raw: Record<string, PluginSettingValue | undefined>): RelaySettings {
  const mode: RelayMode = raw['mode'] === 'conversation' ? 'conversation' : 'interactions'
  return {
    enabled: raw['enabled'] === true,
    relayUrl: typeof raw['relayUrl'] === 'string' ? raw['relayUrl'].trim().replace(/\/+$/, '') : '',
    mode,
    forwardAiMessages: raw['forwardAiMessages'] !== false,
    notifyOnQuestions: raw['notifyOnQuestions'] !== false,
    notifyOnConfirmations: raw['notifyOnConfirmations'] !== false,
    notifyOnWorkflowWait: raw['notifyOnWorkflowWait'] !== false,
  }
}
