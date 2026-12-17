// Shared types for the flow plugin.
//
// The plugin runs inside the OpenCode server. The published `@opencode-ai/plugin`
// package lags behind the runtime that ships with the binary, so the context is
// typed structurally instead of imported. Only documented V2 APIs are used.

export type Ctx = any

export type FlowSpec = {
  title: string
  goal: string
  acceptanceCriteria: string[]
  constraints?: string[]
  outOfScope?: string[]
  testCommand?: string
  notes?: string
}

export type CheckConfig = {
  name: string
  command: string
  /** "error" blocks the flow, "warn" is only reported. */
  severity?: "error" | "warn"
  timeoutMs?: number
}

export type FlowConfig = {
  test: { command?: string; timeoutMs: number; env: Record<string, string> }
  checks: CheckConfig[]
  limits: { maxFixRounds: number; maxReviewRounds: number; stepTimeoutMs: number }
  worktree: { branchPrefix: string; directory?: string }
  merge: {
    enabled: boolean
    target: string
    cleanupWorktree: boolean
    deleteBranch: boolean
  }
  models: { implementer?: string; reviewer?: string }
  sessions: { archiveOnFinish: boolean }
  progressUpdates: "milestones" | "off"
}

export type FlowState =
  | "created"
  | "implementing"
  | "testing"
  | "checking"
  | "reviewing"
  | "merging"
  | "done"
  | "escalated"
  | "cancelled"

export type FlowRecord = {
  id: string
  slug: string
  state: FlowState
  spec: FlowSpec
  orchestratorSessionID: string
  projectID: string
  projectDir: string
  worktreeDir?: string
  branch?: string
  baseBranch?: string
  baseSha?: string
  implementerSessionID?: string
  reviewerSessionID?: string
  /** The model the worker sessions inherit from the orchestrator session. */
  model?: { providerID: string; id: string; variant?: string }
  fixRounds: number
  reviewRounds: number
  testCommand?: string
  history: { at: number; state: FlowState; note: string }[]
  createdAt: number
  updatedAt: number
  result?: string
  error?: string
}

export type CommandResult = {
  ok: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
}

export type CheckOutcome = {
  name: string
  command: string
  ok: boolean
  severity: "error" | "warn"
  output: string
}
