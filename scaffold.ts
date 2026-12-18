import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { asRecord } from "./config.ts"
import { detectStack, isFrameworkStack, type PreviewStackId } from "./preview.ts"
import type { TestCommand } from "./types.ts"

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const TEMPLATE_DIR = join(PLUGIN_DIR, "templates", "project")

/**
 * The categories of the tests, in the order they run.
 *
 * The scripts of the project name them: `test:unit`, `test:e2e`,
 * `test:integration` and `test:system`.
 */
export const TEST_CATEGORIES = ["unit", "e2e", "integration", "system"] as const

export type ProjectInfo = {
  packageManager: "npm" | "pnpm" | "yarn" | "bun"
  scripts: Record<string, string>
  hasComponentsJson: boolean
  uiFolder?: string
  sourceFolder?: string
  typescript: boolean
  react: boolean
  testCommand?: string
  /** The categories of the tests of the project. */
  testCategories: TestCommand[]
  checks: { name: string; command: string }[]
  /** The stack of the preview of the project, when it could be detected. */
  stack?: PreviewStackId
}

export type ScaffoldReport = {
  created: string[]
  skipped: string[]
  notes: string[]
  info: ProjectInfo
}

function readJson(path: string): any {
  try {
    if (!existsSync(path)) return undefined
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

function detectPackageManager(dir: string): "npm" | "pnpm" | "yarn" | "bun" {
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm"
  if (existsSync(join(dir, "yarn.lock"))) return "yarn"
  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return "bun"
  return "npm"
}

/** What is this project? Everything the templates need to fill their gaps. */
export function detectProject(dir: string): ProjectInfo {
  const packageManager = detectPackageManager(dir)
  const pkg = readJson(join(dir, "package.json"))
  const scripts: Record<string, string> = (pkg?.scripts ?? {}) as Record<string, string>
  const dependencies = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }
  const sourceFolder = existsSync(join(dir, "src")) ? "src" : undefined
  const uiFolder = ["src/components/ui", "components/ui"].find((candidate) => existsSync(join(dir, candidate)))

  const run = (script: string) => (packageManager === "npm" ? `npm run ${script}` : `${packageManager} run ${script}`)
  const checks: { name: string; command: string }[] = []
  if (scripts.typecheck) checks.push({ name: "typecheck", command: run("typecheck") })
  if (scripts.lint) checks.push({ name: "lint", command: `${run("lint")} -- --max-warnings=0` })
  if (scripts["format:check"]) checks.push({ name: "format", command: run("format:check") })
  if (scripts["test:a11y"]) checks.push({ name: "a11y", command: run("test:a11y") })
  checks.push({ name: "design", command: "node scripts/check-design.mjs" })
  if (packageManager !== "bun") {
    checks.push({ name: "deps", command: `${packageManager} audit --audit-level=high` })
  }

  // The categories of the tests. A project without them keeps its whole test
  // command as the category `unit`.
  const testCommand = scripts.test ? `${packageManager} test` : undefined
  const testCategories: TestCommand[] = []
  for (const name of TEST_CATEGORIES) {
    if (scripts[`test:${name}`]) testCategories.push({ name, command: run(`test:${name}`) })
  }
  if (testCategories.length === 0 && testCommand) {
    testCategories.push({ name: "unit", command: testCommand })
  }

  return {
    packageManager,
    scripts,
    hasComponentsJson: existsSync(join(dir, "components.json")),
    uiFolder,
    sourceFolder,
    typescript: existsSync(join(dir, "tsconfig.json")) || Boolean(dependencies.typescript),
    react: Boolean(dependencies.react),
    testCommand,
    testCategories,
    checks,
    ...(existsSync(join(dir, "package.json")) ? { stack: detectStack(dir).id } : {}),
  }
}

function commandsBlock(info: ProjectInfo): string {
  const lines: string[] = []
  const pm = info.packageManager
  if (info.scripts.install) lines.push(`${pm} install            # install the dependencies`)
  if (info.scripts.dev) lines.push(`${pm} run dev            # start the development server`)
  if (info.scripts.build) lines.push(`${pm} run build          # the production build`)
  if (info.scripts.typecheck) lines.push(`${pm} run typecheck     # the type check`)
  if (info.scripts.lint) lines.push(`${pm} run lint           # the linter`)
  if (info.scripts["format:check"]) lines.push(`${pm} run format:check # the formatting must not drift`)
  if (info.scripts.test) lines.push(`${pm} test               # the whole test command`)
  for (const name of TEST_CATEGORIES) {
    if (info.scripts[`test:${name}`]) lines.push(`${pm} run test:${name} # the ${name} tests`)
  }
  if (info.scripts["test:a11y"]) lines.push(`${pm} run test:a11y    # the accessibility of the components`)
  lines.push("node scripts/check-design.mjs # the design gate")
  return lines.join("\n")
}

function structureBlock(dir: string, info: ProjectInfo): string {
  const source = info.sourceFolder
  if (!source) {
    const root = ["src", "app", "lib", "components", "scripts", "packages", "test", "tests"]
      .filter((candidate) => existsSync(join(dir, candidate)))
      .map((candidate) => `${candidate}/`)
    return ["The folders of this project:", "", "```text", ...(root.length > 0 ? root : ["(find the structure yourself)"]), "```"].join("\n")
  }
  const lines = [`${source}/`]
  for (const candidate of ["app", "features", "components", "shared", "lib", "hooks"]) {
    if (existsSync(join(dir, source, candidate))) lines.push(`  ${candidate}/`)
  }
  if (existsSync(join(dir, "scripts"))) lines.push("scripts/        the scripts of the project, including the design gate")
  return ["```text", ...lines, "```"].join("\n")
}

/**
 * The categories of the tests of the project, in the words of the agents.
 *
 * Every category names the script that runs it, so that the implementer
 * knows what to run and what to build.
 */
function categoriesBlock(info: ProjectInfo): string {
  if (info.testCategories.length === 0) {
    return "The project has no category of tests yet. The machine requires them: the implementer builds the ones that are missing."
  }
  const lines = info.testCategories.map(
    (category) => `- \`${category.name}\` — \`${category.command}\``,
  )
  lines.push("")
  lines.push(
    "The machine requires the categories unit, e2e, integration and system. The categories that this project does not have are built by the implementer.",
  )
  return lines.join("\n")
}

function boundariesBlock(info: ProjectInfo): string {
  const source = info.sourceFolder ?? "src"
  const lines = [
    `- A feature is reached only through \`${source}/features/<feature>/index.ts\`. Deep imports into another feature are a lint error, not a style question.`,
    `- \`${source}/shared\` never imports from \`${source}/features\`.`,
    "- Generated code is regenerated, never edited by hand.",
  ]
  return lines.join("\n")
}

/**
 * The variables of the preview of a project, in the words of the conventions.
 *
 * The names come from the configuration of the project, and only the names:
 * a value of the machine is a secret.
 */
function previewEnvBlock(dir: string): string {
  const file = asRecord(readJson(join(dir, ".opencode", "flow.json")))
  const env = asRecord(asRecord(file.preview).env)
  const names = Object.keys(env).filter((name) => typeof env[name] === "string")
  if (names.length === 0) {
    return "This project has no variable for the preview yet. They live in `preview.env` of `.opencode/flow.json`."
  }
  return names.map((name) => `- \`${name}\``).join("\n")
}

function stackBlock(info: ProjectInfo): string {
  const parts: string[] = []
  if (info.typescript) parts.push("TypeScript")
  if (info.react) parts.push("React")
  if (info.hasComponentsJson) parts.push("shadcn/ui with Tailwind CSS")
  const stack = parts.length > 0 ? parts.join(", ") : "the stack of this repository"
  return `${stack}. This file is the source of truth for the conventions of this repository. The global baseline applies where this file says nothing.`
}

function qualityBlock(info: ProjectInfo): string {
  const lines = ["- The type checker passes with the strict flags on.", "- No `any` in production code, no unjustified cast, no empty catch."]
  if (info.react) lines.push("- No `forwardRef`: React takes `ref` as a prop. Effects clean up, promises are awaited.")
  lines.push("- Public functions and props are documented. Comments explain why.")
  lines.push("- Commits follow Conventional Commits.")
  return lines.join("\n")
}

function designBlock(info: ProjectInfo): string {
  if (!info.hasComponentsJson) {
    return [
      "## The design line",
      "",
      "- The components of this repository are the design system. If a component for the function exists, extend it. Never write a second one.",
      "- Only the tokens of the project, never a raw colour and never a palette utility.",
      "- Every view has a loading, an empty and an error state.",
      "- Run `node scripts/check-design.mjs` before you commit. It is part of the gate of the flow.",
    ].join("\n")
  }
  return [
    "## The design line",
    "",
    "- The components come from shadcn/ui. Add a missing one with `npx shadcn@latest add <name>`, never by hand.",
    "- `components.json` holds the aliases, the base library and the icon library. Read it before you write a component, and run `npx shadcn@latest info --json` to see what is installed.",
    "- Only semantic tokens: `bg-background`, `text-muted-foreground`, `border-border`, `ring-ring`. Never a hex value, never a palette utility (`zinc-950`), never an arbitrary radius.",
    "- Every part carries `data-slot`. Variants are exported. The class name is merged with `cn()` last.",
    "- Every view has a loading, an empty and an error state.",
    "- Run `node scripts/check-design.mjs` before you commit. It is part of the gate of the flow.",
  ].join("\n")
}
function securityBlock(): string {
  return [
    "## Security",
    "",
    "- Validate every input from outside at the boundary, then trust it.",
    "- The authorization check happens on the server, per request.",
    "- No secret in the code, in the logs or in the client bundle.",
    "- A new dependency needs a reason in the pull request.",
  ].join("\n")
}

function flowBlock(info: ProjectInfo): string {
  const names = info.checks.map((check) => check.name).join(", ")
  const categories = info.testCategories
    .map((category) => `\`${category.command}\` (${category.name})`)
    .join(", ")
  const test = categories || (info.testCommand ? `\`${info.testCommand}\`` : "the test command of the project")
  return `The pipeline runs the tests of this project in their categories (${test}) and then the checks from \`.opencode/flow.json\` (${names}). Every failure goes back to the implementer until it is fixed or the limit is reached. The tests and the checks are blocking: a change that does not pass them is not merged.

The pipeline builds this project in a container and serves it under its own hostname. The tests and the checks run with these variables in the environment:

- \`FLOW_DEV_URL\` — the URL of the preview of the worktree
- \`FLOW_DEV_HOST\` — the hostname of the preview
- \`FLOW_PROXY_CA\` — the certificate of the machine
- \`NODE_EXTRA_CA_CERTS\`, \`SSL_CERT_FILE\`, \`CURL_CA_BUNDLE\` — the certificate of the machine

The e2e, unit, integration and system tests of this project run against the preview: they use \`FLOW_DEV_URL\` and they trust the certificate of the machine. A test that starts a server of its own does not test the preview.

The container of the preview runs with the variables of \`preview.env\` in \`.opencode/flow.json\`. The conventions of this project name them.

A category that the machine requires and that this project does not have is built, with a test that checks the behaviour of the project. When that is not possible, the report says so with the reason.`
}

function fill(template: string, values: Record<string, string>): string {
  let out = template
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{{${key}}}`).join(value)
  }
  return out
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/** True when the project already carries a flow configuration. */
export function hasFlowConfig(dir: string): boolean {
  return existsSync(join(dir, ".opencode", "flow.json"))
}

/**
 * Set a project up for the flow: the configuration, the project conventions,
 * the design gate and the project instructions. Nothing that already exists
 * is overwritten.
 */
export function scaffoldProject(dir: string, options: { force?: boolean } = {}): ScaffoldReport {
  const info = detectProject(dir)
  const created: string[] = []
  const skipped: string[] = []
  const notes: string[] = []

  const flowConfigPath = join(dir, ".opencode", "flow.json")
  if (existsSync(flowConfigPath) && !options.force) {
    skipped.push(".opencode/flow.json")
  } else {
    writeFile(
      flowConfigPath,
      JSON.stringify(
        {
          test: {
            command: info.testCommand,
            // The categories of the tests. Every one of them runs, and every
            // one of them blocks the flow.
            categories: info.testCategories,
            timeoutMs: 600000,
          },
          checks: info.checks,
          limits: { maxFixRounds: 3, maxReviewRounds: 2, stepTimeoutMs: 1800000 },
          worktree: { branchPrefix: "flow/" },
          sessions: { archiveOnFinish: true },
          merge: { enabled: true, target: "current", cleanupWorktree: true, deleteBranch: true },
          progressUpdates: "milestones",
          // The preview of the project. The keys that are not there are
          // detected from the project itself, when the image is built.
          preview: info.stack && isFrameworkStack(info.stack) ? { stack: info.stack } : {},
        },
        null,
        2,
      ) + "\n",
    )
    created.push(".opencode/flow.json")
  }

  const conventionsPath = join(dir, ".opencode", "skills", "project-conventions", "SKILL.md")
  if (existsSync(conventionsPath) && !options.force) {
    skipped.push(".opencode/skills/project-conventions/SKILL.md")
  } else {
    const template = readFileSync(join(TEMPLATE_DIR, "project-conventions.md"), "utf8")
    writeFile(
      conventionsPath,
      fill(template, {
        STRUCTURE: structureBlock(dir, info),
        BOUNDARIES: boundariesBlock(info),
        COMMANDS: commandsBlock(info),
        CATEGORIES: categoriesBlock(info),
        DESIGN: designBlock(info),
        PREVIEW_ENV: previewEnvBlock(dir),
      }),
    )
    created.push(".opencode/skills/project-conventions/SKILL.md")
  }

  const gatePath = join(dir, "scripts", "check-design.mjs")
  if (existsSync(gatePath) && !options.force) {
    skipped.push("scripts/check-design.mjs")
  } else {
    mkdirSync(join(dir, "scripts"), { recursive: true })
    copyFileSync(join(TEMPLATE_DIR, "check-design.mjs"), gatePath)
    created.push("scripts/check-design.mjs")
  }

  const agentsPath = join(dir, "AGENTS.md")
  if (existsSync(agentsPath) && !options.force) {
    skipped.push("AGENTS.md")
    notes.push("The project already has an AGENTS.md. It was not touched.")
  } else {
    const template = readFileSync(join(TEMPLATE_DIR, "AGENTS.md"), "utf8")
    writeFile(
      agentsPath,
      fill(template, {
        STACK: stackBlock(info),
        COMMANDS: commandsBlock(info),
        STRUCTURE: structureBlock(dir, info),
        QUALITY: qualityBlock(info),
        DESIGN: designBlock(info),
        SECURITY: securityBlock(),
        FLOW: flowBlock(info),
      }),
    )
    created.push("AGENTS.md")
  }

  if (!info.testCommand) {
    notes.push(
      "The project has no test script. The flow asks the human for the test command, or you set one in .opencode/flow.json.",
    )
  }
  if (!info.hasComponentsJson) {
    notes.push("The project has no components.json, so it is not a shadcn project. The design rules stay generic.")
  }

  return { created, skipped, notes, info }
}
