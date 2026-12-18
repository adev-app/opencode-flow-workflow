// The migration of a project that is not tailored to the plugin.
//
// The tool reads the project: its package manager, its scripts, the folders of
// its tests, its frameworks, its Dockerfile and its compose file. It writes
// the configuration of the flow into the project, field by field.
//
// A value that the human has set is never overwritten, a key that the plugin
// does not know stays untouched, and every change is reported as a
// difference that can be read. The files of the project itself, its
// `AGENTS.md` and its conventions, are never touched: the rules of the
// preview go into a file of their own.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { asRecord, readJsonFile } from "./config.ts"
import { isFrameworkStack } from "./preview.ts"
import { detectProject, TEST_CATEGORIES } from "./scaffold.ts"
import type { PreviewStackId } from "./preview.ts"

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const TEMPLATE_DIR = join(PLUGIN_DIR, "templates", "project")

/** The file of the configuration of the flow, in a project. */
export const FLOW_CONFIG_PATH = ".opencode/flow.json"

/** The file of the rules of the preview, in a project. */
export const PREVIEW_SKILL_PATH = ".opencode/skills/preview/SKILL.md"

// ---------------------------------------------------------------- the landscape

/** One category of the tests that the project has. */
export type LandscapeCategory = {
  /** The name of the category, for example `e2e`. */
  name: string
  /**
   * The command that runs the category.
   *
   * It is missing when the project has the tests of the category but names no
   * script for them: the implementer has to add one.
   */
  command?: string
  /** Where the category was found, in words for the human. */
  evidence: string
}

/** What the project has: the landscape of its tests and its stack. */
export type TestLandscape = {
  /** The package manager of the project. */
  packageManager: "npm" | "pnpm" | "yarn" | "bun"
  /** The scripts of the project. */
  scripts: Record<string, string>
  /** The categories of the tests that the project has. */
  categories: LandscapeCategory[]
  /** The folders of the tests that the project has. */
  testFolders: string[]
  /** The frameworks of the tests that the project has. */
  frameworks: string[]
  /** True when the project has a Dockerfile. */
  hasDockerfile: boolean
  /** True when the project has a compose file. */
  hasComposeFile: boolean
  /** The stack of the preview of the project, when it could be detected. */
  stack?: PreviewStackId
  /** The checks of the project, from the scripts that it has. */
  checks: { name: string; command: string }[]
  /** The whole test command of the project, when it has one. */
  testCommand?: string
}

/**
 * The folders that hold the tests of a project.
 *
 * The name of the folder says which category it holds.
 */
const CATEGORY_FOLDERS: Record<string, string[]> = {
  unit: ["test/unit", "tests/unit", "unit", "__tests__", "src/__tests__"],
  e2e: ["e2e", "test/e2e", "tests/e2e", "playwright", "cypress/e2e"],
  integration: ["integration", "test/integration", "tests/integration"],
  system: ["system", "system-tests", "test/system", "tests/system"],
}

/**
 * The folders that hold the tests without naming their category.
 *
 * They hold the unit tests only when a configuration file names them: a
 * project with a `tests/` folder and a playwright configuration holds an
 * e2e suite, not unit tests.
 */
const GENERIC_TEST_FOLDERS = ["test", "tests", "spec"]

/**
 * The configuration files that name the unit tests of a project.
 *
 * The file of a unit framework names the folder of the unit tests, so that
 * a generic folder is enough to know that the category is there.
 */
const UNIT_CONFIG_FILES = [
  "vitest.config.ts",
  "vitest.config.js",
  "vitest.config.mts",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "jest.config.ts",
  "jest.config.js",
  "jest.config.mts",
  "jest.config.mjs",
  "jest.config.cjs",
]

/** The frameworks of the tests, with the dependencies that name them. */
const TEST_FRAMEWORKS: Record<string, string[]> = {
  playwright: ["playwright", "@playwright/test"],
  cypress: ["cypress"],
  vitest: ["vitest"],
  jest: ["jest"],
  mocha: ["mocha"],
  ava: ["ava"],
  supertest: ["supertest"],
  testcontainers: ["testcontainers"],
  "testing-library": ["@testing-library/react", "@testing-library/dom", "@testing-library/vue"],
}

/** The files that decide how the e2e suite of a project reaches the app. */
const E2E_CONFIG_FILES = [
  "playwright.config.ts",
  "playwright.config.js",
  "playwright.config.mts",
  "playwright.config.mjs",
  "playwright.config.cts",
  "playwright.config.cjs",
  "cypress.config.ts",
  "cypress.config.js",
  "cypress.config.mts",
  "cypress.config.mjs",
]

/** The compose files of a project. */
const COMPOSE_FILES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
]

function dependenciesOf(dir: string): Record<string, string> {
  const pkg = asRecord(readJsonFile(join(dir, "package.json")))
  const out: Record<string, string> = {}
  for (const [name, version] of Object.entries({
    ...asRecord(pkg.dependencies),
    ...asRecord(pkg.devDependencies),
  })) {
    if (typeof version === "string") out[name] = version
  }
  return out
}

function firstExisting(dir: string, candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    if (existsSync(join(dir, candidate))) return candidate
  }
  return undefined
}

/**
 * The categories of the tests of the project.
 *
 * The scripts of the project name them, and the folders of the tests name
 * them too: a project with a playwright configuration and an `e2e` folder
 * has the category `e2e`, even when it names no script for it.
 */
export function detectTestLandscape(dir: string): TestLandscape {
  const info = detectProject(dir)
  const scripts = info.scripts
  const dependencies = dependenciesOf(dir)
  const run = (script: string): string =>
    info.packageManager === "npm" ? `npm run ${script}` : `${info.packageManager} run ${script}`

  const testFolders: string[] = []
  for (const folders of Object.values(CATEGORY_FOLDERS)) {
    for (const folder of folders) {
      if (existsSync(join(dir, folder))) testFolders.push(folder)
    }
  }
  const uniqueFolders = Array.from(new Set(testFolders)).sort()

  const frameworks: string[] = []
  for (const [name, packages] of Object.entries(TEST_FRAMEWORKS)) {
    if (packages.some((pkg) => pkg in dependencies)) frameworks.push(name)
  }
  const python = existsSync(join(dir, "pyproject.toml")) || existsSync(join(dir, "pytest.ini"))
  if (python) frameworks.push("pytest")

  const categories: LandscapeCategory[] = []
  for (const name of TEST_CATEGORIES) {
    const script = `test:${name}`
    if (scripts[script]) {
      categories.push({ name, command: run(script), evidence: `the script \`${script}\`` })
      continue
    }
    if (name === "unit" && scripts.test) {
      categories.push({ name, command: `${info.packageManager} test`, evidence: "the script `test`" })
      continue
    }
    const files = categoryFiles(name, dir)
    if (!files) continue
    // The tests of the category are there, but no script runs them. The
    // framework of the category knows how to run them.
    const command = frameworkCommand(name, dir, dependencies, python)
    categories.push({
      name,
      ...(command ? { command } : {}),
      evidence: files.evidence,
    })
  }

  const stack: PreviewStackId | undefined = info.stack
  return {
    packageManager: info.packageManager,
    scripts,
    categories,
    testFolders: uniqueFolders,
    frameworks,
    hasDockerfile: existsSync(join(dir, "Dockerfile")) || existsSync(join(dir, "dockerfile")),
    hasComposeFile: COMPOSE_FILES.some((file) => existsSync(join(dir, file))),
    ...(stack ? { stack } : {}),
    checks: detectChecks(dir, scripts, info.packageManager),
    ...(info.testCommand ? { testCommand: info.testCommand } : {}),
  }
}

/**
 * The files that hold the tests of a category.
 *
 * The unit tests live in a folder that names the category, or in a generic
 * folder that a configuration file names: a project with a `tests/` folder
 * and a playwright configuration holds an e2e suite, not unit tests.
 *
 * The e2e tests live in an e2e folder or in a configuration file of their
 * own: a project whose suite lives in `tests/` has a playwright
 * configuration and no e2e folder.
 */
function categoryFiles(name: string, dir: string): { evidence: string } | undefined {
  if (name === "unit") {
    const config = firstExisting(dir, UNIT_CONFIG_FILES)
    const folders = config
      ? [...(CATEGORY_FOLDERS.unit ?? []), ...GENERIC_TEST_FOLDERS]
      : (CATEGORY_FOLDERS.unit ?? [])
    const folder = firstExisting(dir, folders)
    if (!folder) return undefined
    const generic = GENERIC_TEST_FOLDERS.includes(folder)
    return {
      evidence:
        generic && config
          ? `the folder \`${folder}/\` and the configuration file \`${config}\``
          : `the folder \`${folder}/\``,
    }
  }
  if (name === "e2e") {
    const config = firstExisting(dir, E2E_CONFIG_FILES)
    const folder = firstExisting(dir, CATEGORY_FOLDERS.e2e ?? [])
    if (folder) {
      return {
        evidence: config
          ? `the folder \`${folder}/\` and the configuration file \`${config}\``
          : `the folder \`${folder}/\``,
      }
    }
    if (config) return { evidence: `the configuration file \`${config}\`` }
    return undefined
  }
  const folder = firstExisting(dir, CATEGORY_FOLDERS[name] ?? [])
  if (!folder) return undefined
  return { evidence: `the folder \`${folder}/\`` }
}

/**
 * The command that runs a category whose script the project does not name.
 *
 * The framework of the category knows how to run its own tests. A category
 * without a framework has no command: the implementer has to add a script.
 */
function frameworkCommand(
  name: string,
  dir: string,
  dependencies: Record<string, string>,
  python: boolean,
): string | undefined {
  if (name === "unit" && python) return "pytest"
  if (name !== "e2e") return undefined
  const playwright = firstExisting(
    dir,
    E2E_CONFIG_FILES.filter((file) => file.startsWith("playwright.config")),
  )
  if (playwright && ("playwright" in dependencies || "@playwright/test" in dependencies)) {
    return "npx playwright test"
  }
  const cypress = firstExisting(
    dir,
    E2E_CONFIG_FILES.filter((file) => file.startsWith("cypress.config")),
  )
  if (cypress) return "npx cypress run"
  return undefined
}

/**
 * The checks of the project, from the scripts that it has.
 *
 * A check names a script that does not exist would fail the flow with a
 * message that nobody can act on, so only the scripts that are there become
 * checks.
 */
export function detectChecks(
  dir: string,
  scripts: Record<string, string>,
  packageManager: "npm" | "pnpm" | "yarn" | "bun",
): { name: string; command: string }[] {
  const run = (script: string): string =>
    packageManager === "npm" ? `npm run ${script}` : `${packageManager} run ${script}`
  const checks: { name: string; command: string }[] = []
  if (scripts.typecheck) checks.push({ name: "typecheck", command: run("typecheck") })
  if (scripts.lint) checks.push({ name: "lint", command: `${run("lint")} -- --max-warnings=0` })
  if (scripts["format:check"]) checks.push({ name: "format", command: run("format:check") })
  if (scripts["test:a11y"]) checks.push({ name: "a11y", command: run("test:a11y") })
  if (existsSync(join(dir, "scripts", "check-design.mjs"))) {
    checks.push({ name: "design", command: "node scripts/check-design.mjs" })
  }
  return checks
}

// ------------------------------------------------------------ the e2e suite

/** How the e2e suite of a project reaches the application. */
export type E2ePreviewUsage = {
  /** True when the suite reaches the preview of the worktree. */
  usesPreview: boolean
  /** True when the suite starts a server of its own. */
  startsOwnServer: boolean
  /** The file that decides it. */
  file?: string
  /** The line that decides it. */
  line?: number
  /** What the file says there. */
  detail?: string
  /** The base URL of the suite, when it has one of its own. */
  baseUrl?: string
  /** What the implementer has to change. */
  change?: string
}

/**
 * Does the e2e suite of the project run against the preview of the worktree?
 *
 * A suite that brings its own server and its own base URL is named with the
 * file and the line that decide it, so that the implementer knows what to
 * change.
 */
export function detectE2ePreviewUsage(dir: string): E2ePreviewUsage {
  const file = E2E_CONFIG_FILES.find((name) => existsSync(join(dir, name)))
  if (!file) {
    return {
      usesPreview: false,
      startsOwnServer: false,
      change:
        "the project has no e2e configuration: the suite has to take its base URL from `process.env.FLOW_DEV_URL`, so that it runs against the preview of the worktree",
    }
  }
  let lines: string[] = []
  try {
    lines = readFileSync(join(dir, file), "utf8").split("\n")
  } catch {
    lines = []
  }

  let baseUrlLine: number | undefined
  let baseUrlDetail: string | undefined
  let baseUrl: string | undefined
  let baseUrlFromPreview = false
  let webServerLine: number | undefined

  for (const [index, line] of lines.entries()) {
    const number = index + 1
    if (baseUrlLine === undefined && /\bbaseurl\b/i.test(line)) {
      baseUrlLine = number
      baseUrlDetail = line.trim()
      const literal = /:\s*["'`]([^"'`]+)["'`]/.exec(line)?.[1]
      const variable = /process\.env\.([A-Za-z0-9_]+)/.exec(line)?.[1]
      if (literal) baseUrl = literal
      if (variable === "FLOW_DEV_URL") baseUrlFromPreview = true
    }
    if (webServerLine === undefined && /\bwebServer\b/.test(line)) {
      webServerLine = number
    }
  }

  const startsOwnServer = webServerLine !== undefined
  const usesPreview = baseUrlFromPreview && !startsOwnServer

  const changes: string[] = []
  if (baseUrl !== undefined) {
    changes.push(`the base URL of the suite has to be \`process.env.FLOW_DEV_URL\` and not \`${baseUrl}\``)
  } else if (!baseUrlFromPreview) {
    // A configuration file without a base URL names no base URL at all: the
    // suite has to take one from the preview.
    changes.push("the base URL of the suite has to come from `process.env.FLOW_DEV_URL`")
  }
  if (startsOwnServer) {
    changes.push("the `webServer` block has to go, so that the suite runs against the preview of the worktree")
  }

  const line = baseUrlLine ?? webServerLine
  return {
    usesPreview,
    startsOwnServer,
    file,
    ...(line !== undefined ? { line } : {}),
    ...(baseUrlDetail ? { detail: baseUrlDetail } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(changes.length > 0 ? { change: changes.join(", and ") } : {}),
  }
}

/** The e2e suite of the project, in words for the human. */
export function describeE2ePreviewUsage(usage: E2ePreviewUsage): string {
  if (usage.usesPreview) {
    return `The e2e suite of the project runs against the preview of the worktree${
      usage.file ? ` (${usage.file}${usage.line ? `:${usage.line}` : ""})` : ""
    }.`
  }
  if (!usage.file && !usage.change) {
    return "The project has no e2e suite."
  }
  const lines: string[] = ["The e2e suite of the project does not run against the preview of the worktree."]
  if (usage.file) {
    const where = usage.line ? `${usage.file}:${usage.line}` : usage.file
    lines.push(`  ${where} decides it${usage.detail ? `: ${usage.detail}` : ""}`)
  }
  if (usage.startsOwnServer) {
    lines.push("  The suite starts a server of its own, so it never reaches the preview of the worktree.")
  }
  if (usage.baseUrl) {
    lines.push(`  The suite has its own base URL: ${usage.baseUrl}`)
  }
  if (usage.change) {
    lines.push(`  What the implementer has to change: ${usage.change}.`)
  }
  return lines.join("\n")
}

// ------------------------------------------------------------ the configuration

/** One change of the configuration of a project. */
export type ConfigChange = {
  /** The path of the value, for example `test.categories`. */
  path: string
  /** The value that was there. */
  before: unknown
  /** The value that is there now. */
  after: unknown
}

/** The result of the upgrade of the configuration of a project. */
export type UpgradeResult = {
  /** The new content of the file of the configuration. */
  file: Record<string, unknown>
  /** Every change, as a difference that can be read. */
  changes: ConfigChange[]
  /** The values of the human that stay as they are. */
  kept: string[]
}

/**
 * Upgrade the configuration of a project, field by field.
 *
 * A value that the human has set is never overwritten, a key that the plugin
 * does not know stays untouched, and every change is reported.
 */
export function upgradeFlowConfig(existing: unknown, landscape: TestLandscape): UpgradeResult {
  const file = { ...asRecord(existing) }
  const changes: ConfigChange[] = []
  const kept: string[] = []

  const setValue = (
    section: Record<string, unknown>,
    key: string,
    path: string,
    value: unknown,
  ): void => {
    const before = section[key]
    if (before !== undefined) {
      kept.push(path)
      return
    }
    section[key] = value
    changes.push({ path, before, after: value })
  }

  const test = { ...asRecord(file.test) }
  const categories = landscape.categories.filter(
    (category): category is LandscapeCategory & { command: string } => Boolean(category.command),
  )
  if (categories.length > 0) {
    setValue(
      test,
      "categories",
      "test.categories",
      categories.map((category) => ({ name: category.name, command: category.command })),
    )
  }
  if (landscape.testCommand) {
    setValue(test, "command", "test.command", landscape.testCommand)
  }
  setValue(test, "timeoutMs", "test.timeoutMs", 600_000)
  file.test = test

  if (landscape.checks.length > 0) {
    setValue(file, "checks", "checks", landscape.checks)
  }
  setValue(file, "limits", "limits", {
    maxFixRounds: 3,
    maxReviewRounds: 2,
    stepTimeoutMs: 1_800_000,
  })
  setValue(file, "worktree", "worktree", { branchPrefix: "flow/" })
  setValue(file, "sessions", "sessions", { archiveOnFinish: true })
  setValue(file, "merge", "merge", {
    enabled: true,
    target: "current",
    cleanupWorktree: true,
    deleteBranch: true,
  })
  setValue(file, "progressUpdates", "progressUpdates", "milestones")

  if (landscape.stack && isFrameworkStack(landscape.stack)) {
    const preview = { ...asRecord(file.preview) }
    setValue(preview, "stack", "preview.stack", landscape.stack)
    file.preview = preview
  }

  return { file, changes, kept }
}

/**
 * A value of the configuration, in words that can be read.
 *
 * The difference of a change names the value before it and the value after
 * it, so that the human sees what the migration does.
 */
export function formatConfigValue(value: unknown): string {
  if (value === undefined) return "(not there)"
  if (value === null) return "(nothing)"
  if (typeof value === "string") return `"${value}"`
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return "(empty)"
    return value
      .map((entry) => {
        const record = asRecord(entry)
        if (typeof record.name === "string" && typeof record.command === "string") {
          return `${record.name}: "${record.command}"`
        }
        return formatConfigValue(entry)
      })
      .join(", ")
  }
  return JSON.stringify(value)
}

/** Every change of the configuration, as a difference that can be read. */
export function describeChanges(changes: ConfigChange[]): string {
  if (changes.length === 0) return "The configuration of the project is already what the project needs."
  return changes
    .map((change) => `${change.path}: ${formatConfigValue(change.before)} → ${formatConfigValue(change.after)}`)
    .join("\n")
}

// ------------------------------------------------------------- the rules file

/**
 * The rules of the preview of a project, for the file of its own.
 *
 * The file is `.opencode/skills/preview/SKILL.md`: the rules of the preview
 * live in a file of their own, and the files of the project stay as they
 * are.
 */
export function previewSkillContent(landscape: TestLandscape, e2e: E2ePreviewUsage): string {
  const template = readFileSync(join(TEMPLATE_DIR, "preview.md"), "utf8")
  const categories = landscape.categories
    .map((category) => `- \`${category.name}\` — ${category.evidence}`)
    .join("\n")
  const e2eBlock = e2e.usesPreview
    ? "The e2e suite of the project runs against the preview of the worktree."
    : [
        "The e2e suite of the project does not run against the preview of the worktree yet.",
        ...(e2e.file ? [`It is decided in \`${e2e.file}\`${e2e.line ? ` at the line ${e2e.line}` : ""}.`] : []),
        ...(e2e.change ? [`What has to change: ${e2e.change}.`] : []),
      ].join("\n")
  return template
    .split("{{CATEGORIES}}")
    .join(categories || "- none")
    .split("{{E2E}}")
    .join(e2eBlock)
}

// -------------------------------------------------------------- the migration

/** The plan of the migration: what it would do to the project. */
export type PreparePlan = {
  /** The landscape of the tests of the project. */
  landscape: TestLandscape
  /** The changes that the migration makes. */
  changes: ConfigChange[]
  /** The values of the human that stay as they are. */
  kept: string[]
  /** How the e2e suite of the project reaches the application. */
  e2e: E2ePreviewUsage
  /** What the migration cannot do. */
  problems: string[]
  /** The content of the configuration of the project, after the migration. */
  file: Record<string, unknown>
  /** The content of the rules of the preview. */
  skill: string
}

/** What the migration did, kept and could not do. */
export type PrepareReport = PreparePlan & {
  /** The files that were written. */
  written: string[]
}

/**
 * The report about the e2e suite of a project.
 *
 * The report is decided by the presence of a configuration file of an e2e
 * suite and not only by the category: a project whose suite lives in
 * `tests/` has a playwright configuration and no script for it, and its
 * report names the file and the line that decide it.
 */
function e2eReportOf(dir: string, landscape: TestLandscape): E2ePreviewUsage {
  const hasConfig = E2E_CONFIG_FILES.some((name) => existsSync(join(dir, name)))
  const hasCategory = landscape.categories.some((category) => category.name === "e2e")
  if (!hasConfig && !hasCategory) {
    return { usesPreview: false, startsOwnServer: false }
  }
  return detectE2ePreviewUsage(dir)
}

/**
 * The plan of the migration of a project.
 *
 * The project is read, the configuration is upgraded field by field and the
 * rules of the preview are written for it. Nothing is written: the plan
 * holds everything that the write needs.
 */
export function planProject(dir: string): PreparePlan {
  const landscape = detectTestLandscape(dir)
  // A project without an e2e suite has nothing to decide about the preview.
  const e2e = e2eReportOf(dir, landscape)
  const existing = readJsonFile(join(dir, FLOW_CONFIG_PATH))
  const upgrade = upgradeFlowConfig(existing, landscape)
  const problems: string[] = []

  if (landscape.categories.length === 0) {
    problems.push(
      "The project has no test command. The flow asks the human for one, or you set one in .opencode/flow.json.",
    )
  }
  for (const category of landscape.categories) {
    if (category.command) continue
    problems.push(
      `The ${category.name} tests of the project are there (${category.evidence}), but no script runs them. Add a script \`test:${category.name}\` to the project, so that the flow can run the category.`,
    )
  }
  if (!landscape.hasDockerfile && !landscape.stack) {
    problems.push(
      "The project has no Dockerfile and no framework: the preview of the worktree is built from what the plugin detects.",
    )
  }

  return {
    landscape,
    changes: upgrade.changes,
    kept: upgrade.kept,
    e2e,
    problems,
    file: upgrade.file,
    skill: previewSkillContent(landscape, e2e),
  }
}

/**
 * Write the plan of the migration into the project.
 *
 * The configuration of the project and the rules of the preview are the only
 * files that are written: the `AGENTS.md` of the project and its conventions
 * stay as they are.
 */
export function writePreparePlan(
  dir: string,
  plan: PreparePlan,
  options: { previewSkill?: boolean } = {},
): string[] {
  const written: string[] = []
  const configPath = join(dir, FLOW_CONFIG_PATH)
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, JSON.stringify(plan.file, null, 2) + "\n")
  written.push(FLOW_CONFIG_PATH)

  if (options.previewSkill !== false) {
    const skillPath = join(dir, PREVIEW_SKILL_PATH)
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(skillPath, plan.skill)
    written.push(PREVIEW_SKILL_PATH)
  }
  return written
}

/**
 * Bring a project that is not tailored to the plugin to its shape.
 *
 * Without `write` the report is a plan: nothing is written. With it, the
 * configuration of the project and the rules of the preview are written, and
 * the report names what was written.
 */
export function prepareProject(
  dir: string,
  options: { write?: boolean; previewSkill?: boolean } = {},
): PrepareReport {
  const plan = planProject(dir)
  const written = options.write ? writePreparePlan(dir, plan, options) : []
  return { ...plan, written }
}

/** The report of the migration, in words for the human. */
export function formatPrepareReport(report: PrepareReport): string {
  const lines: string[] = []
  lines.push("The landscape of the tests of the project:")
  if (report.landscape.categories.length === 0) {
    lines.push("  (no category was found)")
  }
  for (const category of report.landscape.categories) {
    lines.push(
      `  ${category.name} — ${category.evidence}${category.command ? ` — \`${category.command}\`` : " — no script runs it"}`,
    )
  }
  lines.push(`  the package manager: ${report.landscape.packageManager}`)
  lines.push(
    `  the folders of the tests: ${report.landscape.testFolders.length === 0 ? "none" : report.landscape.testFolders.join(", ")}`,
  )
  lines.push(
    `  the frameworks of the tests: ${report.landscape.frameworks.length === 0 ? "none" : report.landscape.frameworks.join(", ")}`,
  )
  lines.push(`  a Dockerfile: ${report.landscape.hasDockerfile ? "yes" : "no"}`)
  lines.push(`  a compose file: ${report.landscape.hasComposeFile ? "yes" : "no"}`)

  lines.push("")
  lines.push("The changes:")
  for (const line of describeChanges(report.changes).split("\n")) lines.push(`  ${line}`)
  if (report.kept.length > 0) {
    lines.push("")
    lines.push("The values that stay as they are:")
    for (const path of report.kept) lines.push(`  ${path}`)
  }

  lines.push("")
  lines.push(describeE2ePreviewUsage(report.e2e))

  if (report.problems.length > 0) {
    lines.push("")
    lines.push("What the tool could not do:")
    for (const problem of report.problems) lines.push(`  ${problem}`)
  }

  lines.push("")
  if (report.written.length > 0) {
    lines.push(`Written: ${report.written.join(", ")}`)
  } else {
    lines.push("Nothing was written.")
  }
  return lines.join("\n")
}
