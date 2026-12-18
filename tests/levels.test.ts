import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  INSTALLATION_LEVELS,
  PLAYWRIGHT_INSTALL_COMMAND,
  PLAYWRIGHT_WITH_DEPS_COMMAND,
  browsersInstalled,
  installBrowserLibraries,
  installBrowsers,
  installLevel,
  installPackageDependencies,
  packageDependenciesInstalled,
  playwrightCacheDir,
  readLevelAnswers,
  rememberLevelAnswer,
  stateOfLevels,
} from "../levels.ts"
import { runMachineSetup } from "../setup.ts"
import type { CommandRunner } from "../runner.ts"

/**
 * The tests of the levels of the installation.
 *
 * The commands are stubbed: the tests never touch the network and never
 * change the machine they run on.
 */

/** A command that the machine of the tests ran. */
type Call = {
  command: string
  cwd?: string
  env?: Record<string, string>
}

/**
 * A runner that records the commands and that answers them.
 *
 * The commands that the tests do not know are answered as if they were not
 * on the machine: the setup of the machine then skips them.
 */
function recordingRunner(answers: Record<string, { ok: boolean; output?: string }> = {}) {
  const calls: Call[] = []
  const runner: CommandRunner = async (command, options) => {
    calls.push({
      command,
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.env ? { env: options.env } : {}),
    })
    const answer = answers[command]
    if (answer) {
      return { ok: answer.ok, exitCode: answer.ok ? 0 : 1, output: answer.output ?? "", timedOut: false }
    }
    return { ok: false, exitCode: 127, output: `${command}: command not found`, timedOut: false }
  }
  return { runner, calls }
}

/** The installed copy of the plugin, with its lockfile. */
function installedPlugin(): string {
  const dir = mkdtempSync(join(tmpdir(), "flow-plugin-"))
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "flow", version: "0.0.0" }, null, 2))
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "flow" }, null, 2))
  return dir
}

describe("the levels of the installation", () => {
  it("names the three levels of the machine", () => {
    expect(INSTALLATION_LEVELS.map((level) => level.key)).toEqual([
      "packageDependencies",
      "browsers",
      "browserLibraries",
    ])
    for (const level of INSTALLATION_LEVELS) {
      expect(level.question.length).toBeGreaterThan(10)
      expect(level.purpose.length).toBeGreaterThan(10)
      expect(level.command.length).toBeGreaterThan(0)
    }
    // Only the system libraries of the browsers need the root user.
    expect(INSTALLATION_LEVELS.filter((level) => level.needsRoot).map((level) => level.key)).toEqual([
      "browserLibraries",
    ])
  })

  it("installs the npm dependencies of the installed copy", async () => {
    const packageDir = installedPlugin()
    const { runner, calls } = recordingRunner({ "npm ci": { ok: true } })

    const result = await installPackageDependencies({ packageDir, runner })
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(true)
    // The dependencies are installed in the installed copy, with its
    // lockfile.
    expect(calls.map((call) => call.command)).toEqual(["npm ci"])
    expect(calls[0]?.cwd).toBe(packageDir)
  })

  it("keeps the npm dependencies that are already there", async () => {
    const packageDir = installedPlugin()
    mkdirSync(join(packageDir, "node_modules"))
    const { runner, calls } = recordingRunner()

    const result = await installPackageDependencies({ packageDir, runner })
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(false)
    // The command is not run a second time.
    expect(calls.length).toBe(0)
  })

  it("installs the browsers of the e2e tests in the cache of the machine", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "flow-browsers-"))
    const { runner, calls } = recordingRunner({ [PLAYWRIGHT_INSTALL_COMMAND]: { ok: true } })

    const result = await installBrowsers({ cacheDir, runner })
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(true)
    // The command of the vendor does the work.
    expect(calls.map((call) => call.command)).toEqual([PLAYWRIGHT_INSTALL_COMMAND])
    // The browsers go into the cache of the machine, and not into a folder
    // of a project.
    expect(calls[0]?.env?.PLAYWRIGHT_BROWSERS_PATH).toBe(cacheDir)
  })

  it("keeps the browsers that are already in the cache of the machine", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "flow-browsers-"))
    mkdirSync(join(cacheDir, "chromium-1260"))
    mkdirSync(join(cacheDir, "chromium_headless_shell-1234"))
    mkdirSync(join(cacheDir, "ffmpeg-1011"))
    const { runner, calls } = recordingRunner()

    const result = await installBrowsers({ cacheDir, runner })
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(false)
    expect(calls.length).toBe(0)
    expect(browsersInstalled(cacheDir)).toBe(true)
  })

  it("installs the system libraries with the command of the vendor", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "flow-browsers-"))
    const { runner, calls } = recordingRunner({ [PLAYWRIGHT_WITH_DEPS_COMMAND]: { ok: true } })

    const result = await installBrowserLibraries({ cacheDir, runner, uid: 0 })
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(true)
    // The command of the vendor asks the distribution for the libraries.
    expect(calls.map((call) => call.command)).toEqual([PLAYWRIGHT_WITH_DEPS_COMMAND])
    expect(calls[0]?.env?.PLAYWRIGHT_BROWSERS_PATH).toBe(cacheDir)
  })

  it("says that the system libraries need the root user", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "flow-browsers-"))
    const { runner, calls } = recordingRunner()

    const result = await installBrowserLibraries({ cacheDir, runner, uid: 1000 })
    expect(result.ok).toBe(false)
    // The step is named, and the command of the vendor is with it.
    expect(result.detail).toContain("system libraries of the browsers")
    expect(result.detail).toContain("root user")
    expect(result.detail).toContain(PLAYWRIGHT_WITH_DEPS_COMMAND)
    // The wizard never runs the package manager of the distribution itself.
    expect(calls.length).toBe(0)
  })

  it("puts the browsers of the machine in the cache of the machine", () => {
    const cache = playwrightCacheDir()
    expect(cache).toContain("ms-playwright")
  })

  it("remembers the answer of the human for every level", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-levels-"))
    expect(readLevelAnswers(stateDir)).toEqual({})

    rememberLevelAnswer(stateDir, "browsers", "yes")
    rememberLevelAnswer(stateDir, "browserLibraries", "no")

    const answers = readLevelAnswers(stateDir)
    expect(answers.browsers?.answer).toBe("yes")
    expect(answers.browserLibraries?.answer).toBe("no")
    // The day of the answer is remembered with it.
    expect(answers.browsers?.at.length).toBeGreaterThan(0)
    // The answers live in the state directory of the machine, outside of
    // every repository.
    expect(existsSync(join(stateDir, "levels.json"))).toBe(true)
  })

  it("tells the state of the levels of the machine", () => {
    const packageDir = installedPlugin()
    const cacheDir = mkdtempSync(join(tmpdir(), "flow-browsers-"))
    mkdirSync(join(cacheDir, "chromium-1260"))

    const states = stateOfLevels({ packageDir, cacheDir })
    expect(states.map((state) => state.key)).toEqual([
      "packageDependencies",
      "browsers",
      "browserLibraries",
    ])
    expect(states[0]?.installed).toBe(false)
    expect(states[1]?.installed).toBe(true)
  })
})

describe("the setup of the machine and the levels", () => {
  it("takes the dependencies with it and names what it did", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-setup-levels-"))
    const packageDir = installedPlugin()
    const cacheDir = mkdtempSync(join(tmpdir(), "flow-browsers-"))
    const { runner, calls } = recordingRunner({
      "npm ci": { ok: true },
      [PLAYWRIGHT_INSTALL_COMMAND]: { ok: true },
      [PLAYWRIGHT_WITH_DEPS_COMMAND]: { ok: true },
      "openssl version": { ok: true, output: "OpenSSL 3.0.13" },
    })

    const report = await runMachineSetup(
      {
        domain: "local.test",
        dnsIp: "127.0.0.1",
        projectsRoot: join(directory, "projects"),
      },
      {
        configPath: join(directory, "flow.json"),
        stateDir: join(directory, "state"),
        runner,
        packageDir,
        browsersCacheDir: cacheDir,
        uid: 0,
        consent: {
          writeConfig: true,
          installPackageDependencies: true,
          installBrowsers: true,
          installBrowserLibraries: true,
        },
      },
    )

    // The npm dependencies of the installed copy are installed.
    expect(calls.map((call) => call.command)).toContain("npm ci")
    // The browsers of the e2e tests are installed in the cache of the
    // machine.
    expect(calls.map((call) => call.command)).toContain(PLAYWRIGHT_INSTALL_COMMAND)
    // And their system libraries come with the command of the vendor.
    expect(calls.map((call) => call.command)).toContain(PLAYWRIGHT_WITH_DEPS_COMMAND)

    const dependencies = report.done.find((entry) => entry.action === "the npm dependencies of the plugin")
    expect(dependencies?.detail).toContain(packageDir)
    const browsers = report.done.find((entry) => entry.action === "the browsers of the e2e tests")
    expect(browsers?.detail).toContain(cacheDir)
    const libraries = report.done.find((entry) => entry.action === "the system libraries of the browsers")
    expect(libraries).toBeTruthy()
  })

  it("names what it could not do", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-setup-levels-"))
    const packageDir = installedPlugin()
    const cacheDir = mkdtempSync(join(tmpdir(), "flow-browsers-"))
    const { runner } = recordingRunner({ "openssl version": { ok: true, output: "OpenSSL 3.0.13" } })

    const report = await runMachineSetup(
      {
        domain: "local.test",
        dnsIp: "127.0.0.1",
        projectsRoot: join(directory, "projects"),
      },
      {
        configPath: join(directory, "flow.json"),
        stateDir: join(directory, "state"),
        runner,
        packageDir,
        browsersCacheDir: cacheDir,
        // The wizard does not run as the root user.
        uid: 1000,
        consent: {
          writeConfig: true,
          installPackageDependencies: true,
          installBrowsers: true,
          installBrowserLibraries: true,
        },
      },
    )

    const libraries = report.failed.find((entry) => entry.action === "the system libraries of the browsers")
    expect(libraries).toBeTruthy()
    expect(libraries?.detail).toContain("root user")
    expect(libraries?.detail).toContain(PLAYWRIGHT_WITH_DEPS_COMMAND)
  })

  it("keeps the levels that the human did not confirm", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-setup-levels-"))
    const packageDir = installedPlugin()
    const cacheDir = mkdtempSync(join(tmpdir(), "flow-browsers-"))
    const { runner, calls } = recordingRunner()

    const report = await runMachineSetup(
      {
        domain: "local.test",
        dnsIp: "127.0.0.1",
        projectsRoot: join(directory, "projects"),
      },
      {
        configPath: join(directory, "flow.json"),
        stateDir: join(directory, "state"),
        runner,
        packageDir,
        browsersCacheDir: cacheDir,
        uid: 0,
        consent: { writeConfig: true },
      },
    )

    // Nothing was installed: the human did not confirm a single level.
    expect(calls.map((call) => call.command)).not.toContain("npm ci")
    expect(calls.map((call) => call.command)).not.toContain(PLAYWRIGHT_INSTALL_COMMAND)
    const skipped = report.skipped.filter((entry) =>
      entry.action.startsWith("the npm dependencies") ||
      entry.action.startsWith("the browsers") ||
      entry.action.startsWith("the system libraries"),
    )
    expect(skipped.length).toBe(3)
  })
})
