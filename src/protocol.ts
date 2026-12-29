export type OutboundPayload =
  | {
      kind: 'question'
      sessionId: string
      sessionTitle?: string
      projectName?: string
      ref: string
      callId: string
      question: string
      qtype: 'text' | 'confirm' | 'choice'
      options: Array<{ value: string; label: string; description?: string }>
      source: string
    }
  | {
      kind: 'confirmation'
      sessionId: string
      sessionTitle?: string
      projectName?: string
      ref: string
      callId: string
      tool: string
      reason: string
      paths: string[]
    }
  | {
      kind: 'workflow'
      sessionId: string
      sessionTitle?: string
      projectName?: string
      ref: string
      workflowName: string
      stepName: string
      choices: Array<{ id: string; label: string; nextStepName?: string }>
    }
  | {
      kind: 'chat'
      sessionId: string
      sessionTitle?: string
      projectName?: string
      text: string
      chunk: number
      chunks: number
    }
  | {
      kind: 'session'
      sessionId: string
      sessionTitle?: string
      projectName?: string
    }
  | { kind: 'resolved'; ref: string; status: string; sessionId?: string }

export type InboundPayload =
  | { kind: 'answer'; id: string; callId: string; answer: string; skip: boolean }
  | { kind: 'confirm'; id: string; callId: string; approved: boolean; alwaysAllow: boolean }
  | { kind: 'workflow'; id: string; sessionId: string; choiceId: string }

/** The three fields of an encrypted payload (all base64url). */
export interface Ciphertext {
  epk: string
  iv: string
  ct: string
}

/** One queued item in either relay box: opaque ciphertext + non-secret metadata. */
export interface RelayEnvelope extends Ciphertext {
  id: string
  kind: string
  createdAt: number
}

export interface RelayState {
  installId: string
  paired: boolean
  devicePublicKey: string | null
  pluginPublicKey: string
  pendingOutbox: number
  pendingInbox: number
  lastDeviceSeenAt: number | null
}

export interface PairResponse {
  installId: string
  deviceToken: string
  pluginPublicKey: string
}

export const CONFIRMATION_REASON_LABELS: Record<string, string> = {
  outside_workdir: 'Accès en dehors du répertoire de travail',
  sensitive_file: 'Accès à un fichier sensible',
  both: 'Fichier sensible en dehors du répertoire de travail',
  dangerous_command: 'Commande potentiellement dangereuse',
  git_no_verify: 'Commande git avec --no-verify',
}
