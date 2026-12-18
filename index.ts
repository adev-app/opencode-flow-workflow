import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { FLOW_STATE_DIR, loadConfig, loadMachineConfig, parseModelRef, requiredCategoriesOfAnswer, slugify } from "./config.ts"
import { runFlow } from "./flow.ts"
import {
  cloneRepository,
  createProject,
  createRepository,
  ghHostsPath,
  githubStatus,
  isLinkedWorktree,
  isRepositoryName,
  parseRepository,
  pushBranch,
  readGithubToken,
  syncProject,
  type SyncReport,
} from "./github.ts"
import { closeMachineProxy, ensureMachineProxy, machineProxyStatus, type MachineProxy } from "./proxy.ts"
import { missingCategories } from "./policy.ts"
import {
  FLOW_CONFIG_PATH,
  PREVIEW_SKILL_PATH,
  formatPrepareReport,
  planProject,
  writePreparePlan,
} from "./prepare.ts"
import { sweepPreviews } from "./preview.ts"
import { findRoute, hostForRoute, loadRoutes, removeRoute, routesPath, saveRoutes, upsertRoute } from "./routes.ts"
import { hasFlowConfig, scaffoldProject } from "./scaffold.ts"
import {
  devDomainOf,
  formatSetupReport,
  missingSetupQuestions,
  runMachineSetup,
  type SetupAnswers,
} from "./setup.ts"
import type { Ctx, FlowLimits, FlowRecord, FlowSpec, PreviewRoute, ProxyStatus, RouteKind } from "./types.ts"
import { WEB_UI_KEYS, webUiRouteOf } from "./webui.ts"

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

const flows = new Map<string, FlowRecord>()

/**
 * The sessions that were synced already.
 *
 * The sync of a session runs once: the work of the human and of the other
 * machines is brought in at the start of the session, and not again. The list
 * never grows without a bound: the server lives longer than a session.
 */
const syncedSessions = new Set<string>()

/** The number of the sessions that the plugin remembers. */
const MAX_SYNCED_SESSIONS = 500

/** Remember that a session was synced, and forget the oldest one. */
function markSynced(sessionID: string): void {
  syncedSessions.add(sessionID)
  while (syncedSessions.size > MAX_SYNCED_SESSIONS) {
    const oldest = syncedSessions.values().next().value
    if (oldest === undefined) break
    syncedSessions.delete(oldest)
  }
}

function newFlowID(): string {
  const stamp = Date.now().toString(36)
  const salt = Math.random().toString(36).slice(2, 7)
  return `f${stamp}${salt}`
}

/** The values of a tool input, as an object. */
function inputRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return {}
  return input as Record<string, unknown>
}

function specFromInput(input: any): FlowSpec {
  const asArray = (value: any): string[] | undefined => {
    if (Array.isArray(value)) return value.map((item) => String(item)).filter((item) => item.trim().length > 0)
    if (typeof value === "string" && value.trim()) return [value.trim()]
    return undefined
  }
  const limits = inputRecord(input?.limits)
  const number = (value: unknown): number | undefined => {
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value)
    return undefined
  }
  const parsedLimits: Partial<FlowLimits> = {}
  const maxFixRounds = number(limits.maxFixRounds)
  const maxReviewRounds = number(limits.maxReviewRounds)
  const stepTimeoutMs = number(limits.stepTimeoutMs)
  if (maxFixRounds !== undefined) parsedLimits.maxFixRounds = maxFixRounds
  if (maxReviewRounds !== undefined) parsedLimits.maxReviewRounds = maxReviewRounds
  if (stepTimeoutMs !== undefined) parsedLimits.stepTimeoutMs = stepTimeoutMs
  return {
    title: String(input?.title ?? "Task").trim() || "Task",
    goal: String(input?.goal ?? "").trim(),
    acceptanceCriteria: asArray(input?.acceptanceCriteria) ?? [],
    constraints: asArray(input?.constraints),
    outOfScope: asArray(input?.outOfScope),
    testCommand: input?.testCommand ? String(input.testCommand).trim() : undefined,
    notes: input?.notes ? String(input.notes).trim() : undefined,
    ...(Object.keys(parsedLimits).length > 0 ? { limits: parsedLimits } : {}),
  }
}

function flowStatusText(flow: FlowRecord): string {
  const lines = [
    `Flow: ${flow.id}`,
    `Task: ${flow.spec.title}`,
    `State: ${flow.state}`,
    `Fix rounds: ${flow.fixRounds}`,
    `Review rounds: ${flow.reviewRounds}`,
  ]
  if (flow.worktreeDir) lines.push(`Worktree: ${flow.worktreeDir}`)
  if (flow.branch) lines.push(`Branch: ${flow.branch}`)
  if (flow.testCommand) lines.push(`Test command: ${flow.testCommand}`)
  if (flow.testCategories && flow.testCategories.length > 0) {
    lines.push(`Test categories: ${flow.testCategories.map((category) => category.name).join(", ")}`)
  }
  if (flow.requiredTestCategories && flow.requiredTestCategories.length > 0) {
    lines.push(`Required test categories: ${flow.requiredTestCategories.join(", ")}`)
    const missing = missingCategories(flow.requiredTestCategories, flow.testCategories ?? [])
    if (missing.length > 0) lines.push(`Missing test categories: ${missing.join(", ")}`)
  }
  if (flow.previewUrl) lines.push(`Development preview: ${flow.previewUrl}`)
  if (flow.productionUrl) lines.push(`Production preview: ${flow.productionUrl}`)
  if (flow.error) lines.push(`Last error: ${flow.error}`)
  if (flow.history.length > 0) {
    lines.push("History:")
    for (const entry of flow.history.slice(-8)) {
      lines.push(`  ${new Date(entry.at).toISOString()} ${entry.state} — ${entry.note}`)
    }
  }
  return lines.join("\n")
}

/**
 * The message that names the settings of the machine that are missing and
 * the command that fills them in.
 */
function setupGateMessage(): string | undefined {
  const setup = loadMachineConfig().setup
  const missing = missingSetupQuestions(setup)
  if (missing.length === 0) return undefined
  const lines = [
    "The machine of this project is not set up yet. These settings are missing:",
    ...missing.map((question) => `  - ${question.question} (for example ${question.example})`),
    "",
    `Set the machine up with: bash ${join(PLUGIN_DIR, "install.sh")} --wizard`,
    "The wizard asks for the answers, writes them into the configuration of the machine",
    "and creates the certificate of the machine.",
  ]
  return lines.join("\n")
}

/** The questions of the setup, with the answers that are already there. */
function setupQuestionsText(): string {
  const setup = loadMachineConfig().setup
  const missing = missingSetupQuestions(setup)
  const lines = [
    "The setup of the machine is not complete. Answer these questions and call flow_setup with the answers:",
  ]
  missing.forEach((question, index) => {
    const current = setup[question.key]
    lines.push(
      `${index + 1}. ${question.question} (for example ${question.example}${current ? `, now ${current}` : ""})`,
    )
  })
  return lines.join("\n")
}

/** The answers of the setup, from the input of the tool. */
function setupAnswersFromInput(values: Record<string, unknown>): SetupAnswers {
  const answers: SetupAnswers = {}
  const text = (key: string): string | undefined => {
    const value = values[key]
    if (value === undefined || value === null) return undefined
    if (typeof value === "string") return value
    if (typeof value === "number") return String(value)
    return undefined
  }
  const domain = text("domain")
  if (domain !== undefined) answers.domain = domain
  const dnsIp = text("dnsIp")
  if (dnsIp !== undefined) answers.dnsIp = dnsIp
  const projectsRoot = text("projectsRoot")
  if (projectsRoot !== undefined) answers.projectsRoot = projectsRoot
  const httpsPort = text("httpsPort")
  if (httpsPort !== undefined) answers.httpsPort = Number(httpsPort)
  const httpPort = text("httpPort")
  if (httpPort !== undefined) answers.httpPort = Number(httpPort)
  const proxyPassword = text("proxyPassword")
  if (proxyPassword !== undefined) answers.proxyPassword = proxyPassword
  const webUiHost = text("webUiHost")
  if (webUiHost !== undefined) answers.webUiHost = webUiHost
  const webUiUser = text("webUiUser")
  if (webUiUser !== undefined) answers.webUiUser = webUiUser
  const webUiPassword = text("webUiPassword")
  if (webUiPassword !== undefined) answers.webUiPassword = webUiPassword
  const webUiAddress = text("webUiAddress")
  if (webUiAddress !== undefined) answers.webUiAddress = webUiAddress
  const webUiPort = text("webUiPort")
  if (webUiPort !== undefined) answers.webUiPort = Number(webUiPort)
  // The categories of the tests are read with the same rule as the setup of
  // the machine reads them: what the tool accepts, the setup accepts too.
  // A list that is not accepted is left out, so that it never turns the
  // rule of the categories off by accident.
  const categories = values.requiredTestCategories
  if (categories !== undefined && categories !== null) {
    const answer = requiredCategoriesOfAnswer(categories)
    if (answer.ok) answers.requiredTestCategories = answer.value
  }
  return answers
}

/** The routes of the previews, with the URL of every one of them. */
function routesText(routes: PreviewRoute[]): string {
  if (routes.length === 0) {
    return [
      "No preview is registered yet.",
      "Register one with the flow_preview tool: the project, the kind of the preview and the port of the preview server.",
    ].join("\n")
  }
  const setup = loadMachineConfig().setup
  const domain = setup.domain ?? "local.test"
  const devDomain = devDomainOf(domain, setup.devDomain)
  const lines = ["The routes of the previews:"]
  for (const route of routes) {
    const host = hostForRoute(route, domain, devDomain)
    lines.push(
      `  ${host} — ${route.kind}, the preview server listens on port ${route.port} — https://${host}/`,
    )
  }
  return lines.join("\n")
}

/**
 * The state of the proxy that really runs.
 *
 * The ports are the ones the proxy holds, and every problem is named with
 * the reason it happened.
 */
function proxyStatusText(status: ProxyStatus | undefined): string[] {
  if (!status || !status.running) {
    return ["The proxy of the machine is not running."]
  }
  const lines = [
    `The proxy listens on ${status.httpsPort ? `https port ${status.httpsPort}` : "no https port"} and ${status.httpPort ? `http port ${status.httpPort}` : "no http port"}.`,
  ]
  if (status.pid) lines.push(`It runs in the process ${status.pid}.`)
  for (const note of status.notes) lines.push(note)
  for (const error of status.errors) lines.push(`The proxy has a problem: ${error}`)
  return lines
}

/**
 * The branches of the tasks that run right now.
 *
 * The sync never touches them: the work of a task belongs to the task.
 */
function busyBranches(): string[] {
  const branches: string[] = []
  for (const flow of flows.values()) {
    if (!flow.branch) continue
    if (flow.state === "done" || flow.state === "cancelled") continue
    branches.push(flow.branch)
  }
  return branches
}

/**
 * Does a task run in this project?
 *
 * The sync of a session stays away while a task runs: the task holds the
 * checkout, and the two of them never work in the same repository at the
 * same time.
 */
function flowRunsIn(directory: string): boolean {
  for (const flow of flows.values()) {
    if (flow.state === "done" || flow.state === "cancelled") continue
    if (flow.projectDir === directory) return true
  }
  return false
}

/**
 * Bring the commits of the remote into the project of a session.
 *
 * The sync runs once per session, never in a worktree of a task, and it never
 * touches the branch of a running task. A session that fails to sync is not
 * blocked by it.
 *
 * The report comes back to the caller. The hook of the session tells the
 * human about it; the tool of the flow puts it in its own answer.
 */
async function syncSession(
  ctx: Ctx,
  sessionID: string,
  options: { announce?: boolean } = {},
): Promise<SyncReport | undefined> {
  if (!sessionID || syncedSessions.has(sessionID)) return undefined
  markSynced(sessionID)
  try {
    const session = await ctx.session.get({ sessionID })
    const dir = session?.location?.directory ?? ctx.location?.directory
    if (!dir) return undefined
    // The sync never runs in a worktree of a task: the worktree holds the
    // work of the task, and its branch belongs to the task.
    if (await isLinkedWorktree({ dir })) return undefined
    // The sync stays away while a task runs in the project.
    if (flowRunsIn(dir)) return undefined
    const setup = loadMachineConfig().setup
    const token = readGithubToken({
      hostsPath: ghHostsPath(),
      stateDir: FLOW_STATE_DIR,
      ...(setup.githubOrganization ? { organization: setup.githubOrganization } : {}),
      ...(setup.githubAccount ? { account: setup.githubAccount } : {}),
    })
    const report = await syncProject({
      dir,
      stateDir: FLOW_STATE_DIR,
      ...(token ? { token: token.token } : {}),
      busyBranches: busyBranches(),
    })
    if (report.notice && options.announce) {
      await ctx.session.synthetic({ sessionID, text: `[flow] ${report.detail}` })
    }
    return report
  } catch {
    // A sync that fails never blocks the session of the human.
    return undefined
  }
}

/**
 * The tools of the plugin.
 *
 * They are added to the editor of OpenCode. The function is exported, so
 * that the surface of the tools can be checked without a server.
 */
export function addTools(ctx: Ctx): (editor: any) => void {
  return (editor: any) => {
    editor.add({
      name: "flow_init",
      description:
        "Set a project up for the flow: the configuration .opencode/flow.json, the project conventions, the design gate and the project instructions. It detects the stack and the commands of the project. Existing files are never overwritten. Call it before flow_start in a project that has no .opencode/flow.json yet.",
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          force: {
            type: "boolean",
            description: "Overwrite the files that already exist. Off by default.",
          },
        },
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const gate = setupGateMessage()
        if (gate) return { content: gate }
        const session = await ctx.session.get({ sessionID: context.sessionID })
        const projectDir = session?.location?.directory ?? ctx.location?.directory
        if (!projectDir) return { content: "The project of this session is unknown." }
        const report = scaffoldProject(projectDir, { force: input?.force === true })
        const lines = [`The project ${projectDir} is ready for the flow.`]
        if (report.created.length > 0) lines.push(`Created: ${report.created.join(", ")}`)
        if (report.skipped.length > 0) lines.push(`Kept as they are: ${report.skipped.join(", ")}`)
        for (const note of report.notes) lines.push(`Note: ${note}`)
        lines.push(`Test command: ${report.info.testCommand ?? "not found, the flow will ask"}`)
        lines.push(
          `Test categories: ${report.info.testCategories.map((category) => category.name).join(", ") || "none"}`,
        )
        lines.push(`Checks: ${report.info.checks.map((check) => check.name).join(", ")}`)
        return { content: lines.join("\n") }
      },
    })

    editor.add({
      name: "flow_start",
      description:
        "Start a task through the flow pipeline: it creates a git worktree, runs the implementer, the tests, the project checks and the reviewer, and merges the result when the reviewer approves. The worktree is built in a container and served under the hostname of the project, and the tests of the project run against it. Call it only after the human approved the task spec.",
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short title of the task, used for the branch and the commit message" },
          goal: { type: "string", description: "What must be true when the task is done" },
          acceptanceCriteria: {
            type: "array",
            items: { type: "string" },
            description: "Checkable statements, one per line",
          },
          constraints: { type: "array", items: { type: "string" } },
          outOfScope: { type: "array", items: { type: "string" } },
          testCommand: {
            type: "string",
            description: "Optional. Overrides the test command of the project",
          },
          limits: {
            type: "object",
            description:
              "Optional. The limits of this task. They win over the limits of the configuration and apply to this task only.",
            properties: {
              maxFixRounds: {
                type: "number",
                description: "How often the implementer may fix a failing test or check",
              },
              maxReviewRounds: {
                type: "number",
                description: "How often the reviewer may send the change back",
              },
              stepTimeoutMs: {
                type: "number",
                description: "The milliseconds a step of the pipeline may take",
              },
            },
            additionalProperties: false,
          },
          notes: { type: "string", description: "Optional. Additional context for the implementer" },
        },
        required: ["title", "goal", "acceptanceCriteria"],
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const spec = specFromInput(input)
        if (!spec.goal) return { content: "The task needs a goal." }
        if (spec.acceptanceCriteria.length === 0) {
          return { content: "The task needs at least one acceptance criterion." }
        }

        // The commits of the remote come in at the start of the session, so
        // that the work of the human and of the other machines is local. The
        // sync is done before the flow starts: the task then begins on the
        // branch that the remote has.
        const synced = await syncSession(ctx, context.sessionID)

        const gate = setupGateMessage()
        if (gate) return { content: gate }

        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          source: { type: "tool", messageID: context.messageID, id: context.id },
          action: "flow.start",
          resources: [spec.title],
        })

        const session = await ctx.session.get({ sessionID: context.sessionID })
        const projectDir = session?.location?.directory ?? ctx.location?.directory
        const projectID = session?.projectID ?? ctx.location?.project?.id
        if (!projectDir || !projectID) {
          return { content: "The project of this session is unknown, the flow cannot start." }
        }

        // The worker sessions inherit the model of the orchestrator session,
        // so that they can answer even when the server has no default model.
        let model = session?.model ?? undefined
        if (!model) {
          try {
            model = (await ctx.model.default()) ?? undefined
          } catch {}
        }

        const slug = slugify(spec.title)
        // A project without a flow configuration is set up on the fly, so
        // that a task can start in a new project without manual work.
        const scaffolded = hasFlowConfig(projectDir)
          ? undefined
          : scaffoldProject(projectDir)
        const flow: FlowRecord = {
          id: newFlowID(),
          slug,
          state: "created",
          spec,
          orchestratorSessionID: context.sessionID,
          projectID,
          projectDir,
          model,
          fixRounds: 0,
          reviewRounds: 0,
          history: [{ at: Date.now(), state: "created", note: "the flow started" }],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        flows.set(flow.id, flow)

        const config = loadConfig(projectDir)
        await ctx.storage.set(`flow/${flow.id}`, flow as any)

        void runFlow(ctx, flow, config).then(async () => {
          flow.updatedAt = Date.now()
          flow.history.push({ at: Date.now(), state: flow.state, note: flow.result ?? flow.error ?? "done" })
          await ctx.storage.set(`flow/${flow.id}`, flow as any)
        })

        return {
          content: [
            `The flow ${flow.id} started.`,
            `Task: ${spec.title}`,
            scaffolded
              ? `The project had no flow configuration, so it was set up on the fly: ${scaffolded.created.join(", ")}.`
              : "",
            synced ? `The remote of the project: ${synced.detail}` : "",
            `The pipeline now works on it: worktree, implementer, tests, checks, reviewer, merge.`,
            `You get a message when it reaches a milestone, when it needs a decision, and when it is done.`,
          ]
            .filter((line) => line.length > 0)
            .join("\n"),
        }
      },
    })

    editor.add({
      name: "flow_status",
      description: "Show the state of the flows of this project.",
      options: { codemode: false },
      input: { type: "object", properties: { flowID: { type: "string" } }, additionalProperties: false },
      execute: async (input: any) => {
        const known = new Map(flows)
        try {
          const page = await ctx.storage.scan({ prefix: "flow/" })
          for (const entry of page.entries ?? []) {
            const value = entry.value as any
            if (value?.id && !known.has(value.id)) known.set(value.id, value)
          }
        } catch {}
        if (input?.flowID) {
          const flow = known.get(input.flowID)
          if (!flow) return { content: `The flow ${input.flowID} is unknown.` }
          return { content: flowStatusText(flow) }
        }
        if (known.size === 0) return { content: "No flow ran yet." }
        return { content: Array.from(known.values()).map(flowStatusText).join("\n\n") }
      },
    })

    editor.add({
      name: "flow_cancel",
      description: "Cancel a running flow. The worktree and the branch stay, the sessions are stopped.",
      options: { codemode: false },
      input: {
        type: "object",
        properties: { flowID: { type: "string" } },
        required: ["flowID"],
        additionalProperties: false,
      },
      execute: async (input: any) => {
        const flow = flows.get(String(input?.flowID))
        if (!flow) return { content: `The flow ${input?.flowID} is unknown.` }
        flow.state = "cancelled"
        for (const sessionID of [flow.implementerSessionID, flow.reviewerSessionID]) {
          if (!sessionID) continue
          try {
            await ctx.session.interrupt({ sessionID })
          } catch {}
          try {
            await ctx.session.update({ sessionID, archived: true })
          } catch {}
        }
        await ctx.storage.set(`flow/${flow.id}`, flow as any)
        return { content: `The flow ${flow.id} is cancelled.` }
      },
    })

    editor.add({
      name: "flow_setup",
      description:
        "Set the machine up: the local domain, the DNS server, the folder of the projects, the certificate authority of the machine, the trust store of the machine, Docker, the npm dependencies of the plugin, the browsers of the e2e tests and their system libraries. Without answers it asks the questions that are still open, with answers it does the work and reports what it did, what it skipped and what it could not do. A setup that runs twice changes nothing.",
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          domain: {
            type: "string",
            description: "The local domain of the machine, for example local.test",
          },
          dnsIp: {
            type: "string",
            description: "The IP of the local DNS server that resolves the domain",
          },
          projectsRoot: {
            type: "string",
            description: "The folder that holds the projects of the machine, for example /home/you/projects",
          },
          httpsPort: {
            type: "number",
            description: "The port of the HTTPS proxy. 443 by default",
          },
          httpPort: {
            type: "number",
            description: "The port of the HTTP proxy. 80 by default",
          },
          proxyPassword: {
            type: "string",
            description: "The password of the proxy. Without it the proxy is open",
          },
          serveWebUi: {
            type: "boolean",
            description:
              "Serve the web UI of OpenCode under opencode.<domain>. False removes its settings from the configuration of the machine",
          },
          webUiHost: {
            type: "string",
            description: "The host of the web UI of OpenCode, for example opencode.local.test",
          },
          webUiUser: {
            type: "string",
            description: "The user name that the proxy asks for on the host of the web UI",
          },
          webUiPassword: {
            type: "string",
            description: "The password that the proxy asks for on the host of the web UI",
          },
          webUiAddress: {
            type: "string",
            description: "The address of the web server of the machine, 10.10.10.27 by default",
          },
          webUiPort: {
            type: "number",
            description: "The port of the web server of the machine, 9999 by default",
          },
          installTrustStore: {
            type: "boolean",
            description:
              "Put the certificate of the machine into the trust store of the machine. It changes a file of the system",
          },
          installDocker: {
            type: "boolean",
            description: "Install Docker with the official installation of Docker",
          },
          startDocker: {
            type: "boolean",
            description: "Start the daemon of Docker and enable it",
          },
          installPackageDependencies: {
            type: "boolean",
            description:
              "Install the npm dependencies of the installed copy of the plugin, so that it runs its own tests",
          },
          installBrowsers: {
            type: "boolean",
            description:
              "Install the browsers of the e2e tests in the cache of the machine, so that every project finds them",
          },
          installBrowserLibraries: {
            type: "boolean",
            description:
              "Install the system libraries of the browsers with the command of the vendor. It needs the root user",
          },
          requiredTestCategories: {
            type: "array",
            items: { type: "string" },
            description:
              "The categories of the tests that every project of the machine has. unit, e2e, integration and system by default. An empty list switches the rule of the categories off",
          },
        },
        additionalProperties: false,
      },
      execute: async (input: unknown) => {
        const values = inputRecord(input)
        const rawCategories = values.requiredTestCategories
        if (rawCategories !== undefined) {
          // The same rule as the setup of the machine: what the tool
          // accepts, the setup accepts too.
          const answer = requiredCategoriesOfAnswer(rawCategories)
          if (!answer.ok) {
            return { content: answer.reason }
          }
        }
        const answers = setupAnswersFromInput(values)
        const hasAnswers = Object.keys(answers).length > 0
        if (!hasAnswers && missingSetupQuestions(loadMachineConfig().setup).length > 0) {
          return { content: setupQuestionsText() }
        }
        const report = await runMachineSetup(answers, {
          consent: {
            writeConfig: true,
            installTrustStore: values.installTrustStore === true,
            installDocker: values.installDocker === true,
            startDocker: values.startDocker === true,
            installPackageDependencies: values.installPackageDependencies === true,
            installBrowsers: values.installBrowsers === true,
            installBrowserLibraries: values.installBrowserLibraries === true,
          },
          // An answer that is different from the one that is already there is
          // a change the human asked for. A key is never overwritten silently.
          overwrite: Object.keys(answers),
          // The human says that the web UI is not served: its settings go away.
          ...(values.serveWebUi === false ? { remove: [...WEB_UI_KEYS] } : {}),
        })
        const lines = [formatSetupReport(report)]
        const setup = loadMachineConfig().setup
        if (setup.domain) {
          lines.push(
            `The previews of the machine are served under <project>.${setup.domain} and <project>.${devDomainOf(setup.domain, setup.devDomain)}.`,
          )
        }
        // The route of the web UI of OpenCode, with its host and the address
        // and the port of the web server of the machine.
        const webUi = setup.domain ? webUiRouteOf(setup, setup.domain) : undefined
        if (webUi) {
          lines.push(
            `The web UI of OpenCode is served under ${webUi.host}. The web server of the machine listens on ${webUi.address}:${webUi.port}.`,
          )
        }
        // The proxy of the machine starts as soon as the setup is complete.
        // The plugin does not have to be reloaded for it.
        if (missingSetupQuestions(setup).length === 0) {
          const proxy = await ensureMachineProxy()
          // The status of the machine names the proxy that really serves: the
          // instance that just started may be a fallback while the instance
          // that holds the ports of the machine still answers.
          lines.push(...proxyStatusText((await machineProxyStatus()) ?? proxy.status))
          if (proxy.reason) lines.push(`The proxy of the machine did not start: ${proxy.reason}`)
        } else {
          lines.push("The proxy of the machine starts when the setup of the machine is complete.")
        }
        return { content: lines.join("\n") }
      },
    })

    editor.add({
      name: "flow_preview",
      description:
        "The routes of the previews of the machine: show them, register the preview server of a project or remove a route. It reports the URL of every route and the state of the proxy that really runs.",
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "register", "remove"],
            description: "What to do with the routes. Listing them by default",
          },
          project: {
            type: "string",
            description: "The name of the project, for example my-app",
          },
          kind: {
            type: "string",
            enum: ["production", "development"],
            description: "The kind of the preview: the production build or the development server",
          },
          port: {
            type: "number",
            description: "The port of the preview server on the machine",
          },
        },
        additionalProperties: false,
      },
      execute: async (input: unknown) => {
        const values = inputRecord(input)
        const action = typeof values.action === "string" ? values.action : "list"
        const path = routesPath(FLOW_STATE_DIR)
        const registry = loadRoutes(path)

        if (action === "register" || action === "remove") {
          const project = typeof values.project === "string" ? values.project.trim().toLowerCase() : ""
          if (!project) {
            return { content: "The name of the project is needed to register a route." }
          }
          if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(project)) {
            return {
              content:
                "The name of the project may only hold letters, digits and hyphens, and it may not start or end with a hyphen.",
            }
          }
          const kind = values.kind === "development" ? "development" : "production"
          if (action === "remove") {
            if (!findRoute(registry, project, kind as RouteKind)) {
              return { content: `The route ${project} (${kind}) is not registered.` }
            }
            const next = removeRoute(registry, project, kind as RouteKind)
            saveRoutes(path, next)
            return {
              content: `The route ${project} (${kind}) was removed.\n\n${routesText(next.routes)}`,
            }
          }
          const port = typeof values.port === "number" ? values.port : Number(values.port)
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            return { content: "The port of the preview server is needed, for example 3000." }
          }
          const next = upsertRoute(registry, {
            project,
            kind: kind as RouteKind,
            port,
            updatedAt: Date.now(),
          })
          saveRoutes(path, next)
          const setup = loadMachineConfig().setup
          const domain = setup.domain ?? "local.test"
          const host = hostForRoute({ project, kind: kind as RouteKind, port, updatedAt: 0 }, domain, devDomainOf(domain, setup.devDomain))
          return {
            content: `The route ${host} is registered. The preview server of ${project} (${kind}) listens on port ${port}.\n\n${routesText(next.routes)}`,
          }
        }

        const lines = [routesText(registry.routes)]
        lines.push(...proxyStatusText(await machineProxyStatus()))
        return { content: lines.join("\n") }
      },
    })

    editor.add({
      name: "flow_github",
      description:
        "Work with GitHub from the machine: show the state of the token and of the remote, clone a repository into the folder of the projects, create a repository for a new project, push the branch of the project and bring the commits of the remote in. The token of the machine never appears in the output.",
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["status", "clone", "create", "push", "sync"],
            description: "What to do. Showing the state by default",
          },
          repository: {
            type: "string",
            description: "The repository of GitHub, for example owner/name",
          },
          name: {
            type: "string",
            description:
              "The name of the project: the folder of a clone, the repository of a create. A clone is named after the repository",
          },
          description: {
            type: "string",
            description: "The description of the new repository",
          },
          organization: {
            type: "string",
            description: "The organization that owns the new repository",
          },
          public: {
            type: "boolean",
            description: "Make the new repository public. It is private by default",
          },
          branch: {
            type: "string",
            description: "The branch to push. The branch that is checked out by default",
          },
        },
        additionalProperties: false,
      },
      execute: async (input: unknown, context: any) => {
        const values = inputRecord(input)
        const action = typeof values.action === "string" ? values.action : "status"
        const setup = loadMachineConfig().setup
        const stateDir = FLOW_STATE_DIR
        const token = readGithubToken({
          hostsPath: ghHostsPath(),
          stateDir,
          ...(setup.githubOrganization ? { organization: setup.githubOrganization } : {}),
          ...(setup.githubAccount ? { account: setup.githubAccount } : {}),
        })

        if (action === "clone" || action === "create") {
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "flow.github",
            resources: [action],
          })
        }

        const session = await ctx.session.get({ sessionID: context.sessionID })
        const projectDir = session?.location?.directory ?? ctx.location?.directory

        if (action === "status") {
          if (!projectDir) return { content: "The project of this session is unknown." }
          const status = await githubStatus({
            dir: projectDir,
            stateDir,
            hostsPath: ghHostsPath(),
            ...(setup.githubAccount ? { account: setup.githubAccount } : {}),
            ...(setup.githubOrganization ? { organization: setup.githubOrganization } : {}),
          })
          return { content: status.lines.join("\n") }
        }

        if (action === "sync") {
          if (!projectDir) return { content: "The project of this session is unknown." }
          // The sync stays away while a task runs in the project: the task
          // holds the checkout.
          if (flowRunsIn(projectDir)) {
            return { content: "A task runs in this project, so the remote was left alone." }
          }
          const report = await syncProject({
            dir: projectDir,
            stateDir,
            ...(token ? { token: token.token } : {}),
            busyBranches: busyBranches(),
          })
          return { content: report.detail }
        }

        if (action === "push") {
          if (!projectDir) return { content: "The project of this session is unknown." }
          const branch = typeof values.branch === "string" && values.branch.trim() ? values.branch.trim() : undefined
          const report = await pushBranch({
            dir: projectDir,
            stateDir,
            ...(token ? { token: token.token } : {}),
            ...(branch ? { branch } : {}),
          })
          return { content: report.detail }
        }

        if (action === "clone") {
          const repository = typeof values.repository === "string" ? values.repository.trim() : ""
          if (!repository) {
            return {
              content: "The repository of GitHub is needed, for example owner/name.",
            }
          }
          const parsed = parseRepository(repository)
          if (!parsed) {
            return {
              content: `The repository "${repository}" cannot be read. Write it like this: owner/name, for example flow/flow-workflow.`,
            }
          }
          const projectsRoot = setup.projectsRoot
          if (!projectsRoot) {
            return {
              content:
                "The folder of the projects is not set on this machine. Set it up with: bash install.sh --wizard",
            }
          }
          const name =
            typeof values.name === "string" && values.name.trim() ? values.name.trim() : parsed.name
          if (!isRepositoryName(name)) {
            return {
              content:
                "The name of the project may only hold letters, digits, dots, hyphens and underscores.",
            }
          }
          const result = await cloneRepository({
            repository,
            target: join(projectsRoot, name),
            stateDir,
            ...(token ? { token: token.token } : {}),
          })
          return { content: result.lines.join("\n") }
        }

        if (action === "create") {
          const name = typeof values.name === "string" ? values.name.trim() : ""
          if (!isRepositoryName(name)) {
            return {
              content:
                "The name of the repository is needed. It may hold letters, digits, dots, hyphens and underscores.",
            }
          }
          if (!token) {
            return {
              content:
                "There is no GitHub token on the machine, so no repository can be created. The wizard asks for one: bash install.sh --wizard",
            }
          }
          const projectsRoot = setup.projectsRoot
          if (!projectsRoot) {
            return {
              content:
                "The folder of the projects is not set on this machine. Set it up with: bash install.sh --wizard",
            }
          }
          const organization =
            typeof values.organization === "string" && values.organization.trim()
              ? values.organization.trim()
              : setup.githubOrganization
          const created = await createRepository({
            name,
            stateDir,
            token: token.token,
            isPublic: values.public === true,
            ...(typeof values.description === "string" && values.description.trim()
              ? { description: values.description.trim() }
              : {}),
            ...(organization ? { organization } : {}),
          })
          if (!created.ok || !created.repository) {
            return { content: created.detail }
          }
          if (!isRepositoryName(created.repository.name)) {
            return {
              content: `The repository ${created.repository.name} was created on GitHub, but its name cannot be a folder of the projects.`,
            }
          }
          const project = await createProject({
            repository: created.repository,
            target: join(projectsRoot, created.repository.name),
            stateDir,
            token: token.token,
          })
          return { content: [created.detail, ...project.lines].join("\n") }
        }

        return { content: `The action "${action}" is not known.` }
      },
    })
    editor.add({
      name: "flow_prepare",
      description:
        "Bring a project that is not tailored to the plugin to its shape: it reads the project (package manager, scripts, the folders of the tests, the frameworks, the Dockerfile, the compose file) and writes or updates the .opencode/flow.json of the project with the categories of the tests, the checks of the project and the override of the preview. It never overwrites a value that the human has set, it keeps the keys that it does not know, and it reports every change as a difference. Without a confirmation it only reports what it would do.",
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            description: "Write the files. Without it the tool only reports what it would do",
          },
          previewSkill: {
            type: "boolean",
            description:
              "Also write the rules of the preview into .opencode/skills/preview/SKILL.md. It is written by default",
          },
        },
        additionalProperties: false,
      },
      execute: async (input: unknown, context: any) => {
        const values = inputRecord(input)
        const session = await ctx.session.get({ sessionID: context.sessionID })
        const projectDir = session?.location?.directory ?? ctx.location?.directory
        if (!projectDir) return { content: "The project of this session is unknown." }

        const plan = planProject(projectDir)
        if (values.confirm !== true) {
          return {
            content: [
              formatPrepareReport({ ...plan, written: [] }),
              "",
              "Nothing was written. Call the tool again with confirm: true to write these changes.",
            ].join("\n"),
          }
        }

        // The human confirms the changes of the project, and only then they
        // are written.
        try {
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "flow.prepare",
            resources: [FLOW_CONFIG_PATH, PREVIEW_SKILL_PATH],
          })
        } catch {
          return {
            content:
              "The changes of the project were not allowed, so nothing was written. The plan of the migration is the same as before.",
          }
        }

        const written = writePreparePlan(projectDir, plan, {
          previewSkill: values.previewSkill !== false,
        })
        return {
          content: formatPrepareReport({ ...plan, written }),
        }
      },
    })

  }
}

export default {
  id: "flow",
  async setup(ctx: Ctx) {
    await ctx.tool.transform(addTools(ctx))

    // The sync of a session. The first turn of a session looks at the remote
    // of the project, so that the work of the human and of the other
    // machines is local. A runtime that does not know the hook runs the sync
    // with the tools of the plugin.
    let disposeHook: (() => Promise<void>) | undefined
    const hook = (ctx.session as { hook?: unknown } | undefined)?.hook
    if (typeof hook === "function") {
      try {
        const registration = await ctx.session.hook("context", async (event: { sessionID?: string }) => {
          if (!event?.sessionID) return
          await syncSession(ctx, event.sessionID, { announce: true })
        })
        if (registration && typeof registration.dispose === "function") {
          disposeHook = () => registration.dispose()
        }
      } catch {
        // The runtime of the server does not know this hook.
      }
    }

    // The proxy of the previews starts with the plugin, when the machine is
    // set up. It never blocks the start of the server for long, and the
    // cleanup below releases its ports when the plugin is unloaded.
    let proxy: MachineProxy | undefined
    try {
      proxy = await ensureMachineProxy()
      for (const note of proxy.status.notes) console.log(`[flow] ${note}`)
      for (const error of proxy.status.errors) console.log(`[flow] ${error}`)
      if (proxy.reason) console.log(`[flow] The proxy of the machine did not start: ${proxy.reason}`)
    } catch (error) {
      console.log(
        `[flow] The proxy of the machine did not start: ${error instanceof Error ? error.message : String(error)}`,
      )
    }

    // The API of OpenCode calls the cleanup when the plugin is unloaded. It
    // closes the proxy, so that a reload never leaves a second proxy behind,
    // and it gives the hook of the session back.
    return async () => {
      if (disposeHook) {
        try {
          await disposeHook()
        } catch {
          // The hook is already gone.
        }
      }
      await closeMachineProxy(proxy)
      // The sweep of the previews runs when the machine cleans up: a record
      // whose container is gone goes with the image that it names, and the
      // disk of the machine does not keep the image of a preview that died
      // long ago.
      try {
        const sweep = await sweepPreviews()
        for (const record of sweep.removedRecords) {
          console.log(
            `[flow] The record of the preview ${record.project} (${record.kind}) was removed: its container is gone.`,
          )
        }
        for (const image of sweep.removedImages) {
          console.log(`[flow] The image ${image} of a preview that no preview uses was removed.`)
        }
      } catch (error) {
        console.log(
          `[flow] The previews of the machine could not be swept: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  },
}
