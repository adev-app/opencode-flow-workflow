import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCommand } from "../runner.ts"

/**
 * The tests of the installer.
 *
 * The commands are stubbed: the tests never touch the network and never
 * change the machine they run on. The git of the tests is a stub that
 * records what it was asked and that clones a folder with a small installer
 * in it.
 */

/** The machines of the tests. They go away with the tests. */
const machines: string[] = []

afterEach(() => {
  while (machines.length > 0) {
    const dir = machines.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

/** The repository of the installer. It is a constant of the script. */
const REPOSITORY = "https://github.com/adev-app/opencode-flow-workflow.git"

/** The stub of git. It records the calls and it clones a folder. */
const GIT_STUB = `#!/bin/sh
# The stub of git for the tests of the installer.
printf 'git %s\\n' "$*" >> "$FLOW_INSTALL_LOG"
printf 'askpass=%s\\n' "\${GIT_ASKPASS:-}" >> "$FLOW_INSTALL_LOG"
if [ -n "\${GIT_ASKPASS:-}" ]; then
  printf 'token=%s\\n' "$("$GIT_ASKPASS" 'Password for https://github.com')" >> "$FLOW_INSTALL_TOKEN_LOG"
fi
if [ "\${FLOW_INSTALL_GIT_FAILS:-}" = "always" ]; then
  echo "fatal: the repository is private" >&2
  exit 128
fi
if [ "$1" = "clone" ]; then
  target=""
  for argument in "$@"; do target="$argument"; done
  mkdir -p "$target"
  cat > "$target/install.sh" <<'FAKE'
#!/usr/bin/env bash
# The installer of the test: it records that it ran.
printf 'installer %s\\n' "$*" >> "$FLOW_INSTALL_MARKER"
FAKE
  chmod 700 "$target/install.sh"
fi
exit 0
`

/** The stub of npx: the official shadcn skill is not needed by the tests. */
const NPX_STUB = `#!/bin/sh
exit 0
`

type Machine = {
  /** The folder of the machine. */
  dir: string
  /** True when the clone of the stub of git always fails. */
  gitFails: boolean
  /** The folder of the stubs. */
  bin: string
  /** The file of the GitHub CLI. */
  hostsPath: string
  /** The file where the stub of git records its calls. */
  log: string
  /** The file where the stub of git records the token of the machine. */
  tokenLog: string
  /** The file where the installer of the test records that it ran. */
  marker: string
}

/** A machine with the stubs of the commands. */
function machineWith(options: { token?: string; gitFails?: boolean } = {}): Machine {
  const dir = mkdtempSync(join(tmpdir(), "flow-machine-"))
  machines.push(dir)
  const bin = join(dir, "bin")
  mkdirSync(bin, { recursive: true })
  const git = join(bin, "git")
  writeFileSync(git, GIT_STUB)
  chmodSync(git, 0o755)
  const npx = join(bin, "npx")
  writeFileSync(npx, NPX_STUB)
  chmodSync(npx, 0o755)
  const hostsPath = join(dir, ".config", "gh", "hosts.yml")
  mkdirSync(join(dir, ".config", "gh"), { recursive: true })
  if (options.token) {
    writeFileSync(
      hostsPath,
      `github.com:\n    users:\n        my-user:\n            oauth_token: ${options.token}\n`,
    )
  }
  return {
    dir,
    gitFails: options.gitFails === true,
    bin,
    hostsPath,
    log: join(dir, "git.log"),
    tokenLog: join(dir, "token.log"),
    marker: join(dir, "marker.log"),
  }
}

/** The environment of the installer, with the stubs. */
function environment(machine: Machine, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${machine.bin}:${process.env.PATH ?? ""}`,
    HOME: machine.dir,
    FLOW_INSTALL_LOG: machine.log,
    FLOW_INSTALL_TOKEN_LOG: machine.tokenLog,
    FLOW_INSTALL_MARKER: machine.marker,
    ...(machine.gitFails ? { FLOW_INSTALL_GIT_FAILS: "always" } : {}),
    ...extra,
  }
}

/** The script of the installer, alone in a folder: it runs from a pipe. */
function scriptAlone(machine: Machine): string {
  const folder = join(machine.dir, "pipe")
  mkdirSync(folder, { recursive: true })
  const script = join(folder, "install.sh")
  copyFile("install.sh", script)
  return script
}

/** Copy a file of the repository into a folder. */
function copyFile(source: string, target: string): void {
  writeFileSync(target, readFileSync(new URL(`../${source}`, import.meta.url), "utf8"))
  chmodSync(target, 0o755)
}

/** The files of a folder, with their content. */
function treeOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string, prefix: string) => {
    if (!existsSync(current)) return
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry)
      if (statSync(path).isDirectory()) {
        walk(path, `${prefix}${entry}/`)
        continue
      }
      out[`${prefix}${entry}`] = readFileSync(path, "utf8")
    }
  }
  walk(dir, "")
  return out
}

describe("the installation from a pipe", () => {
  it("clones the repository and installs it from the clone", async () => {
    const machine = machineWith()
    const script = scriptAlone(machine)

    const result = await runCommand({
      command: `printf '' | bash ${JSON.stringify(script)}`,
      cwd: machine.dir,
      env: environment(machine, {
        FLOW_REPOSITORY_URL: REPOSITORY,
      }),
      timeoutMs: 60_000,
    })

    expect(result.output).toContain("The flow workflow is downloaded into")
    const log = readFileSync(machine.log, "utf8")
    // The clone is shallow: the whole history of the repository is not
    // needed to install the package.
    expect(log).toContain(`git clone --depth 1 ${REPOSITORY}`)
    // The installation ran from the clone.
    expect(existsSync(machine.marker)).toBe(true)
    expect(readFileSync(machine.marker, "utf8")).toContain("installer --wizard")
  })

  it("removes the temporary folder when the installation is over", async () => {
    const machine = machineWith()
    const script = scriptAlone(machine)

    await runCommand({
      command: `printf '' | bash ${JSON.stringify(script)}`,
      cwd: machine.dir,
      env: environment(machine, { FLOW_REPOSITORY_URL: REPOSITORY }),
      timeoutMs: 60_000,
    })

    const log = readFileSync(machine.log, "utf8")
    const target = /git clone --depth 1 \S+ (\S+)/.exec(log)?.[1]
    expect(target).toBeTruthy()
    // The folder of the clone is inside the temporary folder, and the
    // temporary folder is gone.
    expect(existsSync(target!)).toBe(false)
  })

  it("uses the token of the machine without putting it in a command line", async () => {
    const machine = machineWith({ token: "ghp_the_token_of_the_machine" })
    const script = scriptAlone(machine)

    await runCommand({
      command: `printf '' | bash ${JSON.stringify(script)}`,
      cwd: machine.dir,
      env: environment(machine, { FLOW_REPOSITORY_URL: REPOSITORY }),
      timeoutMs: 60_000,
    })

    const log = readFileSync(machine.log, "utf8")
    // The token is never in the command line of git.
    expect(log).not.toContain("ghp_the_token_of_the_machine")
    // Git reads it through the helper of the machine.
    expect(log).toMatch(/askpass=\S+/)
    expect(readFileSync(machine.tokenLog, "utf8")).toContain("ghp_the_token_of_the_machine")
  })

  it("asks for a token when the machine has none", async () => {
    const machine = machineWith()
    const script = scriptAlone(machine)

    const result = await runCommand({
      command: `printf 'ghp_the_asked_token\\n' | bash ${JSON.stringify(script)}`,
      cwd: machine.dir,
      env: environment(machine, { FLOW_REPOSITORY_URL: REPOSITORY }),
      timeoutMs: 60_000,
    })

    expect(result.output).toContain("The machine has no GitHub token.")
    // The token that the human gave is used for the clone.
    expect(readFileSync(machine.tokenLog, "utf8")).toContain("ghp_the_asked_token")
    // And it never appears in a command line.
    expect(readFileSync(machine.log, "utf8")).not.toContain("ghp_the_asked_token")
    // The installation ran.
    expect(existsSync(machine.marker)).toBe(true)
  })

  it("stops when the repository cannot be cloned at all", async () => {
    const machine = machineWith({ gitFails: true })
    const script = scriptAlone(machine)

    const result = await runCommand({
      command: `printf '\\n' | bash ${JSON.stringify(script)}`,
      cwd: machine.dir,
      env: environment(machine, { FLOW_REPOSITORY_URL: REPOSITORY }),
      timeoutMs: 60_000,
    })

    expect(result.ok).toBe(false)
    expect(result.output).toContain("The repository could not be cloned")
    expect(existsSync(machine.marker)).toBe(false)
  })

  it("does not set the machine up when the human says no", async () => {
    const machine = machineWith()
    const script = scriptAlone(machine)

    await runCommand({
      command: `printf '' | bash ${JSON.stringify(script)} --no-wizard`,
      cwd: machine.dir,
      env: environment(machine, { FLOW_REPOSITORY_URL: REPOSITORY }),
      timeoutMs: 60_000,
    })

    expect(readFileSync(machine.marker, "utf8")).toContain("installer --no-wizard")
  })
})

describe("the installation of the package", () => {
  it("changes nothing when it runs a second time", async () => {
    const machine = machineWith()
    const config = join(machine.dir, "config")

    const run = () =>
      runCommand({
        command: `bash install.sh`,
        cwd: process.cwd(),
        env: environment(machine, {
          OPENCODE_CONFIG_DIR: config,
          FLOW_REPOSITORY_URL: REPOSITORY,
        }),
        timeoutMs: 120_000,
      })

    const first = await run()
    expect(first.output).toContain("The flow workflow is installed into")
    const before = treeOf(config)
    expect(Object.keys(before).length).toBeGreaterThan(0)
    expect(before["plugins/flow/package.json"]).toBeTruthy()
    expect(before["plugins/flow/install.sh"]).toBeTruthy()
    expect(before["agents/implementer.md"]).toBeTruthy()

    const second = await run()
    expect(second.ok).toBe(true)
    // The second run keeps every file that is already there.
    expect(second.output).toContain("kept")
    expect(treeOf(config)).toEqual(before)
  })
})
