import { loadConfig, parseModelRef, slugify } from "./config.ts"
import { runFlow } from "./flow.ts"
import { hasFlowConfig, scaffoldProject } from "./scaffold.ts"
import type { Ctx, FlowRecord, FlowSpec } from "./types.ts"

const flows = new Map<string, FlowRecord>()

function newFlowID(): string {
  const stamp = Date.now().toString(36)
  const salt = Math.random().toString(36).slice(2, 7)
  return `f${stamp}${salt}`
}

function specFromInput(input: any): FlowSpec {
  const asArray = (value: any): string[] | undefined => {
    if (Array.isArray(value)) return value.map((item) => String(item)).filter((item) => item.trim().length > 0)
    if (typeof value === "string" && value.trim()) return [value.trim()]
    return undefined
  }
  return {
    title: String(input?.title ?? "Task").trim() || "Task",
    goal: String(input?.goal ?? "").trim(),
    acceptanceCriteria: asArray(input?.acceptanceCriteria) ?? [],
    constraints: asArray(input?.constraints),
    outOfScope: asArray(input?.outOfScope),
    testCommand: input?.testCommand ? String(input.testCommand).trim() : undefined,
    notes: input?.notes ? String(input.notes).trim() : undefined,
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
  if (flow.error) lines.push(`Last error: ${flow.error}`)
  if (flow.history.length > 0) {
    lines.push("History:")
    for (const entry of flow.history.slice(-8)) {
      lines.push(`  ${new Date(entry.at).toISOString()} ${entry.state} — ${entry.note}`)
    }
  }
  return lines.join("\n")
}

export default {
  id: "flow",
  async setup(ctx: Ctx) {
    await ctx.tool.transform((editor: any) => {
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
          const session = await ctx.session.get({ sessionID: context.sessionID })
          const projectDir = session?.location?.directory ?? ctx.location?.directory
          if (!projectDir) return { content: "The project of this session is unknown." }
          const report = scaffoldProject(projectDir, { force: input?.force === true })
          const lines = [`The project ${projectDir} is ready for the flow.`]
          if (report.created.length > 0) lines.push(`Created: ${report.created.join(", ")}`)
          if (report.skipped.length > 0) lines.push(`Kept as they are: ${report.skipped.join(", ")}`)
          for (const note of report.notes) lines.push(`Note: ${note}`)
          lines.push(`Test command: ${report.info.testCommand ?? "not found, the flow will ask"}`)
          lines.push(`Checks: ${report.info.checks.map((check) => check.name).join(", ")}`)
          return { content: lines.join("\n") }
        },
      })

      editor.add({
        name: "flow_start",
        description:
          "Start a task through the flow pipeline: it creates a git worktree, runs the implementer, the tests, the project checks and the reviewer, and merges the result when the reviewer approves. Call it only after the human approved the task spec.",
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
    })
  },
}
