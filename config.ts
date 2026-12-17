import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { FlowConfig } from "./types.ts"

export const GLOBAL_CONFIG_DIR = join(homedir(), ".config", "opencode")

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
  }
}

function readJson(path: string): any {
  try {
    if (!existsSync(path)) return undefined
    const raw = readFileSync(path, "utf8")
    if (!raw.trim()) return undefined
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/** Merge the project file over the global file, field by field. */
export function mergeConfig(base: FlowConfig, override: any): FlowConfig {
  if (!override || typeof override !== "object") return base
  const out: FlowConfig = {
    ...base,
    test: { ...base.test, ...(override.test ?? {}), env: { ...base.test.env, ...(override.test?.env ?? {}) } },
    checks: Array.isArray(override.checks) ? override.checks : base.checks,
    limits: { ...base.limits, ...(override.limits ?? {}) },
    worktree: { ...base.worktree, ...(override.worktree ?? {}) },
    merge: { ...base.merge, ...(override.merge ?? {}) },
    models: { ...base.models, ...(override.models ?? {}) },
    sessions: { ...base.sessions, ...(override.sessions ?? {}) },
    progressUpdates: override.progressUpdates ?? base.progressUpdates,
  }
  return out
}

/** Global defaults from ~/.config/opencode/flow.json, then the project file. */
export function loadConfig(projectDir: string): FlowConfig {
  let config = defaultConfig()
  config = mergeConfig(config, readJson(join(GLOBAL_CONFIG_DIR, "flow.json")))
  config = mergeConfig(config, readJson(join(projectDir, ".opencode", "flow.json")))
  return config
}

function readPackageJson(dir: string): any {
  return readJson(join(dir, "package.json"))
}

function packageManager(dir: string): "npm" | "pnpm" | "yarn" | "bun" {
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm"
  if (existsSync(join(dir, "yarn.lock"))) return "yarn"
  if (existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock"))) return "bun"
  return "npm"
}

/**
 * Guess the test command of a project. Returns undefined when nothing obvious
 * is found, so the orchestrator can ask the human.
 */
export function detectTestCommand(projectDir: string): string | undefined {
  const pkg = readPackageJson(projectDir)
  if (pkg?.scripts?.test) {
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
  const [head, variant] = text.split("#")
  const [providerID, id] = head.split("/")
  if (!providerID || !id) return undefined
  return { providerID, id, ...(variant ? { variant } : {}) }
}
