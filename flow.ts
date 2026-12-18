import { mkdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  FLOW_STATE_DIR,
  detectTestCommand,
  parseModelRef,
  requiredCategoriesOf,
  slugify,
  testCategoriesOf,
  testCategoriesOfProject,
} from "./config.ts"
import {
  ghHostsPath,
  gitRemoteUrl,
  pushBranch,
  readGithubToken,
  type PushReport,
} from "./github.ts"
import {
  previewContextFor,
  previewEnv,
  startPreview,
  stopPreview,
  type PreviewContext,
} from "./preview.ts"
import {
  ensureSafeDirectory,
  gitBranch,
  gitCommitAll,
  gitDeleteBranch,
  gitDiffStat,
  gitEnsureBranch,
  gitHasCommit,
  gitHeadSha,
  gitInitialCommit,
  gitIsClean,
  gitMerge,
  gitMergeAbort,
  gitWorktreeAdd,
  gitWorktreeRemove,
  runCommand,
  runShell,
  type CommandRunner,
} from "./runner.ts"
import {
  buildFixPrompt,
  buildImplementerPrompt,
  buildReviewResponsePrompt,
  buildReviewerPrompt,
  describeTestResults,
  markerList,
  missingMarkerPrompt,
  parseCategoryVerdicts,
  parseReport,
  parseVerdict,
  MARKER_REPORT,
  VERDICT_MARKERS,
} from "./protocol.ts"
import {
  describeCategoryResults,
  describeMissingCategories,
  withTestCategoryCriterion,
} from "./policy.ts"
import type { CheckOutcome, Ctx, FlowConfig, FlowRecord, PreviewInfo, TestCommand, TestOutcome } from "./types.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The text of the last assistant message of a session. */
async function lastAssistantText(ctx: Ctx, sessionID: string): Promise<string> {
  try {
    const messages = (await ctx.session.context({ sessionID })) as any[]
    if (!Array.isArray(messages)) return ""
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      if (message?.type !== "assistant" && message?.role !== "assistant") continue
      const content = message.content ?? message.parts ?? []
      const texts: string[] = []
      for (const part of Array.isArray(content) ? content : []) {
        if (part?.type === "text" && typeof part.text === "string") texts.push(part.text)
      }
      if (texts.length > 0) return texts.join("\n")
    }
  } catch {}
  return ""
}

async function waitForMarker(ctx: Ctx, sessionID: string, markers: string[], timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const text = await lastAssistantText(ctx, sessionID)
    if (text && hasMarker(text, markers)) return text
    await sleep(1000)
  }
  return ""
}

/** Does the answer of a worker hold one of the markers it may end with? */
function hasMarker(text: string, markers: string[]): boolean {
  return markers.some((marker) => text.includes(marker))
}

/**
 * Wait until the agent of a session has stopped working on the current turn.
 *
 * `session.wait` is used instead of the `session.idle` event, because an event
 * is only delivered to the plugin instances of the location of the session,
 * and the worker sessions live in the worktree, not in the project.
 */
async function waitForTurn(ctx: Ctx, sessionID: string, deadline: number): Promise<void> {
  while (Date.now() < deadline) {
    try {
      await ctx.session.wait({ sessionID })
    } catch {}
    try {
      const info = await ctx.session.get({ sessionID })
      const busy = info?.time?.busy ?? 0
      const idle = info?.time?.idle ?? 0
      if (idle > busy) return
    } catch {}
    await sleep(200)
  }
  throw new Error(`the session ${sessionID} did not finish within the time limit`)
}

/**
 * Send a prompt to a worker session and wait until it produced the expected
 * marker. The session keeps its context, so the next round continues in the
 * same conversation.
 *
 * The worker may end its answer with one of several markers: the reviewer
 * ends its verdict with the marker of the approval or with the marker of the
 * changes, and both of them are heard.
 */
export async function promptAndWait(
  ctx: Ctx,
  sessionID: string,
  text: string,
  timeoutMs: number,
  markers: string[],
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  await ctx.session.prompt({ sessionID, text })
  await waitForTurn(ctx, sessionID, deadline)
  await sleep(500)

  const first = await lastAssistantText(ctx, sessionID)
  if (first && hasMarker(first, markers)) return first

  const withMarker = await waitForMarker(ctx, sessionID, markers, 30_000)
  if (withMarker) return withMarker

  await ctx.session.prompt({
    sessionID,
    text: missingMarkerPrompt(markers),
  })
  await waitForTurn(ctx, sessionID, Date.now() + 300_000)
  await sleep(500)
  const second = await lastAssistantText(ctx, sessionID)
  if (second && hasMarker(second, markers)) return second
  throw new Error(`the session ${sessionID} did not produce the marker ${markerList(markers)}`)
}

async function waitForLocation(ctx: Ctx, sessionID: string, directory: string, timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const session = await ctx.session.get({ sessionID })
      if (session?.location?.directory === directory) return true
    } catch {}
    await sleep(250)
  }
  return false
}

async function createWorkerSession(
  ctx: Ctx,
  options: {
    title: string
    agent: string
    projectDir: string
    worktreeDir: string
    model?: { providerID: string; id: string; variant?: string }
  },
): Promise<string> {
  let sessionID = ""
  try {
    const created = await ctx.session.create({
      title: options.title,
      agent: options.agent,
      location: { directory: options.projectDir },
      ...(options.model ? { model: options.model } : {}),
    })
    sessionID = created?.id ?? created?.sessionID ?? ""
  } catch {
    const created = await ctx.session.create({
      title: options.title,
      agent: options.agent,
      ...(options.model ? { model: options.model } : {}),
    })
    sessionID = created?.id ?? created?.sessionID ?? ""
  }
  if (!sessionID) throw new Error(`could not create the ${options.agent} session`)
  await ctx.session.move({ sessionID, directory: options.worktreeDir })
  await waitForLocation(ctx, sessionID, options.worktreeDir)
  return sessionID
}

/**
 * Create the worktree of the task.
 *
 * The strategy of OpenCode is used when it works. When it refuses the
 * repository, git creates the worktree itself, so that a task is not lost to
 * a git that does not like the ownership of the project.
 */
async function createWorktree(ctx: Ctx, flow: FlowRecord, config: FlowConfig): Promise<string> {
  try {
    const worktree = await ctx.worktree.create({
      projectID: flow.projectID,
      name: flow.slug,
      ...(config.worktree.directory ? { directory: config.worktree.directory } : {}),
    })
    return worktree.directory
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const base = resolve(flow.projectDir, config.worktree.directory ?? "../.opencode-worktrees")
    const directory = join(base, flow.slug)
    try {
      mkdirSync(base, { recursive: true })
    } catch {}
    const result = await gitWorktreeAdd(flow.projectDir, directory, flow.branch!, flow.baseSha!)
    if (!result.ok) {
      throw new Error(
        [
          "The worktree of the task could not be created.",
          "",
          `The strategy of OpenCode said: ${reason}`,
          "",
          "Git said:",
          result.output,
          "",
          `When git complains about "dubious ownership", the repository belongs to another user. Then this helps: git config --system --add safe.directory ${flow.projectDir}`,
        ].join("\n"),
      )
    }
    return directory
  }
}

/** Remove the worktree of the task, with git itself when OpenCode does not know it. */
async function removeWorktree(ctx: Ctx, flow: FlowRecord): Promise<void> {
  try {
    await ctx.worktree.remove({ projectID: flow.projectID, directory: flow.worktreeDir!, force: false })
    return
  } catch {}
  await gitWorktreeRemove(flow.projectDir, flow.worktreeDir!)
  try {
    rmSync(flow.worktreeDir!, { recursive: true, force: true })
  } catch {}
}

/**
 * Close the worker sessions of a finished flow.
 *
 * A worker that still runs is interrupted, so that nothing keeps working in
 * the background. Then both sessions are archived: they leave the list of the
 * sessions, but their content stays readable for anyone who looks for it.
 */
async function closeWorkerSessions(ctx: Ctx, flow: FlowRecord, config: FlowConfig): Promise<void> {
  for (const sessionID of [flow.implementerSessionID, flow.reviewerSessionID]) {
    if (!sessionID) continue
    try {
      const info = await ctx.session.get({ sessionID })
      const busy = info?.time?.busy ?? 0
      const idle = info?.time?.idle ?? 0
      if (busy > idle) {
        await ctx.session.interrupt({ sessionID })
        await sleep(500)
      }
    } catch {}
    if (config.sessions.archiveOnFinish) {
      try {
        await ctx.session.update({ sessionID, archived: true })
      } catch {}
    }
  }
}

async function runChecks(
  ctx: Ctx,
  flow: FlowRecord,
  config: FlowConfig,
  env: Record<string, string> = {},
): Promise<CheckOutcome[]> {
  const outcomes: CheckOutcome[] = []
  for (const check of config.checks) {
    if (!check.command) continue
    const result = await runCommand({
      command: check.command,
      cwd: flow.worktreeDir!,
      timeoutMs: check.timeoutMs ?? config.test.timeoutMs,
      env: {
        ...config.test.env,
        ...env,
        FLOW_BASE_SHA: flow.baseSha ?? "",
        FLOW_WORKTREE: flow.worktreeDir ?? "",
      },
    })
    if (result.exitCode === 127) {
      throw new Error(
        `The check command "${check.command}" does not exist in this project. Fix the list of checks in .opencode/flow.json.`,
      )
    }
    outcomes.push({
      name: check.name,
      command: check.command,
      ok: result.ok,
      severity: check.severity ?? "error",
      output: result.output,
    })
    if (!result.ok && (check.severity ?? "error") === "error") break
  }
  return outcomes
}

function describeChecks(outcomes: CheckOutcome[]): string {
  if (outcomes.length === 0) return "The project has no checks configured."
  return outcomes
    .map((outcome) => `### ${outcome.name} (${outcome.ok ? "passed" : "failed"})\n\nCommand: \`${outcome.command}\`\n\n\`\`\`\n${outcome.output}\n\`\`\``)
    .join("\n\n")
}

/**
 * Run the categories of the tests of a project.
 *
 * Every category runs, in the order of the configuration, and the result of
 * every one of them is kept. A category that fails blocks the flow, and the
 * fix loop gets the output of the category that failed.
 */
export async function runTestCategories(options: {
  /** The categories of the tests, in the order in which they run. */
  categories: TestCommand[]
  /** The folder of the project that is tested. */
  cwd: string
  timeoutMs?: number
  env?: Record<string, string>
  runner?: CommandRunner
}): Promise<TestOutcome[]> {
  const runner = options.runner ?? runShell
  const outcomes: TestOutcome[] = []
  for (const category of options.categories) {
    const result = await runner(category.command, {
      cwd: options.cwd,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.env ? { env: options.env } : {}),
    })
    if (result.exitCode === 127) {
      throw new Error(
        `The test command "${category.command}" (${category.name}) does not exist in this project. The orchestrator has to ask the human for the right command.`,
      )
    }
    outcomes.push({
      name: category.name,
      command: category.command,
      ok: result.ok,
      output: result.output,
    })
  }
  return outcomes
}

/**
 * The prompt that sends a failed category of the tests back to the
 * implementer.
 *
 * Only the output of the category that failed goes into it: the output of a
 * category that passed is noise.
 */
export function testFixPrompt(flow: FlowRecord, outcomes: TestOutcome[]): string {
  const failed = outcomes.filter((outcome) => !outcome.ok)
  return buildFixPrompt(flow, {
    name: `test ${failed.map((outcome) => outcome.name).join(", test ")}`,
    command: failed.map((outcome) => outcome.command).join(", "),
    output: describeTestResults(failed),
  })
}

/**
 * What the tests and the checks of the project say.
 *
 * A verification that is not ok holds the failures of the project and the
 * prompt that goes back to the implementer.
 */
export type Verification = {
  /** True when the tests and the checks passed. */
  ok: boolean
  /** What failed: the tests of the project or its checks. */
  what: "tests" | "checks"
  /** The names of the failures, for the human. */
  names: string[]
  /** The output of the failures. */
  output: string
  /** The prompt that goes back to the implementer. */
  prompt: string
}

/** What the cycle of the work of a task ended with. */
export type WorkCycle = {
  /** True when the reviewer approved the change. */
  approved: boolean
  /** The report of the implementer. */
  report: string
  /** The categories of the tests that the reviewer accepted. */
  acceptedCategories: string[]
}

/** What the verdict of the reviewer decides. */
export type ReviewDecision = {
  /** True when the reviewer wrote a verdict at all. */
  found: boolean
  /** True when the change is approved and no category was rejected. */
  approved: boolean
  /** The findings of the reviewer, as they are. */
  findings: string
  /** The categories of the tests that the reviewer accepted. */
  accepted: string[]
  /** The categories of the tests that the reviewer rejected. */
  rejected: { name: string; reason?: string }[]
}

/**
 * What the verdict of the reviewer decides.
 *
 * The verdict is read by `parseVerdict`, which knows both markers: the one
 * of the approval and the one of the changes. A verdict that requests
 * changes is never taken for a missing marker.
 *
 * The categories of the tests are read as well, but only when the machine
 * requires a category: a machine that requires nothing has no rule of the
 * categories, no verdict per category and no block.
 *
 * A category that the reviewer rejected blocks the merge, even when it
 * approves the change in the end: the rule of the categories is a rule of
 * the machine.
 */
export function reviewDecision(
  text: string,
  options: { requiredCategories?: string[] } = {},
): ReviewDecision {
  const verdict = parseVerdict(text)
  if (!verdict.found) {
    return { found: false, approved: false, findings: verdict.findings, accepted: [], rejected: [] }
  }
  const required = options.requiredCategories ?? []
  const verdicts = required.length > 0 ? parseCategoryVerdicts(text) : []
  const rejected = verdicts.filter((entry) => !entry.accepted)
  const accepted = verdicts.filter((entry) => entry.accepted).map((entry) => entry.name)
  const findings =
    verdict.approved && rejected.length > 0
      ? [
          verdict.findings,
          "",
          "The reviewer rejected these categories of the tests, so the change is not merged:",
          ...rejected.map((entry) => `- ${entry.name}${entry.reason ? `: ${entry.reason}` : ""}`),
        ].join("\n")
      : verdict.findings
  return {
    found: true,
    approved: verdict.approved && rejected.length === 0,
    findings,
    accepted,
    rejected,
  }
}

/** The flow cannot go on once it was cancelled. */
function stopIfCancelled(flow: FlowRecord): void {
  if (flow.state === "cancelled") {
    throw new Error(`The flow ${flow.id} was cancelled.`)
  }
}

/**
 * The cycle of the work of a task: implement, verify, review.
 *
 * The three steps are given by the caller, so that the cycle can be read and
 * tested on its own.
 *
 * The cycle ends when the reviewer approves the change. A failure of the
 * tests or of the checks goes back to the implementer, and a verdict that
 * requests changes goes back to the implementer with the findings of the
 * reviewer, as they are. The reviewer looks at the answer in the same
 * session. A session that writes no verdict at all escalates the flow.
 */
export async function workCycle(options: {
  /** The flow of the task. The prompts of the workers are built with it. */
  flow: FlowRecord
  /** The prompt of the first round of the implementer. */
  prompt: string
  /** The implementer works on the prompt and returns the text of its answer. */
  implement: (prompt: string) => Promise<string>
  /** The tests and the checks of the project run. */
  verify: () => Promise<Verification>
  /** The reviewer looks at the report of the implementer and answers. */
  review: (report: string) => Promise<string>
  /** The limit of the rounds of the fix. */
  maxFixRounds: number
  /** The limit of the rounds of the review. */
  maxReviewRounds: number
  /** The categories of the tests that the machine requires. */
  requiredCategories?: string[]
  /** The flow tells the human what happens. */
  notify?: (text: string) => Promise<void> | void
}): Promise<WorkCycle> {
  const flow = options.flow
  let prompt = options.prompt
  let report = ""

  for (;;) {
    stopIfCancelled(flow)
    flow.state = "implementing"
    report = parseReport(await options.implement(prompt))
    stopIfCancelled(flow)

    const verification = await options.verify()
    stopIfCancelled(flow)
    if (!verification.ok) {
      flow.fixRounds++
      if (flow.fixRounds > options.maxFixRounds) {
        throw new Error(
          `The ${verification.what} still fail after ${options.maxFixRounds} rounds.\n\n${verification.output}`,
        )
      }
      await options.notify?.(
        `[flow ${flow.id}] ${
          verification.what === "tests"
            ? `The tests fail (${verification.names.join(", ")})`
            : "A check failed"
        }. The findings go back to the implementer (round ${flow.fixRounds} of ${options.maxFixRounds}).`,
      )
      prompt = verification.prompt
      continue
    }

    flow.state = "reviewing"
    const decision = reviewDecision(await options.review(report), {
      requiredCategories: options.requiredCategories,
    })
    stopIfCancelled(flow)
    if (!decision.found) {
      throw new Error(
        `The reviewer did not return a verdict. Its last message was:\n\n${decision.findings.slice(0, 4000)}`,
      )
    }
    if (decision.approved) {
      return { approved: true, report, acceptedCategories: decision.accepted }
    }

    flow.reviewRounds++
    if (flow.reviewRounds > options.maxReviewRounds) {
      throw new Error(
        `The reviewer requested changes ${flow.reviewRounds} times and the limit of ${options.maxReviewRounds} is reached.\n\n${decision.findings}`,
      )
    }
    await options.notify?.(
      `[flow ${flow.id}] The reviewer requested changes. The findings go back to the implementer (round ${flow.reviewRounds} of ${options.maxReviewRounds}).`,
    )
    prompt = buildReviewResponsePrompt(flow, decision.findings)
  }
}

async function sendUpdate(ctx: Ctx, flow: FlowRecord, config: FlowConfig, text: string) {
  if (config.progressUpdates === "off") return
  try {
    await ctx.session.synthetic({ sessionID: flow.orchestratorSessionID, text })
  } catch {}
}

function flowSummary(flow: FlowRecord): string {
  const lines = [
    `Flow: ${flow.id}`,
    `Task: ${flow.spec.title}`,
    `State: ${flow.state}`,
  ]
  if (flow.worktreeDir) lines.push(`Worktree: ${flow.worktreeDir}`)
  if (flow.branch) lines.push(`Branch: ${flow.branch}`)
  if (flow.baseBranch) lines.push(`Base branch: ${flow.baseBranch}`)
  return lines.join("\n")
}

/**
 * The categories of the tests of the project, as they are right now.
 *
 * The implementer may add a category while it works: the configuration of
 * the worktree then names it, and the flow has to run it and the reviewer
 * has to see it. The categories of the worktree win over the ones the flow
 * started with, so that the loop can end: a category that the implementer
 * built is not asked for again.
 *
 * A task that fixed the test command keeps it: the categories of the
 * project are not its business.
 */
function categoriesOfWorktree(flow: FlowRecord, fallback: TestCommand[]): TestCommand[] {
  if (flow.spec.testCommand || !flow.worktreeDir) return fallback
  const categories = testCategoriesOfProject(flow.worktreeDir)
  return categories && categories.length > 0 ? categories : fallback
}

/** The whole pipeline: worktree, implementer, tests, checks, reviewer, merge. */
export async function runFlow(ctx: Ctx, flow: FlowRecord, config: FlowConfig): Promise<void> {
  // The preview of the project. It is built again after every change of the
  // implementer, so that the tests run against the code of the task.
  let preview: PreviewContext | undefined
  // Whether the reviewer approved the change. The push of the merge needs it.
  let approved = false
  try {
    // The limits of the task win over the limits of the configuration. They
    // apply to this flow only.
    const limits = { ...config.limits, ...(flow.spec.limits ?? {}) }
    // ---------------------------------------------------------------- prepare
    flow.state = "created"
    flow.testCommand = flow.spec.testCommand ?? config.test.command ?? detectTestCommand(flow.projectDir)
    if (!flow.testCommand) {
      throw new Error(
        "NO_TEST_COMMAND: The project has no detectable test command. The orchestrator has to ask the human for one and start the flow again.",
      )
    }
    // The categories of the tests. The test command of the task wins over
    // them, and a project with only one test command runs it as the
    // category `unit`. The list is read again before every round, so that a
    // category that the implementer built is run and reviewed.
    let categories = flow.spec.testCommand
      ? [{ name: "unit", command: flow.spec.testCommand }]
      : testCategoriesOf(config, flow.testCommand)
    flow.testCategories = categories
    // The policy of the categories is a rule of the machine. When the machine
    // requires at least one category, the task gets the criterion of the
    // categories in its spec: the criterion stands in the prompt of the
    // implementer and on the checklist of the reviewer. A machine that
    // requires nothing has no rule of the categories at all.
    const required = requiredCategoriesOf(config)
    flow.requiredTestCategories = required
    flow.spec = withTestCategoryCriterion(flow.spec, required, categories)

    flow.baseBranch = await gitBranch(flow.projectDir)
    flow.baseSha = await gitHeadSha(flow.projectDir)
    flow.branch = `${config.worktree.branchPrefix}${flow.slug}`

    // Git refuses a repository that belongs to another user, which is the
    // normal case when the server runs as root. The worktree of OpenCode is
    // created by its own git strategy, so the entry has to exist before.
    const safeDirectory = await ensureSafeDirectory(flow.projectDir)

    // A worktree needs a commit to start from. A fresh project gets one, so
    // that the flow does not stop at the first step.
    if (!(await gitHasCommit(flow.projectDir))) {
      const sha = await gitInitialCommit(flow.projectDir, "chore: initial commit")
      if (!sha) {
        throw new Error(
          "The project has no commit yet and the flow could not create the first one. Commit the current state and start the flow again.",
        )
      }
      flow.baseSha = sha
      flow.baseBranch = (await gitBranch(flow.projectDir)) ?? flow.baseBranch
      await sendUpdate(
        ctx,
        flow,
        config,
        `[flow ${flow.id}] The project had no commit yet. The flow created the first one (${sha.slice(0, 7)}), so that the worktree could be created.`,
      )
    }

    const worktree = await createWorktree(ctx, flow, config)
    flow.worktreeDir = worktree
    await gitEnsureBranch(flow.worktreeDir, flow.branch!)

    flow.implementerSessionID = await createWorkerSession(ctx, {
      title: `flow:${flow.slug} implementer`,
      agent: "implementer",
      projectDir: flow.projectDir,
      worktreeDir: flow.worktreeDir,
      model: parseModelRef(config.models.implementer) ?? flow.model,
    })

    await sendUpdate(
      ctx,
      flow,
      config,
      `[flow ${flow.id}] The implementer started in ${flow.worktreeDir} on branch ${flow.branch}.`,
    )

    // The preview of the project. The workers get its URL, so that the
    // reviewer can look at the change in the browser. The stack of the
    // preview is detected later, when its image is built.
    preview = previewContextFor({
      projectDir: flow.projectDir,
      override: config.preview,
    })
    const previewInfo: PreviewInfo | undefined = preview
      ? { url: preview.url, host: preview.host, env: preview.env }
      : undefined

    // ------------------------------------------------------- implement, verify
    let report = ""
    let testOutcomes: TestOutcome[] = []
    let checkOutcomes: CheckOutcome[] = []

    // The cycle of the work: the implementer works, the project is verified,
    // and the reviewer looks at the change. A verdict that requests changes
    // goes back to the implementer, and the reviewer looks at the answer in
    // the same session.
    const cycle = await workCycle({
      flow,
      prompt: buildImplementerPrompt(flow, categories, previewInfo, {
        requiredCategories: required,
      }),
      implement: async (text) =>
        await promptAndWait(ctx, flow.implementerSessionID!, text, limits.stepTimeoutMs, [MARKER_REPORT]),
      verify: async () => {
        // A cancelled flow never builds a preview or runs the tests in a
        // worktree that may already be gone.
        stopIfCancelled(flow)
        // The implementer may have added a category while it worked: the
        // categories of the worktree are the ones that run now.
        categories = categoriesOfWorktree(flow, categories)
        flow.testCategories = categories
        // The preview of the worktree, built with the code of the implementer.
        // The tests of the project run against it.
        const built = await buildDevelopmentPreview(ctx, flow, config, preview)
        stopIfCancelled(flow)
        const env = {
          ...config.test.env,
          ...built.env,
          FLOW_BASE_SHA: flow.baseSha ?? "",
          FLOW_WORKTREE: flow.worktreeDir ?? "",
        }

        flow.state = "testing"
        // The tests of the project run in their categories. Every one of them
        // runs, and every one of them blocks.
        testOutcomes = await runTestCategories({
          categories,
          cwd: flow.worktreeDir!,
          timeoutMs: config.test.timeoutMs,
          env,
        })
        stopIfCancelled(flow)
        const failedTests = testOutcomes.filter((outcome) => !outcome.ok)
        if (failedTests.length > 0) {
          return {
            ok: false,
            what: "tests",
            names: failedTests.map((outcome) => outcome.name),
            output: describeTestResults(failedTests),
            prompt: testFixPrompt(flow, testOutcomes),
          }
        }

        flow.state = "checking"
        checkOutcomes = await runChecks(ctx, flow, config, built.env)
        stopIfCancelled(flow)
        const blocking = checkOutcomes.filter((outcome) => !outcome.ok && outcome.severity === "error")
        if (blocking.length > 0) {
          return {
            ok: false,
            what: "checks",
            names: blocking.map((outcome) => outcome.name),
            output: describeChecks(checkOutcomes),
            prompt: buildFixPrompt(flow, {
              name: "check",
              command: blocking.map((outcome) => outcome.command).join(", "),
              output: describeChecks(checkOutcomes),
            }),
          }
        }

        return { ok: true, what: "tests", names: [], output: "", prompt: "" }
      },
      review: async (report) => {
        // The reviewer keeps its session: it looks at the answer of the
        // implementer in the same conversation.
        if (!flow.reviewerSessionID) {
          flow.reviewerSessionID = await createWorkerSession(ctx, {
            title: `flow:${flow.slug} reviewer`,
            agent: "reviewer",
            projectDir: flow.projectDir,
            worktreeDir: flow.worktreeDir!,
            model: parseModelRef(config.models.reviewer) ?? flow.model,
          })
        }
        const diffStat = flow.baseSha ? await gitDiffStat(flow.worktreeDir!, flow.baseSha) : ""
        return await promptAndWait(
          ctx,
          flow.reviewerSessionID,
          buildReviewerPrompt(flow, {
            report,
            tests: testOutcomes,
            checks: checkOutcomes,
            diffStat,
            baseSha: flow.baseSha ?? "HEAD",
            requiredCategories: required,
            categories,
            ...(previewInfo ? { preview: previewInfo } : {}),
          }),
          limits.stepTimeoutMs,
          VERDICT_MARKERS,
        )
      },
      maxFixRounds: limits.maxFixRounds,
      maxReviewRounds: limits.maxReviewRounds,
      requiredCategories: required,
      notify: async (text) => {
        await sendUpdate(ctx, flow, config, text)
      },
    })
    report = cycle.report
    // The categories of the tests that the reviewer accepted. The summary
    // names them.
    const acceptedCategories = cycle.acceptedCategories
    approved = cycle.approved
    stopIfCancelled(flow)
    flow.state = "merging"

    // ---------------------------------------------------------------- merge
    const commitMessage = `flow(${flow.slug}): ${flow.spec.title}`
    const clean = await gitIsClean(flow.worktreeDir!)
    if (!clean) await gitCommitAll(flow.worktreeDir!, commitMessage)
    const headSha = await gitHeadSha(flow.worktreeDir!)

    let mergeNote = "The merge was skipped."
    if (config.merge.enabled) {
      const projectClean = await gitIsClean(flow.projectDir)
      if (!projectClean) {
        mergeNote = `The merge was skipped: the checkout ${flow.projectDir} has uncommitted changes. The branch ${flow.branch} is ready to merge by hand.`
      } else if (flow.branch && flow.baseBranch) {
        const merge = await gitMerge(flow.projectDir, flow.branch, commitMessage)
        if (merge.ok) {
          mergeNote = `Merged into ${flow.baseBranch}.`
        } else {
          await gitMergeAbort(flow.projectDir)
          mergeNote = `The merge failed with a conflict and was aborted. The branch ${flow.branch} still holds the work.\n\n${merge.output}`
        }
      }
    } else {
      mergeNote = `The merge is disabled in the configuration. The branch ${flow.branch} holds the work.`
    }

    if (config.merge.cleanupWorktree && mergeNote.startsWith("Merged")) {
      try {
        await removeWorktree(ctx, flow)
        if (config.merge.deleteBranch && flow.branch) await gitDeleteBranch(flow.projectDir, flow.branch)
      } catch {}
    }

    // The push of the merge. It happens only when the reviewer approved the
    // change, the merge landed on the base branch and the project has a
    // remote. Every other case pushes nothing and says why.
    const token = readGithubToken({
      hostsPath: ghHostsPath(),
      stateDir: FLOW_STATE_DIR,
      ...(config.setup.githubOrganization ? { organization: config.setup.githubOrganization } : {}),
      ...(config.setup.githubAccount ? { account: config.setup.githubAccount } : {}),
    })
    const push = await pushMerge({
      dir: flow.projectDir,
      ...(flow.baseBranch ? { branch: flow.baseBranch } : {}),
      merged: mergeNote.startsWith("Merged"),
      approved,
      ...(token ? { token: token.token } : {}),
      stateDir: FLOW_STATE_DIR,
    })

    // The production preview of the project that was merged. It stays until
    // the next flow of the project replaces it. A failure of the preview is
    // reported, but it never blocks the merge.
    const production = await buildProductionPreview(ctx, flow, config, preview)
    if (production.url) {
      await sendUpdate(
        ctx,
        flow,
        config,
        `[flow ${flow.id}] The production preview of the project is at ${production.url}.`,
      )
    } else if (production.detail) {
      await sendUpdate(
        ctx,
        flow,
        config,
        `[flow ${flow.id}] The production preview of the project is not there: ${production.detail}`,
      )
    }

    flow.state = "done"
    flow.result = mergeNote
    const summary = [
      `[flow ${flow.id}] The task is done.`,
      "",
      flowSummary(flow),
      "",
      `Commit: ${headSha ?? "unknown"}`,
      `Tests: ${describeCategoryResults(testOutcomes)}`,
      `Test categories: ${categories.length === 0 ? "none" : categories.map((category) => category.name).join(", ")}`,
      `Required test categories: ${required.length === 0 ? "none" : required.join(", ")}`,
      `Required categories that are missing: ${describeMissingCategories(required, categories)}`,
      `Categories the reviewer accepted: ${acceptedCategories.length === 0 ? "none" : acceptedCategories.join(", ")}`,
      `Checks: ${checkOutcomes.length === 0 ? "none configured" : checkOutcomes.map((o) => `${o.name}: ${o.ok ? "passed" : "failed"}`).join(", ")}`,
      `Review: approved`,
      mergeNote,
      push.detail,
      production.url ? `Production preview: ${production.url}` : "",
      production.url ? "" : `Production preview: not there (${production.detail})`,
      "",
      "Implementation report:",
      report || "(none)",
    ]
      .filter((line) => line.length > 0)
      .join("\n")
    await sendUpdate(ctx, flow, config, summary)
  } catch (error) {
    // A flow that was cancelled on purpose keeps that state.
    if (flow.state === "cancelled") {
      flow.updatedAt = Date.now()
      return
    }
    flow.state = "escalated"
    flow.error = error instanceof Error ? error.message : String(error)
    const message = [
      `[flow ${flow.id}] The flow needs a decision.`,
      "",
      flowSummary(flow),
      "",
      `Reason:\n${flow.error}`,
      flow.worktreeDir ? `\nThe worktree ${flow.worktreeDir} still holds the work.` : "",
      approved
        ? "\nNothing was pushed to the remote: the change was not merged into the base branch."
        : "\nNothing was pushed to the remote: the reviewer did not approve the change.",
    ].join("\n")
    await sendUpdate(ctx, flow, config, message)
  } finally {
    // The workers of the flow are closed in every case: interrupted when they
    // still run, archived when they are done.
    await closeWorkerSessions(ctx, flow, config)
    // The development preview and its container go with the flow. The
    // production preview stays: it serves the project until the next flow
    // replaces it.
    if (preview) {
      try {
        await stopPreview({
          project: preview.project,
          kind: "development",
          stateDir: preview.stateDir,
        })
      } catch {}
    }
  }
}

/**
 * May the flow push the merge?
 *
 * The push happens only when the reviewer approved the change, the merge
 * landed on the base branch and the project has a remote. Every other case
 * pushes nothing and says why: a conflict, an escalation, a missing review,
 * no remote, no token.
 */
export function mayPushMerge(options: {
  /** True when the reviewer approved the change. */
  approved: boolean
  /** True when the merge landed on the base branch. */
  merged: boolean
  /** True when the project has a remote. */
  hasRemote: boolean
  /** True when the machine has a token of GitHub. */
  hasToken: boolean
}): { ok: boolean; reason: string } {
  if (!options.approved) {
    return { ok: false, reason: "Nothing was pushed: the reviewer did not approve the change." }
  }
  if (!options.merged) {
    return {
      ok: false,
      reason: "Nothing was pushed: the change was not merged into the base branch.",
    }
  }
  if (!options.hasRemote) {
    return { ok: false, reason: "Nothing was pushed: the project has no remote." }
  }
  if (!options.hasToken) {
    return {
      ok: false,
      reason: "Nothing was pushed: there is no GitHub token on the machine.",
    }
  }
  return { ok: true, reason: "" }
}

/**
 * The push of the merge.
 *
 * The push never rewrites the history: no force, no tags, and only the base
 * branch of the merge. Every other case pushes nothing and says why.
 */
export async function pushMerge(options: {
  /** The checkout of the project. */
  dir: string
  /** The base branch of the merge. Only this branch is pushed. */
  branch?: string
  /** True when the reviewer approved the change. */
  approved: boolean
  /** True when the merge landed on the base branch. */
  merged: boolean
  /** The token of the machine, when it has one. */
  token?: string
  /** The state directory of the machine. */
  stateDir?: string
  runner?: CommandRunner
}): Promise<PushReport> {
  const runner = options.runner ?? runShell
  const remote = await gitRemoteUrl({ dir: options.dir, runner })
  const decision = mayPushMerge({
    approved: options.approved,
    merged: options.merged,
    hasRemote: Boolean(remote),
    hasToken: Boolean(options.token),
  })
  if (!decision.ok) {
    return { pushed: false, commits: [], detail: decision.reason }
  }
  if (!options.branch) {
    return {
      pushed: false,
      commits: [],
      detail: "Nothing was pushed: the flow does not know the base branch.",
    }
  }
  return pushBranch({
    dir: options.dir,
    branch: options.branch,
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
    ...(options.token ? { token: options.token } : {}),
    runner,
  })
}

/**
 * Build the preview of the worktree and wait for it.
 *
 * The tests of the project run against the preview, so it is built with the
 * code of the implementer. A preview that does not become ready is
 * reported with the output of its container, and the flow goes on: the tests
 * run without it.
 */
async function buildDevelopmentPreview(
  ctx: Ctx,
  flow: FlowRecord,
  config: FlowConfig,
  preview: PreviewContext | undefined,
): Promise<{ env: Record<string, string>; detail: string }> {
  if (!preview) {
    return {
      env: {},
      detail: "The machine has no local domain, so the project has no preview.",
    }
  }
  const result = await startPreview({
    projectDir: flow.worktreeDir!,
    project: preview.project,
    kind: "development",
    override: preview.override,
    domain: preview.domain,
    devDomain: preview.devDomain,
    stateDir: preview.stateDir,
  })
  if (!result.ok) {
    const detail = [result.reason, result.output]
      .filter((line): line is string => typeof line === "string" && line.length > 0)
      .join("\n")
    await sendUpdate(
      ctx,
      flow,
      config,
      `[flow ${flow.id}] The preview of the worktree is not there: ${detail}`,
    )
    return { env: {}, detail }
  }
  flow.previewUrl = result.url
  await sendUpdate(
    ctx,
    flow,
    config,
    `[flow ${flow.id}] The preview of the worktree is at ${result.url}. The tests of the project run against it.`,
  )
  // The variables of the preview are named, and never their values: a value
  // of the machine is a secret.
  const variables = result.env ?? []
  if (variables.length > 0) {
    await sendUpdate(
      ctx,
      flow,
      config,
      `[flow ${flow.id}] The preview of the worktree runs with these variables: ${variables
        .map((variable) => variable.name)
        .join(", ")}.`,
    )
  }
  for (const problem of result.envProblems ?? []) {
    await sendUpdate(ctx, flow, config, `[flow ${flow.id}] ${problem}`)
  }
  return { env: previewEnv(preview), detail: result.url ?? preview.url }
}

/**
 * Build the production preview of the project that was merged.
 *
 * A failure of the preview is reported, but it never blocks the merge: the
 * work of the task is already in the base branch.
 */
async function buildProductionPreview(
  ctx: Ctx,
  flow: FlowRecord,
  config: FlowConfig,
  preview: PreviewContext | undefined,
): Promise<{ url?: string; detail: string }> {
  if (!preview) {
    return { detail: "The machine has no local domain, so the project has no preview." }
  }
  const result = await startPreview({
    projectDir: flow.projectDir,
    project: preview.project,
    kind: "production",
    override: preview.override,
    domain: preview.domain,
    devDomain: preview.devDomain,
    stateDir: preview.stateDir,
  })
  if (!result.ok) {
    const detail = [result.reason, result.output]
      .filter((line): line is string => typeof line === "string" && line.length > 0)
      .join("\n")
    return { detail }
  }
  flow.productionUrl = result.url
  return { url: result.url, detail: result.url ?? "" }
}

export { slugify }
