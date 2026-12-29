export interface LocalizedString {
  en: string
  fr: string
}

export type PluginSettingValue = string | number | boolean

export type PluginHookEvent =
  | 'session.created'
  | 'user.question'
  | 'user.question.resolved'
  | 'user.confirmation'
  | 'user.confirmation.resolved'
  | 'workflow.execution.changed'
  | 'message.created'

export interface PluginHookPayload {
  event: PluginHookEvent
  sessionId: string
  projectId?: string
  timestamp: string
  data: Record<string, unknown>
}

export type PluginHookHandler = (payload: PluginHookPayload) => void | Promise<void>

export interface PluginSessionSummary {
  sessionId: string
  title: string
  workdir: string
  projectId?: string
  projectName?: string
}

export interface PluginInteractions {
  answerQuestion(callId: string, answer: string, skip?: boolean): boolean
  confirmPath(callId: string, approved: boolean, alwaysAllow?: boolean): boolean
  resumeWorkflow(sessionId: string, choiceId: string): boolean
  getSessionSummary(sessionId: string): PluginSessionSummary | null
}

export interface PluginContext {
  readonly id: string
  readonly version: string
  readonly logger: {
    debug(message: string, context?: Record<string, unknown>): void
    info(message: string, context?: Record<string, unknown>): void
    warn(message: string, context?: Record<string, unknown>): void
    error(message: string, context?: Record<string, unknown>): void
  }
  readonly storage: {
    get(key: string): PluginSettingValue | undefined
    set(key: string, value: PluginSettingValue): void
  }
  readonly interactions?: PluginInteractions
  settings(scope?: 'global' | 'project', projectId?: string): Record<string, PluginSettingValue>
  notify(request: {
    title: LocalizedString
    body?: LocalizedString
    level?: 'info' | 'success' | 'warning' | 'error'
  }): void
  publish(panelId: string | undefined, key: string, value: unknown): void
}

export interface PluginSettingsOption {
  value: string
  label: LocalizedString
  hint?: LocalizedString
}

export interface PluginSettingsField {
  key: string
  type: 'text' | 'password' | 'number' | 'boolean' | 'select' | 'textarea' | 'path' | 'button' | 'status' | 'info'
  label: LocalizedString
  buttonLabel?: LocalizedString
  buttonVariant?: 'default' | 'primary' | 'secondary' | 'danger' | 'ghost'
  rpcMethod?: string
  description?: LocalizedString
  hint?: LocalizedString
  default?: PluginSettingValue
  options?: PluginSettingsOption[]
  secret?: boolean
  placeholder?: string
  width?: 'full' | 'half'
  readOnly?: boolean
  linkButton?: { label: LocalizedString; href?: string }
}

export interface PluginSettingsSchema {
  fields: PluginSettingsField[]
}

export interface PluginUiAction {
  id: string
  slot: string
  label: LocalizedString
  icon?: string
  variant?: 'default' | 'primary' | 'danger' | 'ghost'
  tooltip?: LocalizedString
  onActivate:
    | { kind: 'rpc'; method: string; params?: Record<string, unknown> }
    | { kind: 'openPanel'; panelId: string }
    | { kind: 'openUrl'; url: string }
    | { kind: 'openSettings'; tab?: string }
}

export interface DeclarativeNode {
  type: string
  [key: string]: unknown
}

export interface PluginUiPanel {
  id: string
  title: LocalizedString
  size?: 'sm' | 'md' | 'lg' | 'xl'
  kind: 'declarative'
  content: DeclarativeNode[]
}

export type PluginRpcHandler = (
  params: Record<string, unknown>,
  context: { sessionId: string; workdir: string; projectId?: string },
) => unknown | Promise<unknown>

export interface PluginRegistry {
  readonly context: PluginContext
  registerHook(event: PluginHookEvent, handler: PluginHookHandler): void
  registerSettings(schema: PluginSettingsSchema): void
  registerUiAction(action: PluginUiAction): void
  registerUiPanel(panel: PluginUiPanel): void
  registerRpc(method: string, handler: PluginRpcHandler): void
}

export type RelayMode = 'interactions' | 'conversation'

export interface RelaySettings {
  enabled: boolean
  relayUrl: string
  mode: RelayMode
  forwardAiMessages: boolean
  notifyOnQuestions: boolean
  notifyOnConfirmations: boolean
  notifyOnWorkflowWait: boolean
}

/** Identity material persisted in plugin storage (never in settings). */
export interface RelayIdentity {
  installId: string
  token: string
  publicKey: string
  privateKey: string
  registeredUrl: string
}

export interface PairCode {
  code: string
  expiresAt: number
}
