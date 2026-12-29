import type { PluginSettingValue, PluginSettingsSchema, RelayMode, RelaySettings } from './types.js'

export const DEFAULT_RELAY_URL = 'https://openfox.jamestech.fr'

export const SETTINGS_SCHEMA: PluginSettingsSchema = {
  fields: [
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
        en: 'HTTPS URL of the relay server (the phone opens this same URL).',
        fr: 'URL HTTPS du serveur relais (le téléphone ouvre cette même URL).',
      },
      placeholder: DEFAULT_RELAY_URL,
      default: DEFAULT_RELAY_URL,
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
  const configuredUrl = typeof raw['relayUrl'] === 'string' ? raw['relayUrl'].trim() : ''
  return {
    enabled: raw['enabled'] === true,
    relayUrl: (configuredUrl || DEFAULT_RELAY_URL).replace(/\/+$/, ''),
    mode,
    forwardAiMessages: raw['forwardAiMessages'] !== false,
    notifyOnQuestions: raw['notifyOnQuestions'] !== false,
    notifyOnConfirmations: raw['notifyOnConfirmations'] !== false,
    notifyOnWorkflowWait: raw['notifyOnWorkflowWait'] !== false,
  }
}
