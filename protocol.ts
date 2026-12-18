import { describePreviewEnv } from "./preview.ts"
import { missingCategories } from "./policy.ts"
import type { CheckOutcome, FlowRecord, PreviewInfo, TestCommand, TestOutcome } from "./types.ts"

export const MARKER_REPORT = "<!--FLOW:IMPLEMENTATION_REPORT-->"
export const MARKER_APPROVED = "<!--FLOW:VERDICT:APPROVED-->"
export const MARKER_CHANGES = "<!--FLOW:VERDICT:CHANGES_REQUESTED-->"

/**
 * The markers that the verdict of the reviewer may end with.
 *
 * The reviewer answers with one of them: the change is approved, or the
 * reviewer asks for changes. The pipeline waits for both of them, so that a
 * verdict that asks for changes is never taken for a missing marker.
 */
export const VERDICT_MARKERS = [MARKER_APPROVED, MARKER_CHANGES]

/**
 * The markers of a worker, in words for a prompt.
 *
 * A worker that ends its answer with one of them is heard; a worker that
 * ends it with none of them is asked again.
 */
export function markerList(markers: string[]): string {
  return markers.map((marker) => `\`${marker}\``).join(" or ")
}

/**
 * The prompt that asks a worker again for its answer.
 *
 * The prompt names every marker that the worker may end its answer with, so
 * that a worker that ends its verdict with the marker of the changes is not
 * asked for the marker of the approval.
 */
export function missingMarkerPrompt(markers: string[]): string {
  return `Your previous answer did not contain the marker ${markerList(markers)}. Answer again with the complete result and end with one of the markers on its own line.`
}

function list(items: string[] | undefined, empty: string): string {
  if (!items || items.length === 0) return empty
  return items.map((item) => `- ${item}`).join("\n")
}

/**
 * The section that tells a worker where the preview of the project is.
 *
 * The variables are the ones the test command of the project runs with, so
 * that the e2e tests reach the preview and trust its certificate.
 *
 * The variables of the container of the preview are named too, and never
 * their values: a value of the machine is a secret.
 */
export function previewBlock(preview: PreviewInfo | undefined): string {
  if (!preview) return ""
  const variables = preview.env ?? []
  const envBlock =
    variables.length === 0
      ? ""
      : [
          "",
          "The container of the preview runs with these variables:",
          "",
          describePreviewEnv(variables),
          "",
          "The values never enter a report, a log or a prompt: only their names do.",
        ].join("\n")
  return `## The preview of this project

The pipeline builds the worktree in a container and serves it. The preview
of the worktree is at ${preview.url} (the host is ${preview.host}).

The test command of the project runs with these variables in the environment:

- \`FLOW_DEV_URL\` — the URL of the preview
- \`FLOW_DEV_HOST\` — the hostname of the preview
- \`FLOW_PROXY_CA\` — the certificate of the machine
- \`NODE_EXTRA_CA_CERTS\`, \`SSL_CERT_FILE\`, \`CURL_CA_BUNDLE\` — the certificate of the machine

The e2e, unit, integration and system tests of the project run against the
preview: they use \`FLOW_DEV_URL\` and they trust the certificate of the
machine.${envBlock}`
}

/**
 * The test commands of the project, with the name of their category.
 *
 * The implementer runs every one of them, in the order in which they run.
 */
export function testCommandText(categories: TestCommand[]): string {
  if (categories.length === 0) return ""
  return categories.map((category) => `\`${category.command}\` (${category.name})`).join(", ")
}

/**
 * The section that tells the implementer what the categories of the machine
 * are and what the project has to do with them.
 *
 * The words are the words of the agents: the tests run against the preview
 * of the worktree, and a category that is missing is built.
 *
 * A machine that requires no category at all has no rule of the categories:
 * the section says so and asks for nothing.
 */
export function testCategoryBlock(
  categories: TestCommand[],
  required: string[] | undefined,
  preview?: PreviewInfo,
): string {
  if (categories.length === 0) return ""
  const present = testCommandText(categories)
  const against = preview
    ? "The tests of the project run against the preview of the worktree: they use `FLOW_DEV_URL` and they trust the certificate of the machine. A test that starts a server of its own does not test the preview."
    : "The tests of the project run against the preview of the worktree when the machine has one. A test that starts a server of its own does not test the preview."
  if (!required || required.length === 0) {
    return `## The categories of the tests

The machine requires no category of the tests: the rule of the categories is off. This project has these: ${present}.

${against}`
  }
  return `## The categories of the tests

The machine requires these categories: ${required.join(", ")}. This project has these: ${present}.

${against}

A category that the machine requires and that the project does not have is built, with a test that checks the behaviour of the project. When that is not possible, the report says so with the reason.`
}

/** The results of the categories of the tests, in words for the human. */
export function describeTestResults(outcomes: TestOutcome[]): string {
  if (outcomes.length === 0) return "The project has no test category configured."
  return outcomes
    .map(
      (outcome) =>
        `### ${outcome.name} (${outcome.ok ? "passed" : "failed"})\n\nCommand: \`${outcome.command}\`\n\n\`\`\`\n${outcome.output}\n\`\`\``,
    )
    .join("\n\n")
}

export function buildImplementerPrompt(
  flow: FlowRecord,
  tests: TestCommand[],
  preview?: PreviewInfo,
  options?: { requiredCategories?: string[] },
): string {
  const spec = flow.spec
  const categories = testCategoryBlock(tests, options?.requiredCategories, preview)
  return `You implement one task. Your working directory is already your isolated git worktree. Do not change directory, do not touch the parent checkout, do not touch other worktrees.

# Task

**Title:** ${spec.title}

**Goal:**
${spec.goal}

## Acceptance criteria

${list(spec.acceptanceCriteria, "- (none given)")}

## Constraints

${list(spec.constraints, "- (none given)")}

## Out of scope

${list(spec.outOfScope, "- (none given)")}

${spec.notes ? `## Notes from the orchestrator\n\n${spec.notes}\n` : ""}
${previewBlock(preview) ? `${previewBlock(preview)}\n\n` : ""}${categories ? `${categories}\n\n` : ""}## The plugin is the norm

The rules of the machine are the norm, and the project is adapted to them:

- When a rule of the machine is not met by the project, you adapt the project:
  its configuration, its code, its tests. A category of the tests that is
  missing, a suite that does not run against the preview and a build that does
  not fit the preview runtime are all work on the project.
- A change to the plugin is not part of the task. The plugin is the norm, and
  a change to it is a task of its own: when a rule of the machine cannot be
  met by the project, the report names that task and what it would change.

## How to work

1. Read the code around the area you have to change, and the project's own instructions.
2. Load the standards skills that apply to your change with the \`skill\` tool before you write code: \`secure-coding\`, \`ux-heuristics\`, \`accessibility\`, \`react-standards\`, \`shadcn-conventions\`.
3. Implement the change, with the tests and the documentation the task needs.
4. Run the tests of the project${testCommandText(tests) ? `: ${testCommandText(tests)}` : " of the project"} and the project checks that are fast to run. The pipeline runs them again afterwards.
5. Commit on your branch with a Conventional Commits message.
6. End your turn with the report marker.

You cannot ask questions. Where the task is ambiguous, take the conservative default, implement it, and record it under "Assumptions" in your report.

Your last message must contain this marker on its own line:

${MARKER_REPORT}

followed by the report with the sections: Files changed, Decisions, Deviations from the task, Standards applied, Assumptions, Open issues.
`
}

export function buildFixPrompt(flow: FlowRecord, failure: { name: string; command: string; output: string }): string {
  const output = failure.output.trim() || "(the command produced no output at all)"
  return `The pipeline ran \`${failure.command}\` (${failure.name}) and it failed. Here is the complete output:

\`\`\`
${output}
\`\`\`

Fix the cause, not the symptom. Go through every item in the output; a partial fix is a failed round. Do not weaken a test to make it pass, and do not disable a check.

Then commit your fix with a Conventional Commits message and end your turn with the report marker and the report. The report must state, for every item in the output, what you changed and why.

The marker:

${MARKER_REPORT}
`
}

export function buildReviewResponsePrompt(flow: FlowRecord, findings: string): string {
  return `The reviewer looked at your change and requested changes. Here are the findings:

${findings}

Answer every single finding: either you fixed it, or you reject it with a reason. Do not silently skip a finding.

Then run the test command and the checks again, commit your work with a Conventional Commits message, and end your turn with the report marker. In the report, list every finding with your answer.

The marker:

${MARKER_REPORT}
`
}

/**
 * The section of the prompt of the reviewer that names the categories of the
 * tests.
 *
 * The machine names the categories that it requires, the project names the
 * ones that it has, and the ones that the project does not have yet are
 * named as well: the reviewer rejects a required category that is missing.
 *
 * A machine that requires no category at all has no rule of the categories:
 * there is nothing to name and nothing to reject.
 */
export function categoriesBlock(required: string[], categories: TestCommand[]): string {
  if (required.length === 0) {
    return "The machine requires no category of the tests: the rule of the categories is off."
  }
  const present = categories.map((category) => category.name)
  const missing = missingCategories(required, categories)
  return `The machine requires these categories: ${required.join(", ")}.
The project has these categories: ${present.length === 0 ? "none" : present.join(", ")}.
The categories that the project does not have yet: ${missing.length === 0 ? "none" : missing.join(", ")}.

Every required category has to exist, has to run against the preview of the worktree, and its test has to check the behaviour of the project. A test that is empty, that is skipped silently or that only checks that the process starts does not count.

A project that does not meet this is a project that has to be adapted: the finding names the project and the place in the project where the rule of the machine is not met.

Name every required category with its result, one line for each, in this form:

- \`<the category>\`: accepted
- \`<the category>\`: rejected — the reason why it is not accepted

A category that you reject is not merged: the change goes back to the implementer. A required category that the project does not have is rejected as well, when the implementer did not build it.`
}

export function buildReviewerPrompt(
  flow: FlowRecord,
  data: {
    report: string
    tests: TestOutcome[]
    checks: CheckOutcome[]
    diffStat: string
    baseSha: string
    preview?: PreviewInfo
    /** The categories of the tests that the machine requires. */
    requiredCategories?: string[]
    /** The categories of the tests that the project has. */
    categories?: TestCommand[]
  },
): string {
  const spec = flow.spec
  const checkLines =
    data.checks.length === 0
      ? "- (no checks configured)"
      : data.checks
          .map((c) => `- ${c.ok ? "PASS" : "FAIL"} — \`${c.name}\` (\`${c.command}\`)`)
          .join("\n")
  const testLines =
    data.tests.length === 0
      ? "- (no test category ran)"
      : data.tests
          .map((t) => `- ${t.ok ? "PASS" : "FAIL"} — \`${t.name}\` (\`${t.command}\`)`)
          .join("\n")
  const failedTests = data.tests.filter((test) => !test.ok)
  return `You review one change. Your working directory is the worktree of the change. Read only, never write.

# Task

**Title:** ${spec.title}

**Goal:**
${spec.goal}

## Acceptance criteria

${list(spec.acceptanceCriteria, "- (none given)")}

## Constraints

${list(spec.constraints, "- (none given)")}

## Out of scope

${list(spec.outOfScope, "- (none given)")}

# What the implementer did

${data.report || "(no report was found)"}

# Test results

${testLines}
${
  failedTests.length > 0
    ? `\nThe output of the category that failed:\n\n${failedTests
        .map((test) => `### ${test.name}\n\n\`\`\`\n${test.output}\n\`\`\``)
        .join("\n\n")}\n`
    : ""
}
# Check results

${checkLines}

# The categories of the tests

${categoriesBlock(data.requiredCategories ?? [], data.categories ?? [])}

# The rules of the machine

The rules of the machine are the norm, and the project is adapted to them:

- A finding about a rule of the machine names the project and the place in the
  project where the rule is not met: a file and a line of the project.
- You never ask for a change to the plugin for a rule that the machine sets.
  The plugin is the norm, and a change to it is a task of its own.

# The diff

\`\`\`
${data.diffStat || "(no diff)"}
\`\`\`

${
  data.preview
    ? `The change runs in the preview of the project, at ${data.preview.url}. You can look at it in the browser.\n`
    : ""
}
Read the changed files in full with \`git diff ${data.baseSha}..HEAD\` and the file contents. Judge the code, not the runner.

Load the standards skills that apply to this change with the \`skill\` tool, and \`code-review\` for the format of your findings.

Name every acceptance criterion with its result. List findings ordered by severity, each with a real \`path:line\`.

Your last message must end with exactly one of these markers on its own line:

${MARKER_APPROVED}

or

${MARKER_CHANGES}
`
}

export function parseReport(text: string): string {
  if (!text) return ""
  const index = text.indexOf(MARKER_REPORT)
  if (index === -1) return text
  return text.slice(index + MARKER_REPORT.length).trim()
}

export type Verdict = { approved: boolean; findings: string; found: boolean }

/**
 * Read the verdict of the reviewer.
 *
 * The verdict is the marker that ends the answer, so the last marker of the
 * text is the one that counts. A reviewer that quotes a marker while it
 * explains itself, and then asks for changes, is not taken for an approval.
 */
export function parseVerdict(text: string): Verdict {
  if (!text) return { approved: false, findings: "", found: false }
  const approvedIndex = text.lastIndexOf(MARKER_APPROVED)
  const changesIndex = text.lastIndexOf(MARKER_CHANGES)
  if (approvedIndex !== -1 && (changesIndex === -1 || approvedIndex > changesIndex)) {
    return { approved: true, findings: text.slice(0, approvedIndex).trim(), found: true }
  }
  if (changesIndex !== -1) {
    return { approved: false, findings: text.slice(0, changesIndex).trim(), found: true }
  }
  return { approved: false, findings: text.trim(), found: false }
}

/** What the reviewer said about one category of the tests. */
export type CategoryVerdict = {
  /** The name of the category. */
  name: string
  /** True when the reviewer accepted the category. */
  accepted: boolean
  /** The reason of the reviewer, when it gave one. */
  reason?: string
}

/**
 * The verdicts of the reviewer about the categories of the tests.
 *
 * The reviewer writes one line for every category, and the pipeline reads
 * them: a category that the reviewer rejected blocks the merge, even when the
 * reviewer approves the change in the end.
 */
export function parseCategoryVerdicts(text: string): CategoryVerdict[] {
  if (!text) return []
  const out: CategoryVerdict[] = []
  for (const line of text.split("\n")) {
    const match = /^\s*[-*]\s*`?([A-Za-z0-9_-]+)`?\s*:\s*(accepted|rejected)\b(.*)$/i.exec(line)
    if (!match) continue
    const name = match[1]
    if (!name) continue
    const reason = (match[3] ?? "")
      .trim()
      .replace(/^[—–\-:]\s*/, "")
      .trim()
    out.push({
      name,
      accepted: match[2]!.toLowerCase() === "accepted",
      ...(reason ? { reason } : {}),
    })
  }
  return out
}
