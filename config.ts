import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { FlowConfig, SetupConfig, TestCommand } from "./types.ts"

export const GLOBAL_CONFIG_DIR = join(homedir(), ".config", "opencode")

/** The file of the machine. It belongs to the human, never to a repository. */
export const GLOBAL_CONFIG_PATH = join(GLOBAL_CONFIG_DIR, "flow.json")

/**
 * The state directory of the machine. The certificate authority and the
 * registry of the previews live there, outside of every repository.
 */
export const STATE_DIR = process.env.XDG_STATE_HOME
  ? join(process.env.XDG_STATE_HOME, "opencode")
  : join(homedir(), ".local", "state", "opencode")

/** The state of the flow itself: the certificate authority and the routes. */
export const FLOW_STATE_DIR = join(STATE_DIR, "flow")

/**
 * The categories of the tests that the machine requires, when it says nothing
 * else about it.
 */
export const DEFAULT_REQUIRED_TEST_CATEGORIES = ["unit", "e2e", "integration", "system"]

export function defaultConfig(): FlowConfig {
  return {
    test: { command: undefined, timeoutMs: 600_000, env: {} },
    checks: [],
    limits: { maxFixRounds: 3, maxReviewRounds: 2, stepTimeoutMs: 1_800_000 },
    worktree: { branchPrefix: "flow/", directory: undefined },
    merge: { enabled: true, target: "current", cleanupWorktree: true, deleteBranch: true },
    models: {},
    sessions: { archiveOnFinish: true },
    progressUpdates: "milestones",
    preview: {},
    setup: {},
  }
}

/** A value that is an object and not an array, or an empty object. */
export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

/** A value that is an object of strings, or an empty object. */
export function asStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(asRecord(value))) {
    if (typeof entry === "string") out[key] = entry
  }
  return out
}

/** The content of a JSON file, or undefined when it is not there or broken. */
export function readJsonFile(path: string): unknown {
  try {
    if (!existsSync(path)) return undefined
    const raw = readFileSync(path, "utf8")
    if (!raw.trim()) return undefined
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/**
 * The named test commands of a configuration.
 *
 * Every entry needs a name and a command. An entry without one is dropped:
 * a test command that does not exist would fail the flow with a message that
 * nobody can act on.
 */
export function parseTestCategories(value: unknown): TestCommand[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: TestCommand[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    const name = typeof record.name === "string" ? record.name.trim() : ""
    const command = typeof record.command === "string" ? record.command.trim() : ""
    if (!name || !command) continue
    out.push({ name, command })
  }
  return out
}

/**
 * The categories of the tests of a project.
 *
 * The named test commands of the configuration win. A project with only one
 * test command runs it as the category `unit`, so that a configuration that
 * was written before the categories keeps working.
 */
export function testCategoriesOf(config: FlowConfig, command?: string): TestCommand[] {
  const categories = config.test.categories ?? []
  if (categories.length > 0) return categories
  const single = command ?? config.test.command
  return single ? [{ name: "unit", command: single }] : []
}

/**
 * The categories of the tests that the configuration of a project names.
 *
 * The file of a project is read again while a task runs: the implementer may
 * add a category to it. A file that is not there, that is broken or that
 * names no category leaves the categories of the caller alone.
 */
export function testCategoriesOfProject(dir: string): TestCommand[] | undefined {
  const file = readJsonFile(join(dir, ".opencode", "flow.json"))
  if (file === undefined) return undefined
  return parseTestCategories(asRecord(asRecord(file).test).categories)
}

/**
 * The categories of the tests that the machine requires.
 *
 * The names come from the outside, so they are checked before they are used:
 * a name holds letters, digits and hyphens, and it appears once.
 *
 * An array that holds nothing usable returns an empty list: the human asked
 * for no category at all, and that is a choice. A value that is not an array
 * returns undefined, so that the level below keeps its value.
 */
export function parseRequiredTestCategories(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const name = entry.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) continue
    if (out.includes(name)) continue
    out.push(name)
  }
  return out
}

/**
 * The categories of the tests that the machine requires.
 *
 * They come from the configuration of the machine. A machine that says
 * nothing about it requires the four categories of the policy.
 */
export function requiredCategoriesOf(config: FlowConfig): string[] {
  return config.setup.requiredTestCategories ?? [...DEFAULT_REQUIRED_TEST_CATEGORIES]
}

/** The answer of the human about the categories of the tests. */
export type RequiredCategoriesAnswer =
  | { ok: true; value: string[] }
  | { ok: false; reason: string }

/**
 * The categories of the tests that the machine requires, from an answer.
 *
 * The tool `flow_setup` and the setup of the machine read the answer with
 * this one function, so that they accept the same answers.
 *
 * An empty list is a choice: the rule of the categories is off. A list of
 * names that are not names is refused.
 */
export function requiredCategoriesOfAnswer(value: unknown): RequiredCategoriesAnswer {
  if (!Array.isArray(value)) {
    return {
      ok: false,
      reason: "The categories of the tests have to be a list of names like unit, e2e, integration or system.",
    }
  }
  const parsed = parseRequiredTestCategories(value)
  if (!parsed || (parsed.length === 0 && value.length > 0)) {
    return {
      ok: false,
      reason: "The categories of the tests have to be names like unit, e2e, integration or system.",
    }
  }
  return { ok: true, value: parsed }
}

/** Merge the project file over the global file, field by field. */
export function mergeConfig(base: FlowConfig, override: unknown): FlowConfig {
  if (!override || typeof override !== "object") return base
  const over = asRecord(override)
  const test = asRecord(over.test)
  const categories = parseTestCategories(test.categories)
  // The variables of the preview come from the outside: only a string is a
  // value of a variable.
  const preview = asRecord(over.preview)
  const previewEnv = asStringRecord(preview.env)
  const hasPreviewEnv = Object.prototype.hasOwnProperty.call(preview, "env")
  // The setup of the machine holds the categories that every project has.
  // The value of the outside is checked before it is used.
  const setup = { ...asRecord(over.setup) }
  const required = parseRequiredTestCategories(setup.requiredTestCategories)
  const empty = Array.isArray(setup.requiredTestCategories) && setup.requiredTestCategories.length === 0
  if (required && (required.length > 0 || empty)) {
    setup.requiredTestCategories = required
  } else {
    delete setup.requiredTestCategories
  }
  const out: FlowConfig = {
    ...base,
    test: {
      ...base.test,
      ...test,
      // The command and the categories come from the outside: they are
      // checked before they are used.
      ...(typeof test.command === "string" ? { command: test.command } : { command: base.test.command }),
      categories: categories ?? base.test.categories,
      env: { ...base.test.env, ...asStringRecord(test.env) },
    },
    checks: Array.isArray(over.checks) ? (over.checks as FlowConfig["checks"]) : base.checks,
    limits: { ...base.limits, ...asRecord(over.limits) } as FlowConfig["limits"],
    worktree: { ...base.worktree, ...asRecord(over.worktree) } as FlowConfig["worktree"],
    merge: { ...base.merge, ...asRecord(over.merge) } as FlowConfig["merge"],
    models: { ...base.models, ...asRecord(over.models) } as FlowConfig["models"],
    sessions: { ...base.sessions, ...asRecord(over.sessions) } as FlowConfig["sessions"],
    progressUpdates: (over.progressUpdates as FlowConfig["progressUpdates"]) ?? base.progressUpdates,
    preview: {
      ...base.preview,
      ...preview,
      // The variables of the preview are merged field by field: a variable
      // that the project names wins over the one of the machine, and a
      // variable that the project says nothing about stays as it is.
      ...(hasPreviewEnv ? { env: { ...base.preview.env, ...previewEnv } } : {}),
    },
    setup: { ...base.setup, ...setup } as FlowConfig["setup"],
  }
  return out
}

/** Global defaults from ~/.config/opencode/flow.json, then the project file. */
export function loadConfig(projectDir: string): FlowConfig {
  let config = defaultConfig()
  config = mergeConfig(config, readJsonFile(GLOBAL_CONFIG_PATH))
  config = mergeConfig(config, readJsonFile(join(projectDir, ".opencode", "flow.json")))
  return config
}

/**
 * The settings of the machine alone, without the settings of a project.
 *
 * The setup of the machine belongs to the machine: every project of the
 * machine is served under the same domain, so the proxy reads this file and
 * not the file of a project.
 */
export function loadMachineConfig(): FlowConfig {
  return mergeConfig(defaultConfig(), readJsonFile(GLOBAL_CONFIG_PATH))
}

/**
 * The settings of the machine alone, from the file that is given.
 *
 * The proxy and the setup of the machine read the file of the machine, and
 * the tests give them a file of their own, so that they never touch the
 * machine they run on.
 */
export function loadMachineSetup(configPath: string = GLOBAL_CONFIG_PATH): SetupConfig {
  return mergeConfig(defaultConfig(), readJsonFile(configPath)).setup
}

function readPackageJson(dir: string): Record<string, unknown> {
  return asRecord(readJsonFile(join(dir, "package.json")))
}

/** The package manager of a project, from its lockfile. */
export function packageManagerOf(dir: string): "npm" | "pnpm" | "yarn" | "bun" {
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm"
  if (existsSync(join(dir, "yarn.lock"))) return "yarn"
  if (existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock"))) return "bun"
  return "npm"
}

function packageManager(dir: string): "npm" | "pnpm" | "yarn" | "bun" {
  return packageManagerOf(dir)
}

/**
 * Guess the test command of a project. Returns undefined when nothing obvious
 * is found, so the orchestrator can ask the human.
 */
export function detectTestCommand(projectDir: string): string | undefined {
  const pkg = asRecord(readPackageJson(projectDir))
  const scripts = asRecord(pkg.scripts)
  if (scripts.test) {
    const pm = packageManager(projectDir)
    if (pm === "npm") return "npm test"
    if (pm === "pnpm") return "pnpm test"
    if (pm === "yarn") return "yarn test"
    return "bun test"
  }
  if (existsSync(join(projectDir, "pyproject.toml")) || existsSync(join(projectDir, "pytest.ini"))) return "pytest"
  if (existsSync(join(projectDir, "setup.py")) && existsSync(join(projectDir, "tests"))) return "pytest"
  if (existsSync(join(projectDir, "go.mod"))) return "go test ./..."
  if (existsSync(join(projectDir, "Cargo.toml"))) return "cargo test"
  if (existsSync(join(projectDir, "composer.json"))) return "composer test"
  if (existsSync(join(projectDir, "pom.xml"))) return "mvn test"
  if (existsSync(join(projectDir, "build.gradle")) || existsSync(join(projectDir, "build.gradle.kts"))) {
    return existsSync(join(projectDir, "gradlew")) ? "./gradlew test" : "gradle test"
  }
  if (existsSync(join(projectDir, "Gemfile"))) return "bundle exec rspec"
  if (existsSync(join(projectDir, "mix.exs"))) return "mix test"
  const makefile = join(projectDir, "Makefile")
  if (existsSync(makefile)) {
    try {
      if (/^test\s*:/m.test(readFileSync(makefile, "utf8"))) return "make test"
    } catch {}
  }
  return undefined
}

/** "Fix login bug" -> "fix-login-bug" */
export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
  return slug || "task"
}

/** "provider/model#variant" -> a model reference. */
export function parseModelRef(
  text: string | undefined,
): { providerID: string; id: string; variant?: string } | undefined {
  if (!text) return undefined
  const [head = "", variant] = text.split("#")
  if (!head) return undefined
  const [providerID = "", id = ""] = head.split("/")
  if (!providerID || !id) return undefined
  return { providerID, id, ...(variant ? { variant } : {}) }
}
