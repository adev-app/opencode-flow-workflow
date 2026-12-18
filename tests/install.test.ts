import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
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
 * in it. The curl of the tests is a stub that answers with an archive of the
 * package, for the machine that has no git.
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

/**
 * The stub of curl: it answers with the archive of the package.
 *
 * The machine that cannot fetch the archive answers with an error, and the
 * installer has to stop with a plain message. The official script of Node
 * comes from the same command: the stub answers with a script that puts a
 * runtime of the test in the folder of the tools of the machine.
 */
const CURL_STUB = `#!/bin/sh
# The stub of curl for the tests of the installer.
printf 'curl %s\\n' "$*" >> "$FLOW_INSTALL_LOG"
url=""
target=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) target="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  *nodejs.org/install.sh*)
    # The script of Node: it puts a runtime of the test in the folder of the
    # tools of the machine.
    cat <<'NODE'
#!/bin/sh
mkdir -p "$FLOW_INSTALL_NODE_BIN"
cat > "$FLOW_INSTALL_NODE_BIN/node" <<'STUB'
#!/bin/sh
printf 'node %s\\n' "$*" >> "$FLOW_INSTALL_LOG"
if [ "$1" = "--version" ]; then printf 'v22.6.0\\n'; fi
exit 0
STUB
chmod 755 "$FLOW_INSTALL_NODE_BIN/node"
NODE
    exit 0
    ;;
esac
if [ -n "\${FLOW_INSTALL_ARCHIVE_FAILS:-}" ]; then
  echo "curl: (7) Failed to connect to the machine" >&2
  exit 7
fi
if [ -n "$target" ]; then
  cp "$FLOW_INSTALL_ARCHIVE" "$target"
fi
exit 0
`

/**
 * The stub of bun: the wizard of the test is not the real one.
 *
 * The stub installs git, the way the wizard does when the human says yes,
 * and it records what it was asked.
 */
const BUN_STUB = `#!/bin/sh
# The stub of bun for the tests of the installer.
printf 'bun %s\\n' "$*" >> "$FLOW_INSTALL_LOG"
if [ -n "\${FLOW_INSTALL_GIT_TEMPLATE:-}" ]; then
  cp "$FLOW_INSTALL_GIT_TEMPLATE" "$FLOW_INSTALL_GIT_STUB"
  chmod 755 "$FLOW_INSTALL_GIT_STUB"
fi
exit 0
`

/** The stub of deno: the wizard of the test is not the real one. */
const DENO_STUB = `#!/bin/sh
# The stub of deno for the tests of the installer.
printf 'deno %s\\n' "$*" >> "$FLOW_INSTALL_LOG"
exit 0
`

/**
 * The stub of node: the plugin of the test is not the real one.
 *
 * The stub says that it is a node that understands TypeScript, and it
 * records what it was asked.
 */
const NODE_STUB = `#!/bin/sh
# The stub of node for the tests of the installer.
printf 'node %s\\n' "$*" >> "$FLOW_INSTALL_LOG"
if [ "$1" = "--version" ]; then printf 'v22.6.0\\n'; fi
exit 0
`

/**
 * The stub of id: the machine of the test is the root user.
 *
 * The user id decides whether the official script of Node may run, and the
 * test does not depend on the user that runs it: the machine of the test is
 * the root user, and the machine that is not the root user says so.
 */
const ID_STUB = `#!/bin/sh
# The stub of id for the tests of the installer.
printf '%s\\n' "\${FLOW_INSTALL_UID:-0}"
exit 0
`

/** The folders of the system where the tools of the machine live. */
const SYSTEM_FOLDERS = [
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
]

type Machine = {
  /** The folder of the machine. */
  dir: string
  /** True when the clone of the stub of git always fails. */
  gitFails: boolean
  /** True when the machine has no git at all. */
  withoutGit: boolean
  /** True when the archive of the package cannot be fetched. */
  archiveFails: boolean
  /** True when the machine has the stub of bun. */
  bun: boolean
  /** True when the machine has the stub of deno. */
  deno: boolean
  /** True when the machine has the stub of node. */
  node: boolean
  /** True when the machine has no runtime at all. */
  withoutRuntime: boolean
  /** True when the machine is not the root user. */
  notRoot: boolean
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
function machineWith(
  options: {
    token?: string
    gitFails?: boolean
    withoutGit?: boolean
    archiveFails?: boolean
    bun?: boolean
    deno?: boolean
    node?: boolean
    withoutRuntime?: boolean
    notRoot?: boolean
  } = {},
): Machine {
  const dir = mkdtempSync(join(tmpdir(), "flow-machine-"))
  machines.push(dir)
  const bin = join(dir, "bin")
  mkdirSync(bin, { recursive: true })
  if (!options.withoutGit) {
    const git = join(bin, "git")
    writeFileSync(git, GIT_STUB)
    chmodSync(git, 0o755)
  }
  if (options.withoutGit || options.withoutRuntime) {
    const curl = join(bin, "curl")
    writeFileSync(curl, CURL_STUB)
    chmodSync(curl, 0o755)
  }
  if (options.bun) {
    const bun = join(bin, "bun")
    writeFileSync(bun, BUN_STUB)
    chmodSync(bun, 0o755)
  }
  if (options.deno) {
    const deno = join(bin, "deno")
    writeFileSync(deno, DENO_STUB)
    chmodSync(deno, 0o755)
  }
  if (options.node) {
    const node = join(bin, "node")
    writeFileSync(node, NODE_STUB)
    chmodSync(node, 0o755)
  }
  // A machine without a runtime has no npx either: npx runs tsx, and tsx is
  // a runtime for the TypeScript of the plugin.
  if (!options.withoutRuntime) {
    const npx = join(bin, "npx")
    writeFileSync(npx, NPX_STUB)
    chmodSync(npx, 0o755)
  }
  // The user id of the machine of the test: the root user, so that the
  // official script of Node may run. The machine that is not the root user
  // says so, and the test does not depend on the user that runs it.
  const id = join(bin, "id")
  writeFileSync(id, ID_STUB)
  chmodSync(id, 0o755)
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
    withoutGit: options.withoutGit === true,
    archiveFails: options.archiveFails === true,
    bun: options.bun === true,
    deno: options.deno === true,
    node: options.node === true,
    withoutRuntime: options.withoutRuntime === true,
    notRoot: options.notRoot === true,
    bin,
    hostsPath,
    log: join(dir, "git.log"),
    tokenLog: join(dir, "token.log"),
    marker: join(dir, "marker.log"),
  }
}

/** The tools of the machine, without the ones that are not wanted. */
function toolsWithout(machine: Machine, unwanted: string[]): string {
  const folder = join(machine.dir, "tools")
  mkdirSync(folder, { recursive: true })
  for (const directory of SYSTEM_FOLDERS) {
    if (!existsSync(directory)) continue
    for (const entry of readdirSync(directory)) {
      if (unwanted.includes(entry)) continue
      if (unwanted.some((name) => name.endsWith("*") && entry.startsWith(name.slice(0, -1)))) {
        continue
      }
      const link = join(folder, entry)
      if (existsSync(link)) continue
      try {
        symlinkSync(join(directory, entry), link)
      } catch {
        // The tool of the machine is not there for this test.
      }
    }
  }
  return folder
}

/**
 * The tools of the machine, without git.
 *
 * The machine of the test has no git: the installer must not find it. The
 * folder holds every tool of the machine, except git.
 */
function toolsWithoutGit(machine: Machine): string {
  return toolsWithout(machine, ["git", "git-*"])
}

/**
 * The tools of the machine, without any runtime of TypeScript.
 *
 * The machine of the test has no node, no bun, no deno and no npx: the
 * installer must ask the human before it installs Node.
 */
function toolsWithoutRuntime(machine: Machine): string {
  return toolsWithout(machine, [
    "git",
    "git-*",
    "node",
    "nodejs",
    "npm",
    "npx",
    "bun",
    "deno",
    "tsx",
    "corepack",
  ])
}

/**
 * The package as an archive.
 *
 * The archive of GitHub holds the package in a folder of its own: the
 * installer of the test is one level deeper.
 */
async function archiveOf(machine: Machine): Promise<string> {
  const root = join(machine.dir, "package")
  const folder = join(root, "opencode-flow-workflow-main")
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    join(folder, "install.sh"),
    `#!/usr/bin/env bash
# The installer of the test: it records that it ran.
printf 'installer %s\\n' "$*" >> "$FLOW_INSTALL_MARKER"
`,
  )
  chmodSync(join(folder, "install.sh"), 0o755)
  const archive = join(machine.dir, "package.tar.gz")
  // The tar of the machine may not know the gzip: the plain tar is the
  // second try, and the installer reads both.
  const created = await runCommand({
    command:
      `tar -czf ${JSON.stringify(archive)} -C ${JSON.stringify(root)} opencode-flow-workflow-main` +
      ` || tar -cf ${JSON.stringify(archive)} -C ${JSON.stringify(root)} opencode-flow-workflow-main`,
    cwd: machine.dir,
    timeoutMs: 60_000,
  })
  if (!created.ok) {
    throw new Error(`The archive of the test could not be created: ${created.output}`)
  }
  return archive
}

/** The environment of the installer, with the stubs. */
function environment(machine: Machine, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${machine.bin}:${process.env.PATH ?? ""}`,
    HOME: machine.dir,
    FLOW_INSTALL_LOG: machine.log,
    FLOW_INSTALL_TOKEN_LOG: machine.tokenLog,
    FLOW_INSTALL_MARKER: machine.marker,
    // The folder where the script of Node puts the runtime of the test.
    FLOW_INSTALL_NODE_BIN: machine.bin,
    ...(machine.gitFails ? { FLOW_INSTALL_GIT_FAILS: "always" } : {}),
    ...(machine.archiveFails ? { FLOW_INSTALL_ARCHIVE_FAILS: "always" } : {}),
    // The user id of the machine of the test.
    FLOW_INSTALL_UID: machine.notRoot ? "1000" : "0",
    ...extra,
  }
}

/** What the stubs of the machine recorded. */
function logOf(machine: Machine): string {
  if (!existsSync(machine.log)) return ""
  return readFileSync(machine.log, "utf8")
}

/** Is this command on the machine that runs the tests? */
function hasCommand(name: string): boolean {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    if (!directory) continue
    const path = join(directory, name)
    if (!existsSync(path)) continue
    try {
      statSync(path)
      return true
    } catch {
      // The command is not there.
    }
  }
  return false
}

/** Does this process have a terminal of its own? */
function hasTerminal(): boolean {
  try {
    const handle = openSync("/dev/tty", "r")
    closeSync(handle)
    return true
  } catch {
    return false
  }
}

/**
 * The command that runs the installer with a terminal.
 *
 * The question of the installer comes from the terminal of the human. The
 * test gives the answer through a terminal when the machine has `script`
 * (util-linux), and through the environment variable of the installer when it
 * has not.
 */
function installerWithTerminal(answer: string): { command: string; env: Record<string, string> } {
  if (hasCommand("script")) {
    return {
      command: `printf '${answer}\\n' | script -qec "bash install.sh --without-shadcn" /dev/null`,
      env: {},
    }
  }
  return { command: "bash install.sh --without-shadcn", env: { FLOW_INSTALL_NODE: answer } }
}

/**
 * The command that runs the installer without a terminal.
 *
 * The installer runs in a session of its own when the machine has `setsid`
 * (util-linux), so that the terminal of the test is not the terminal of the
 * installer. Without it the answer of the installer is empty, which is the
 * same thing as a machine without a terminal.
 */
function installerWithoutTerminal(): { command: string; env: Record<string, string> } {
  if (hasCommand("setsid")) {
    return { command: "setsid bash install.sh --without-shadcn", env: {} }
  }
  return { command: "bash install.sh --without-shadcn", env: { FLOW_INSTALL_NODE: "no" } }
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

  it("installs the package from an archive on a machine without git", async () => {
    const machine = machineWith({ withoutGit: true })
    const archive = await archiveOf(machine)
    const script = scriptAlone(machine)

    const result = await runCommand({
      command: `printf '' | bash ${JSON.stringify(script)}`,
      cwd: machine.dir,
      env: environment(machine, {
        FLOW_REPOSITORY_URL: REPOSITORY,
        FLOW_ARCHIVE_URL: "https://github.com/adev-app/opencode-flow-workflow/archive/refs/heads/main.tar.gz",
        FLOW_INSTALL_ARCHIVE: archive,
        PATH: `${machine.bin}:${toolsWithoutGit(machine)}`,
      }),
      timeoutMs: 60_000,
    })

    expect(result.ok).toBe(true)
    // The machine has no git: the package comes from an archive over HTTPS.
    expect(result.output).toContain("The machine has no git")
    expect(result.output).toContain("archive/refs/heads/main.tar.gz")
    // The shell error of a missing git is not printed.
    expect(result.output).not.toContain("git: command not found")
    // The installation ran from the archive, and the wizard started.
    expect(readFileSync(machine.marker, "utf8")).toContain("installer --wizard")
  })

  it("stops with a plain message when the package cannot be fetched at all", async () => {
    const machine = machineWith({ withoutGit: true, archiveFails: true })
    const script = scriptAlone(machine)

    const result = await runCommand({
      command: `printf '' | bash ${JSON.stringify(script)}`,
      cwd: machine.dir,
      env: environment(machine, {
        FLOW_REPOSITORY_URL: REPOSITORY,
        FLOW_ARCHIVE_URL: "https://github.com/adev-app/opencode-flow-workflow/archive/refs/heads/main.tar.gz",
        PATH: `${machine.bin}:${toolsWithoutGit(machine)}`,
      }),
      timeoutMs: 60_000,
    })

    expect(result.ok).toBe(false)
    // The message names git and the command of the distribution.
    expect(result.output).toContain("git")
    expect(result.output).toMatch(/(apt install|dnf install|apk add|zypper install|pacman -S) git/)
    // And no shell error is printed.
    expect(result.output).not.toContain("command not found")
    // The installation did not run.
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

  it("sets safe.directory after the wizard, also when the wizard installed git", async () => {
    const machine = machineWith({ withoutGit: true, bun: true })
    const config = join(machine.dir, "config")
    // The stub of bun installs git, the way the wizard does when the human
    // says yes.
    const template = join(machine.dir, "git-template")
    writeFileSync(template, GIT_STUB)
    chmodSync(template, 0o755)

    const result = await runCommand({
      command: `bash install.sh --wizard`,
      cwd: process.cwd(),
      env: environment(machine, {
        OPENCODE_CONFIG_DIR: config,
        FLOW_INSTALL_GIT_TEMPLATE: template,
        FLOW_INSTALL_GIT_STUB: join(machine.bin, "git"),
        PATH: `${machine.bin}:${toolsWithoutGit(machine)}`,
      }),
      timeoutMs: 120_000,
    })

    expect(result.ok).toBe(true)
    const log = readFileSync(machine.log, "utf8")
    const wizard = log.indexOf("wizard-cli.ts")
    const setting = log.indexOf("git config --system --replace-all safe.directory")
    // The wizard ran, and the setting of git came after it.
    expect(wizard).toBeGreaterThanOrEqual(0)
    expect(setting).toBeGreaterThan(wizard)
  })
})

describe("the runtime of the plugin", () => {
  it("merges the configuration with bun and starts the wizard with it", async () => {
    const machine = machineWith({ bun: true })
    const config = join(machine.dir, "config")

    const result = await runCommand({
      command: "bash install.sh --wizard --without-shadcn",
      cwd: process.cwd(),
      env: environment(machine, { OPENCODE_CONFIG_DIR: config }),
      timeoutMs: 120_000,
    })

    expect(result.ok).toBe(true)
    expect(result.output).toContain("The plugin runs with bun.")
    const log = logOf(machine)
    // The merge of the configuration runs with bun.
    expect(log).toMatch(/bun run .*merge-config\.ts/)
    // And the wizard runs with it too.
    expect(log).toMatch(/bun run .*wizard-cli\.ts/)
  })

  it("merges the configuration with deno and starts the wizard with it", async () => {
    const machine = machineWith({ deno: true })
    const config = join(machine.dir, "config")

    const result = await runCommand({
      command: "bash install.sh --wizard --without-shadcn",
      cwd: process.cwd(),
      env: environment(machine, { OPENCODE_CONFIG_DIR: config }),
      timeoutMs: 120_000,
    })

    expect(result.ok).toBe(true)
    expect(result.output).toContain("The plugin runs with deno.")
    const log = logOf(machine)
    // The merge of the configuration runs with deno.
    expect(log).toMatch(/deno run .*merge-config\.ts/)
    // And the wizard runs with it too.
    expect(log).toMatch(/deno run .*wizard-cli\.ts/)
    // The wizard needs the addresses of the machine (sys) and the name
    // resolution of the machine (net): deno asks for both.
    expect(log).toMatch(/deno run .*--allow-sys/)
    expect(log).toMatch(/deno run .*--allow-net/)
  })

  it("merges the configuration with the node of the machine", async () => {
    const machine = machineWith({ node: true })
    const config = join(machine.dir, "config")

    const result = await runCommand({
      command: "bash install.sh --without-shadcn",
      cwd: process.cwd(),
      env: environment(machine, { OPENCODE_CONFIG_DIR: config }),
      timeoutMs: 120_000,
    })

    expect(result.ok).toBe(true)
    expect(result.output).toContain("The plugin runs with node.")
    const log = logOf(machine)
    expect(log).toMatch(/node .*merge-config\.ts/)
  })

  it("asks on the terminal and installs Node when the human says yes", async () => {
    const machine = machineWith({ withoutRuntime: true })
    const config = join(machine.dir, "config")
    const asked = installerWithTerminal("yes")

    const result = await runCommand({
      command: asked.command,
      cwd: process.cwd(),
      env: environment(machine, {
        OPENCODE_CONFIG_DIR: config,
        PATH: `${machine.bin}:${toolsWithoutRuntime(machine)}`,
        ...asked.env,
      }),
      timeoutMs: 120_000,
    })

    // The question is asked, and the answer of the human is used.
    expect(result.output).toContain("May Node be installed with the official script of Node?")
    const log = logOf(machine)
    // The official script of Node ran.
    expect(log).toContain("curl -fsSL https://nodejs.org/install.sh")
    // The result is reported, and the installation goes on.
    expect(result.output).toContain("Node was installed.")
    expect(result.output).toContain("The plugin runs with node.")
    // The merge of the configuration runs with the node that was installed.
    expect(log).toMatch(/node .*merge-config\.ts/)
  })

  it("stops with a plain message when the human says no", async () => {
    const machine = machineWith({ withoutRuntime: true })
    const config = join(machine.dir, "config")
    const asked = installerWithTerminal("no")

    const result = await runCommand({
      command: asked.command,
      cwd: process.cwd(),
      env: environment(machine, {
        OPENCODE_CONFIG_DIR: config,
        PATH: `${machine.bin}:${toolsWithoutRuntime(machine)}`,
        ...asked.env,
      }),
      timeoutMs: 120_000,
    })

    expect(result.ok).toBe(false)
    expect(result.output).toContain("May Node be installed with the official script of Node?")
    // The message says what the machine cannot do, and it names the command.
    expect(result.output).toContain(
      "the configuration of OpenCode cannot be merged and the guided setup cannot run",
    )
    expect(result.output).toContain("curl -fsSL https://nodejs.org/install.sh | bash -s -- --lts")
    // The official script of Node did not run.
    const log = logOf(machine)
    expect(log).not.toContain("nodejs.org/install.sh")
  })

  it("stops with a plain message when the machine has no terminal to ask", async () => {
    const machine = machineWith({ withoutRuntime: true })
    const config = join(machine.dir, "config")
    const asked = installerWithoutTerminal()

    const result = await runCommand({
      command: asked.command,
      cwd: process.cwd(),
      env: environment(machine, {
        OPENCODE_CONFIG_DIR: config,
        PATH: `${machine.bin}:${toolsWithoutRuntime(machine)}`,
        ...asked.env,
      }),
      timeoutMs: 120_000,
    })

    expect(result.ok).toBe(false)
    // The message says what the machine cannot do, and it names the command.
    expect(result.output).toContain(
      "the configuration of OpenCode cannot be merged and the guided setup cannot run",
    )
    expect(result.output).toContain("curl -fsSL https://nodejs.org/install.sh | bash -s -- --lts")
    // Nothing was installed.
    expect(existsSync(join(config, "plugins"))).toBe(false)
  })

  it("never calls sudo when it installs Node", async () => {
    const machine = machineWith({ withoutRuntime: true, notRoot: true })
    const config = join(machine.dir, "config")
    const asked = installerWithTerminal("yes")

    const result = await runCommand({
      command: asked.command,
      cwd: process.cwd(),
      env: environment(machine, {
        OPENCODE_CONFIG_DIR: config,
        PATH: `${machine.bin}:${toolsWithoutRuntime(machine)}`,
        ...asked.env,
      }),
      timeoutMs: 120_000,
    })

    expect(result.ok).toBe(false)
    // The reason and the command of the human are named.
    expect(result.output).toContain(
      "the official script of Node installs into /usr/local and needs the root user",
    )
    expect(result.output).toContain("sudo curl -fsSL https://nodejs.org/install.sh")
    // The official script of Node did not run.
    const log = logOf(machine)
    expect(log).not.toContain("nodejs.org/install.sh")
  })

  it("never runs sudo in the installer", () => {
    const installer = readFileSync(new URL("../install.sh", import.meta.url), "utf8")
    const runs = installer
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("sudo") && !line.startsWith("#") && !line.startsWith("say "))

    // The word is only in a message of the installer, never in a command.
    expect(runs).toEqual([])
  })
})
