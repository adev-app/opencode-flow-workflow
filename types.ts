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
  /** The limits of this task. They win over the limits of the configuration. */
  limits?: Partial<FlowLimits>
}

export type CheckConfig = {
  name: string
  command: string
  /** "error" blocks the flow, "warn" is only reported. */
  severity?: "error" | "warn"
  timeoutMs?: number
}

/**
 * One named test command of a project.
 *
 * The categories are the tests of the project: `unit`, `e2e`, `integration`
 * and `system`. Every one of them runs, and every one of them blocks.
 */
export type TestCommand = {
  /** The name of the category, for example `unit`. */
  name: string
  /** The command that runs the category. */
  command: string
}

/** The result of one category of the tests of a project. */
export type TestOutcome = {
  /** The name of the category. */
  name: string
  /** The command that ran the category. */
  command: string
  ok: boolean
  /** The output of the command. */
  output: string
}

/**
 * The tests of a project.
 *
 * The categories win over the whole test command. A project with only a
 * `test.command` keeps working: it runs as the category `unit`.
 */
export type TestConfig = {
  /** The whole test command of the project. */
  command?: string
  /** The categories of the tests. Every one of them runs and blocks. */
  categories?: TestCommand[]
  timeoutMs: number
  env: Record<string, string>
}

/**
 * The settings of the machine: the domain, the DNS server, the folder of the
 * projects and the ports of the proxy. They live in the configuration of the
 * machine, never in the repository.
 */
export type SetupConfig = {
  /** The local domain of the machine, for example `local.test`. */
  domain?: string
  /** The domain of the development previews. It is `dev.<domain>` by default. */
  devDomain?: string
  /** The IP of the local DNS server that resolves the domain. */
  dnsIp?: string
  /** The folder that holds the projects of the machine. */
  projectsRoot?: string
  /** The port of the HTTPS proxy. */
  httpsPort?: number
  /** The port of the HTTP proxy. */
  httpPort?: number
  /** The port the proxy takes when the privileged HTTPS port cannot be bound. */
  fallbackHttpsPort?: number
  /** The port the proxy takes when the privileged HTTP port cannot be bound. */
  fallbackHttpPort?: number
  /** The password of the proxy. Without it the proxy is open. */
  proxyPassword?: string
  /** The host of the web UI of OpenCode. It is `opencode.<domain>` by default. */
  webUiHost?: string
  /** The user name that the proxy asks for on the host of the web UI. */
  webUiUser?: string
  /** The password that the proxy asks for on the host of the web UI. */
  webUiPassword?: string
  /** The address of the web server of the machine. */
  webUiAddress?: string
  /** The port of the web server of the machine. */
  webUiPort?: number
  /** The Docker network of the previews. */
  dockerNetwork?: string
  /** The account of GitHub that the token of the machine belongs to. */
  githubAccount?: string
  /** The organization of GitHub that the token of the machine belongs to. */
  githubOrganization?: string
  /**
   * The categories of the tests that every project of the machine has.
   *
   * They are a rule of the machine and not a wish of a project: the plugin
   * appends the criterion of the categories to the spec of a task when the
   * machine requires at least one category. An empty list switches the rule
   * of the categories off.
   */
  requiredTestCategories?: string[]
}

export type FlowLimits = {
  maxFixRounds: number
  maxReviewRounds: number
  stepTimeoutMs: number
}

/**
 * The settings of the preview runtime of a project.
 *
 * They override what the plugin detects in the project, so that a project
 * with an unusual build says how it is built instead of being guessed.
 */
export type PreviewConfig = {
  /** The stack of the project: `next`, `vite`, `nuxt`, `astro`, `static` or `node`. */
  stack?: string
  /** The command that builds the project inside the container. */
  buildCommand?: string
  /** The command that starts the server inside the container. */
  startCommand?: string
  /** The port the server of the container listens on. */
  port?: number
  /** The path that has to answer before the preview is registered. */
  readyPath?: string
  /** The milliseconds the preview may take to become ready. */
  timeoutMs?: number
  /**
   * The variables of the preview. They reach the container of the preview.
   *
   * A value is a literal of the configuration of the project, or the name of
   * a variable of the environment of the machine in the form `${NAME}`. The
   * values of the machine are secrets: they never enter a report, a log or a
   * prompt.
   */
  env?: Record<string, string>
}

/**
 * Where the value of a variable of the preview comes from.
 *
 * `project` is a literal of the configuration of the project, `machine` is a
 * variable of the environment of the machine.
 */
export type PreviewEnvSource = "project" | "machine"

/** One variable of the preview, without its value. */
export type PreviewEnvVar = {
  /** The name of the variable. */
  name: string
  /** Where the value of the variable comes from. */
  source: PreviewEnvSource
}

export type FlowConfig = {
  test: TestConfig
  checks: CheckConfig[]
  limits: FlowLimits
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
  /** The settings of the preview runtime of the project. */
  preview: PreviewConfig
  /** The settings of the machine. They come from the configuration of the machine. */
  setup: SetupConfig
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
  /** The categories of the tests of the project. */
  testCategories?: TestCommand[]
  /** The categories of the tests that the machine requires. */
  requiredTestCategories?: string[]
  /** The URL of the development preview of the worktree, when it is there. */
  previewUrl?: string
  /** The URL of the production preview of the project, when it is there. */
  productionUrl?: string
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

/** The kind of a preview: the production build or the development server. */
export type RouteKind = "production" | "development"

/**
 * The preview of a project, as the workers see it.
 *
 * The URL is the one the proxy of the machine serves, and the host is the
 * name a test uses when it builds a URL of its own.
 */
export type PreviewInfo = {
  /** The URL of the preview. */
  url: string
  /** The hostname of the preview. */
  host: string
  /** The variables of the preview, without their values. */
  env?: PreviewEnvVar[]
}

/** One preview server of one project, reachable under its own hostname. */
export type PreviewRoute = {
  project: string
  kind: RouteKind
  /** The port of the preview server on the machine. */
  port: number
  updatedAt: number
}

export type RouteRegistry = {
  routes: PreviewRoute[]
}

/** One thing the setup of the machine did, did not do, or could not do. */
export type SetupOutcome = {
  action: string
  ok: boolean
  detail: string
}

export type SetupReport = {
  done: SetupOutcome[]
  skipped: SetupOutcome[]
  failed: SetupOutcome[]
  /** What the human should look at, without making the setup a failure. */
  warnings: SetupOutcome[]
  questions: SetupQuestion[]
  setup: SetupConfig
}

/** A setting of the machine that is still missing, with the question to ask. */
export type SetupQuestion = {
  key: keyof SetupConfig
  question: string
  example: string
  required: boolean
  /** Why the answer was not accepted, when it was not accepted. */
  reason?: string
}

export type ProxyStatus = {
  running: boolean
  httpPort?: number
  httpsPort?: number
  /** True when the proxy had to take a fallback port. */
  fallback: boolean
  errors: string[]
  notes: string[]
  /** The process that holds the ports of the proxy. */
  pid?: number
}
