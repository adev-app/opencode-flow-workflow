import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { FLOW_STATE_DIR, loadConfig, loadMachineConfig, parseModelRef, slugify } from "./config.ts"
import { runFlow } from "./flow.ts"
import { closeMachineProxy, ensureMachineProxy, machineProxyStatus, type MachineProxy } from "./proxy.ts"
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

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

const flows = new Map<string, FlowRecord>()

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
        "Set the machine up: the local domain, the DNS server, the folder of the projects, the certificate authority of the machine, the trust store of the machine and Docker. Without answers it asks the questions that are still open, with answers it does the work and reports what it did, what it skipped and what it could not do. A setup that runs twice changes nothing.",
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
        },
        additionalProperties: false,
      },
      execute: async (input: unknown) => {
        const values = inputRecord(input)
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
          },
          // An answer that is different from the one that is already there is
          // a change the human asked for. A key is never overwritten silently.
          overwrite: Object.keys(answers),
        })
        const lines = [formatSetupReport(report)]
        const setup = loadMachineConfig().setup
        if (setup.domain) {
          lines.push(
            `The previews of the machine are served under <project>.${setup.domain} and <project>.${devDomainOf(setup.domain, setup.devDomain)}.`,
          )
        }
        // The proxy of the machine starts as soon as the setup is complete.
        // The plugin does not have to be reloaded for it.
        if (missingSetupQuestions(setup).length === 0) {
          const proxy = await ensureMachineProxy()
          lines.push(...proxyStatusText(proxy.status))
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
        lines.push(...proxyStatusText(machineProxyStatus()))
        return { content: lines.join("\n") }
      },
    })
  }
}

export default {
  id: "flow",
  async setup(ctx: Ctx) {
    await ctx.tool.transform(addTools(ctx))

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
    // closes the proxy, so that a reload never leaves a second proxy behind.
    return async () => {
      await closeMachineProxy(proxy)
    }
  },
}
