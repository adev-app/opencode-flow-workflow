import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { GLOBAL_CONFIG_DIR, asRecord, readJsonFile } from "./config.ts"
import { runShell, type CommandRunner } from "./runner.ts"

/**
 * The levels of the installation of the machine.
 *
 * The installation of the plugin is not enough: the machine needs the npm
 * dependencies of the installed copy, the browsers of the e2e tests and the
 * system libraries of those browsers. Every level is asked for on its own,
 * the answer of the human is remembered, and the report names what was done,
 * what was kept and what could not be done.
 *
 * The wizard never runs the package manager of the distribution for a level:
 * the browsers come with the command of their vendor, and that command asks
 * the distribution for the system libraries when it needs the root user.
 */

/** The keys of the levels of the installation. */
export type LevelKey = "packageDependencies" | "browsers" | "browserLibraries"

/** What one level of the installation brings to the machine. */
export type InstallationLevel = {
  /** The key of the level. */
  key: LevelKey
  /** The name of the level, in plain language. */
  name: string
  /** What the machine gets from it. */
  purpose: string
  /** The question of the human. */
  question: string
  /** The command of the vendor that does the work. */
  command: string
  /** True when the level needs the root user. */
  needsRoot: boolean
}

/** The command of the vendor that installs the browsers of the e2e tests. */
export const PLAYWRIGHT_INSTALL_COMMAND = "npx -y playwright install chromium"

/**
 * The command of the vendor that installs the browsers with their system
 * libraries.
 *
 * The command asks the distribution for the libraries. The wizard runs the
 * command of the vendor for the level and never the package manager of the
 * distribution itself.
 */
export const PLAYWRIGHT_WITH_DEPS_COMMAND = "npx -y playwright install --with-deps chromium"

/** The three levels of the installation, in the order in which they come. */
export const INSTALLATION_LEVELS: InstallationLevel[] = [
  {
    key: "packageDependencies",
    name: "the npm dependencies of the plugin",
    purpose: "Without them the installed copy of the plugin cannot run its own tests",
    question: "May the npm dependencies of the plugin be installed?",
    command: "npm ci",
    needsRoot: false,
  },
  {
    key: "browsers",
    name: "the browsers of the e2e tests",
    purpose: "Without them the e2e tests of the machine cannot open a browser",
    question: "May the browsers of the e2e tests be installed?",
    command: PLAYWRIGHT_INSTALL_COMMAND,
    needsRoot: false,
  },
  {
    key: "browserLibraries",
    name: "the system libraries of the browsers",
    purpose: "Without them the browser of the e2e tests does not start",
    question: "May the system libraries of the browsers be installed?",
    command: PLAYWRIGHT_WITH_DEPS_COMMAND,
    needsRoot: true,
  },
]

/** The level of one key. */
export function levelOf(key: LevelKey): InstallationLevel | undefined {
  return INSTALLATION_LEVELS.find((level) => level.key === key)
}

/** The file of the state directory that holds the answers about the levels. */
export const LEVELS_FILE = "levels.json"

/** The answer of the human to one level of the installation. */
export type LevelAnswer = {
  /** The answer of the human. */
  answer: "yes" | "no"
  /** The day of the answer, in ISO 8601. */
  at: string
}

/**
 * The answers of the human to the levels of the installation.
 *
 * They live in the state directory of the machine, outside of every
 * repository, so that a second run of the wizard does not ask again.
 */
export function readLevelAnswers(stateDir: string): Partial<Record<LevelKey, LevelAnswer>> {
  const file = asRecord(readJsonFile(join(stateDir, LEVELS_FILE)))
  const answers = asRecord(file.answers)
  const out: Partial<Record<LevelKey, LevelAnswer>> = {}
  for (const level of INSTALLATION_LEVELS) {
    const entry = asRecord(answers[level.key])
    if (entry.answer !== "yes" && entry.answer !== "no") continue
    out[level.key] = {
      answer: entry.answer,
      at: typeof entry.at === "string" ? entry.at : "",
    }
  }
  return out
}

/** Remember the answer of the human to one level of the installation. */
export function rememberLevelAnswer(
  stateDir: string,
  key: LevelKey,
  answer: "yes" | "no",
  now: Date = new Date(),
): void {
  const path = join(stateDir, LEVELS_FILE)
  const file = asRecord(readJsonFile(path))
  const answers = asRecord(file.answers)
  answers[key] = { answer, at: now.toISOString() }
  file.answers = answers
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(path, JSON.stringify(file, null, 2) + "\n")
}

/**
 * The folder of the installed plugin.
 *
 * It is the copy that the installer writes, and it is a package of its own:
 * it keeps its `package.json`, its lockfile and its tests.
 */
export function installedPluginDir(configDir?: string): string {
  const dir = configDir?.trim() || process.env.OPENCODE_CONFIG_DIR?.trim() || GLOBAL_CONFIG_DIR
  return join(dir, "plugins", "flow")
}

/**
 * The cache of the browsers of Playwright, for the whole machine.
 *
 * The browsers are installed in the cache of the machine and not in a folder
 * of a project, so that every project of the machine finds them.
 */
export function playwrightCacheDir(): string {
  const fromEnv = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim()
  if (fromEnv && fromEnv !== "0") return fromEnv
  return join(homedir(), ".cache", "ms-playwright")
}

/**
 * Are the npm dependencies of the installed copy there?
 *
 * The lockfile decides: `npm ci` writes the dependencies after the lockfile,
 * and a lockfile that changed since then means that the dependencies are
 * out of date.
 */
export function packageDependenciesInstalled(packageDir: string): boolean {
  const lock = join(packageDir, "package-lock.json")
  const modules = join(packageDir, "node_modules")
  if (!existsSync(lock) || !existsSync(modules)) return false
  try {
    return statSync(modules).mtimeMs >= statSync(lock).mtimeMs
  } catch {
    // The folder cannot be read: the dependencies are installed again.
    return false
  }
}

/**
 * Are the browsers of the e2e tests in the cache of the machine?
 *
 * The cache holds one folder per browser: `chromium-1260` for Chromium,
 * `chromium_headless_shell-1234` for the headless shell and `ffmpeg-1011`
 * for ffmpeg.
 */
export function browsersInstalled(cacheDir: string): boolean {
  if (!existsSync(cacheDir)) return false
  try {
    return readdirSync(cacheDir).some((entry) => entry.startsWith("chromium"))
  } catch {
    // The cache cannot be read: the browsers are installed again.
    return false
  }
}

/** What one level of the installation did. */
export type LevelResult = {
  /** True when the level is there now. */
  ok: boolean
  /** True when the level was installed by this run. */
  changed: boolean
  /** What happened, in words for the human. */
  detail: string
}

/**
 * Install the npm dependencies of the installed copy of the plugin.
 *
 * The copy is a package of its own: `npm ci` installs its dependencies with
 * its lockfile, so that the copy runs its own tests.
 */
export async function installPackageDependencies(options: {
  packageDir: string
  runner?: CommandRunner
}): Promise<LevelResult> {
  const runner = options.runner ?? runShell
  const dir = options.packageDir
  if (!existsSync(join(dir, "package.json"))) {
    return {
      ok: false,
      changed: false,
      detail: `The plugin is not installed in ${dir}, so it has no dependencies to install.`,
    }
  }
  if (packageDependenciesInstalled(dir)) {
    return {
      ok: true,
      changed: false,
      detail: `The npm dependencies of the plugin are already installed in ${dir}.`,
    }
  }
  const result = await runner("npm ci", { cwd: dir, timeoutMs: 900_000 })
  if (!result.ok) {
    return {
      ok: false,
      changed: false,
      detail: `The npm dependencies of the plugin could not be installed: ${result.output.trim()}`,
    }
  }
  return {
    ok: true,
    changed: true,
    detail: `The npm dependencies of the plugin are installed in ${dir}.`,
  }
}

/**
 * Install the browsers of the e2e tests in the cache of the machine.
 *
 * The command is the one of the vendor. It downloads Chromium, the headless
 * shell and ffmpeg, and it puts them in the cache of the machine, so that
 * every project of the machine finds them.
 */
export async function installBrowsers(options: {
  runner?: CommandRunner
  cacheDir?: string
}): Promise<LevelResult> {
  const runner = options.runner ?? runShell
  const cache = options.cacheDir ?? playwrightCacheDir()
  if (browsersInstalled(cache)) {
    return {
      ok: true,
      changed: false,
      detail: `The browsers of the e2e tests are already in ${cache}.`,
    }
  }
  mkdirSync(cache, { recursive: true })
  const result = await runner(PLAYWRIGHT_INSTALL_COMMAND, {
    cwd: cache,
    timeoutMs: 900_000,
    env: { PLAYWRIGHT_BROWSERS_PATH: cache },
  })
  if (!result.ok) {
    return {
      ok: false,
      changed: false,
      detail: `The browsers of the e2e tests could not be installed: ${result.output.trim()}`,
    }
  }
  return {
    ok: true,
    changed: true,
    detail: `The browsers of the e2e tests are installed in ${cache}.`,
  }
}

/**
 * Install the system libraries of the browsers.
 *
 * The command of the vendor asks the distribution for the libraries, and it
 * needs the root user for that. The wizard never runs the package manager
 * of the distribution itself: it runs the command of the vendor, and it says
 * which step needs the root user when the wizard does not have it.
 */
export async function installBrowserLibraries(options: {
  runner?: CommandRunner
  cacheDir?: string
  uid?: number
}): Promise<LevelResult> {
  const runner = options.runner ?? runShell
  const uid = options.uid ?? process.getuid?.() ?? 0
  const cache = options.cacheDir ?? playwrightCacheDir()
  if (uid !== 0) {
    return {
      ok: false,
      changed: false,
      detail: `The system libraries of the browsers need the root user. Run this step by hand: sudo ${PLAYWRIGHT_WITH_DEPS_COMMAND}`,
    }
  }
  mkdirSync(cache, { recursive: true })
  const result = await runner(PLAYWRIGHT_WITH_DEPS_COMMAND, {
    cwd: cache,
    timeoutMs: 1_800_000,
    env: { PLAYWRIGHT_BROWSERS_PATH: cache },
  })
  if (!result.ok) {
    return {
      ok: false,
      changed: false,
      detail: `The system libraries of the browsers could not be installed: ${result.output.trim()}`,
    }
  }
  return {
    ok: true,
    changed: true,
    detail: `The system libraries of the browsers are installed.`,
  }
}

/**
 * Install one level of the installation of the machine.
 *
 * The level that needs the root user says so when the machine does not have
 * it: the report names the step and the command that installs it.
 */
export async function installLevel(
  key: LevelKey,
  options: {
    packageDir?: string
    cacheDir?: string
    runner?: CommandRunner
    uid?: number
  } = {},
): Promise<LevelResult> {
  if (key === "packageDependencies") {
    return installPackageDependencies({
      packageDir: options.packageDir ?? installedPluginDir(),
      ...(options.runner ? { runner: options.runner } : {}),
    })
  }
  if (key === "browsers") {
    return installBrowsers({
      ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
      ...(options.runner ? { runner: options.runner } : {}),
    })
  }
  return installBrowserLibraries({
    ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
    ...(options.uid !== undefined ? { uid: options.uid } : {}),
  })
}

/** The state of one level of the installation, as the machine sees it. */
export type LevelState = {
  /** The key of the level. */
  key: LevelKey
  /** The name of the level, in plain language. */
  name: string
  /**
   * True when the level is there, and "unknown" when the machine cannot
   * tell.
   */
  installed: boolean | "unknown"
  /** What the machine says about it. */
  detail: string
}

/**
 * The state of the levels of the installation, as the machine sees it.
 *
 * The report of the setup and the preview of the plugin read it, so that the
 * human sees what the machine has without running anything.
 */
export function stateOfLevels(options: {
  packageDir?: string
  cacheDir?: string
} = {}): LevelState[] {
  const packageDir = options.packageDir ?? installedPluginDir()
  const cacheDir = options.cacheDir ?? playwrightCacheDir()
  const dependencies = packageDependenciesInstalled(packageDir)
  const browsers = browsersInstalled(cacheDir)
  return [
    {
      key: "packageDependencies",
      name: "the npm dependencies of the plugin",
      installed: dependencies,
      detail: dependencies
        ? `The npm dependencies of the plugin are installed in ${packageDir}.`
        : `The npm dependencies of the plugin are not installed in ${packageDir}.`,
    },
    {
      key: "browsers",
      name: "the browsers of the e2e tests",
      installed: browsers,
      detail: browsers
        ? `The browsers of the e2e tests are in ${cacheDir}.`
        : `The browsers of the e2e tests are not in ${cacheDir}.`,
    },
    {
      key: "browserLibraries",
      name: "the system libraries of the browsers",
      installed: "unknown",
      detail:
        "The machine cannot tell whether the system libraries are there: the command of the vendor installs them. The browser of the e2e tests starts, or it does not.",
    },
  ]
}
