import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { asRecord, readJsonFile } from "./config.ts"
import {
  detectDistribution,
  packageInstallCommand,
  packageManagerInstallCommand,
  type Distribution,
} from "./distribution.ts"
import { runShell, type CommandRunner } from "./runner.ts"

/**
 * The requirements of a fresh machine.
 *
 * The wizard checks them before it asks anything, so that the human hears
 * about a missing tool before the questions of the setup. A missing tool is a
 * question and not an error: the machine keeps working with what it has.
 *
 * The wizard installs git, openssl and curl with the package manager of the
 * distribution, after the human has said yes. Docker, Node and OpenCode keep
 * the installation of their vendor.
 */

/** The things that the machine needs. */
export type RequirementKey = "git" | "openssl" | "curl" | "docker" | "typescript" | "opencode" | "root"

/** The keys of the requirements, in the order in which they are checked. */
export const REQUIREMENT_KEYS: RequirementKey[] = [
  "git",
  "openssl",
  "curl",
  "docker",
  "typescript",
  "opencode",
  "root",
]

/** The name of every requirement in the report of the wizard. */
export const REQUIREMENT_ACTIONS: Record<RequirementKey, string> = {
  git: "requirement git",
  openssl: "requirement openssl",
  curl: "requirement curl",
  docker: "requirement docker",
  typescript: "requirement typescript runtime",
  opencode: "requirement opencode",
  root: "requirement root user",
}

/** The commands that check the requirements of the machine. */
export const REQUIREMENT_COMMANDS = {
  git: "git --version",
  openssl: "openssl version",
  curl: "curl --version",
  docker: "docker --version",
  bun: "bun --version",
  node: "node --version",
  deno: "deno --version",
  npx: "npx --version",
  opencode: "opencode --version",
  opencodeLocal: '"$HOME/.opencode/bin/opencode" --version',
} as const

/** The official installation of Docker. */
export const DOCKER_INSTALL_COMMAND =
  "curl -fsSL https://get.docker.com -o /tmp/get-docker.sh && sh /tmp/get-docker.sh"

/** The official script of Node. */
export const NODE_INSTALL_COMMAND =
  "curl -fsSL https://nodejs.org/install.sh | bash -s -- --lts"

/** The official installer of OpenCode. */
export const OPENCODE_INSTALL_COMMAND = "curl -fsSL https://opencode.ai/install | bash"

/** The command that says the version of the OpenCode that is on the PATH. */
export const OPENCODE_VERSION_COMMAND = REQUIREMENT_COMMANDS.opencode

/**
 * The version command of the OpenCode that the installer of OpenCode puts
 * into `~/.opencode/bin`.
 *
 * The binary of OpenCode does not always sit on the PATH of a non-interactive
 * shell, so the check looks at both places.
 */
export const OPENCODE_LOCAL_VERSION_COMMAND = REQUIREMENT_COMMANDS.opencodeLocal

/** The npm package of OpenCode, whose latest version the registry of npm names. */
export const OPENCODE_NPM_PACKAGE = "opencode-ai"

/** The command that asks the registry of npm for the latest version of OpenCode. */
export const OPENCODE_LATEST_COMMAND = `curl -fsSL https://registry.npmjs.org/${OPENCODE_NPM_PACKAGE}/latest`

/**
 * The version of Node that understands TypeScript without a flag.
 *
 * The wizard itself is a program of TypeScript, so the machine needs a
 * runtime that runs it.
 */
const NODE_TYPESCRIPT_MAJOR = 22
const NODE_TYPESCRIPT_MINOR = 6

/** The version of Node that understands TypeScript without a flag. */
export const NODE_TYPESCRIPT_VERSION = `${NODE_TYPESCRIPT_MAJOR}.${NODE_TYPESCRIPT_MINOR}`

/**
 * How the wizard may get a missing thing.
 *
 * `vendor` means the installation of the vendor of the thing, `distribution`
 * means the package manager of the distribution, and `none` means that the
 * thing cannot be installed at all.
 */
export type RequirementInstall = "vendor" | "distribution" | "none"

/**
 * The tools that the wizard installs with the package manager of the
 * distribution.
 *
 * They are the tools that every distribution has in its own packages, and
 * that the wizard may ask for one by one.
 */
export type DistributionTool = "git" | "openssl" | "curl"

/**
 * The command that says the version of every tool of the distribution.
 *
 * The wizard reads it after the installation, to know that the machine finds
 * the tool now.
 */
export const DISTRIBUTION_VERSION_COMMANDS: Record<DistributionTool, string> = {
  git: REQUIREMENT_COMMANDS.git,
  openssl: REQUIREMENT_COMMANDS.openssl,
  curl: REQUIREMENT_COMMANDS.curl,
}

/** What the machine has, or does not have, of one requirement. */
export type RequirementCheck = {
  /** The key of the requirement. */
  key: RequirementKey
  /** The name of the thing, in plain language. */
  name: string
  /** What the machine needs it for. */
  purpose: string
  /** True when the machine has it. */
  present: boolean
  /**
   * True when the thing is there but older than the latest published version.
   *
   * Only the requirements that know their latest version set it. Such a thing
   * gets the same question as a missing one, because the wizard updates it
   * with the same installation of its vendor.
   */
  outdated?: boolean
  /** What the machine says about it. */
  detail: string
  /** The question the wizard asks when the thing is missing. */
  question: string
  /** How the wizard may get the thing. */
  install: RequirementInstall
  /** The command that installs it. */
  installCommand?: string
  /** The steps the human does by hand, when the wizard may not do them. */
  manualSteps: string[]
}

/** The answer of the human to one question of the requirements. */
export type RequirementAnswer = {
  /** The answer of the human. */
  answer: "yes" | "no"
  /** The day of the answer, in ISO 8601. */
  at: string
}

/** The file of the state directory that holds the answers of the human. */
export const REQUIREMENTS_FILE = "requirements.json"

/** The first line of the output of a command. */
async function versionOf(
  runner: CommandRunner,
  command: string,
): Promise<{ ok: boolean; detail: string }> {
  const result = await runner(command, { timeoutMs: 30_000 })
  const first = result.output.trim().split("\n")[0] ?? ""
  if (!result.ok) return { ok: false, detail: first || `${command} is not on this machine` }
  return { ok: true, detail: first }
}

/**
 * The user id of the machine.
 *
 * The command of the machine says who runs the wizard: the tests give a
 * runner of their own, so that the questions do not depend on the machine
 * that runs them. A machine that cannot say it is a machine of the user of
 * the process.
 */
export async function machineUserId(runner: CommandRunner = runShell): Promise<number> {
  const result = await runner("id -u", { timeoutMs: 30_000 })
  if (result.ok) {
    const uid = Number.parseInt(result.output.trim(), 10)
    if (Number.isInteger(uid) && uid >= 0) return uid
  }
  return process.getuid?.() ?? 0
}

/** Does this version of Node understand TypeScript without a flag? */
export function nodeUnderstandsTypescript(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major > NODE_TYPESCRIPT_MAJOR) return true
  return major === NODE_TYPESCRIPT_MAJOR && minor >= NODE_TYPESCRIPT_MINOR
}

/**
 * The version of OpenCode, from an output like "opencode v2.6.1".
 *
 * The binary of OpenCode prints a "v" in front of the version, and the
 * registry of npm prints none: both are read the same way, as a
 * major.minor.patch version.
 */
export function parseOpencodeVersion(output: string): string | undefined {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(output.trim())
  if (!match?.[1] || !match[2] || !match[3]) return undefined
  return `${match[1]}.${match[2]}.${match[3]}`
}

/**
 * Compare two major.minor.patch versions.
 *
 * The parts are compared as numbers, so that 2.10.0 is newer than 2.9.0.
 * It returns a negative number when the first one is older, 0 when they are
 * the same, and a positive one when the first one is newer.
 */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10))
  const right = b.split(".").map((part) => Number.parseInt(part, 10))
  for (let i = 0; i < 3; i++) {
    const first = Number.isInteger(left[i]) ? left[i]! : 0
    const second = Number.isInteger(right[i]) ? right[i]! : 0
    if (first !== second) return first < second ? -1 : 1
  }
  return 0
}

/**
 * The version of OpenCode that the machine has.
 *
 * The check looks on the PATH first, and then at
 * `~/.opencode/bin/opencode`, because the installer of OpenCode puts the
 * binary there and a non-interactive shell does not always have that folder
 * on its PATH.
 */
export async function opencodeVersion(
  runner: CommandRunner = runShell,
): Promise<{ ok: boolean; version?: string; detail: string }> {
  const onPath = await versionOf(runner, OPENCODE_VERSION_COMMAND)
  const found = onPath.ok ? onPath : await versionOf(runner, OPENCODE_LOCAL_VERSION_COMMAND)
  if (!found.ok) return { ok: false, detail: "opencode is not on this machine" }
  const version = parseOpencodeVersion(found.detail)
  if (version) return { ok: true, version, detail: `opencode ${version}` }
  // The binary answers, but not with a version that can be read: the machine
  // has it all the same, and the wizard does not reinstall over it.
  return { ok: true, detail: found.detail }
}

/**
 * The latest version of OpenCode, from the registry of npm.
 *
 * The check never fails: a registry that does not answer leaves the latest
 * version unknown, and the wizard keeps the version that the machine has.
 */
export async function latestOpencodeVersion(
  runner: CommandRunner = runShell,
): Promise<{ ok: boolean; version?: string; detail: string }> {
  let manifest: unknown
  try {
    const result = await runner(OPENCODE_LATEST_COMMAND, { timeoutMs: 30_000 })
    if (!result.ok) return { ok: false, detail: "the latest version is unknown" }
    manifest = JSON.parse(result.output) as unknown
  } catch {
    return { ok: false, detail: "the latest version is unknown" }
  }
  const version = asRecord(manifest).version
  const parsed = typeof version === "string" ? parseOpencodeVersion(version) : undefined
  if (!parsed) return { ok: false, detail: "the latest version is unknown" }
  return { ok: true, version: parsed, detail: `the latest version is ${parsed}` }
}

/**
 * The runtime of the machine that understands TypeScript.
 *
 * Bun, Node 22.6 or newer, Deno, or npx with tsx. The wizard runs under one
 * of them, so the machine has one of them.
 */
async function typescriptRuntime(
  runner: CommandRunner,
): Promise<{ ok: boolean; detail: string }> {
  const notes: string[] = []
  const bun = await versionOf(runner, REQUIREMENT_COMMANDS.bun)
  if (bun.ok) return { ok: true, detail: `bun ${bun.detail}` }

  const node = await versionOf(runner, REQUIREMENT_COMMANDS.node)
  if (node.ok) {
    if (nodeUnderstandsTypescript(node.detail)) return { ok: true, detail: `node ${node.detail}` }
    notes.push(`node ${node.detail} is too old (${NODE_TYPESCRIPT_VERSION} or newer is needed)`)
  }

  const deno = await versionOf(runner, REQUIREMENT_COMMANDS.deno)
  if (deno.ok) return { ok: true, detail: `deno ${deno.detail}` }

  const npx = await versionOf(runner, REQUIREMENT_COMMANDS.npx)
  if (npx.ok) return { ok: true, detail: `npx ${npx.detail}, it runs tsx` }

  notes.push("bun, node, deno and npx are not on this machine")
  return { ok: false, detail: notes.join(", ") }
}

/**
 * The requirements of the machine, one by one.
 *
 * The check never fails: a tool that is missing is a result and not an
 * error. The tests give the runner of their own, so that they never touch
 * the machine they run on.
 */
export async function checkRequirements(
  runner: CommandRunner = runShell,
  options: { uid?: number; distribution?: Distribution } = {},
): Promise<RequirementCheck[]> {
  const distribution = options.distribution ?? detectDistribution()
  const uid = options.uid ?? (await machineUserId(runner))
  const checks: RequirementCheck[] = []

  const git = await versionOf(runner, REQUIREMENT_COMMANDS.git)
  const gitCommand = packageManagerInstallCommand(distribution, "git")
  checks.push({
    key: "git",
    name: "git",
    purpose: "Without it the worktree, the commits and the merge of a flow do not work",
    present: git.ok,
    detail: git.detail,
    question: "May git be installed?",
    // The wizard runs the package manager of the distribution, with the
    // rights it has, after the human has said yes.
    install: "distribution",
    ...(gitCommand ? { installCommand: gitCommand } : {}),
    manualSteps: [`Install it with: ${packageInstallCommand(distribution, "git")}`],
  })

  const openssl = await versionOf(runner, REQUIREMENT_COMMANDS.openssl)
  const opensslCommand = packageManagerInstallCommand(distribution, "openssl")
  checks.push({
    key: "openssl",
    name: "openssl",
    purpose: "Without it the certificate authority of the machine cannot be made",
    present: openssl.ok,
    detail: openssl.detail,
    question: "May openssl be installed?",
    install: "distribution",
    ...(opensslCommand ? { installCommand: opensslCommand } : {}),
    manualSteps: [`Install it with: ${packageInstallCommand(distribution, "openssl")}`],
  })

  const curl = await versionOf(runner, REQUIREMENT_COMMANDS.curl)
  const curlCommand = packageManagerInstallCommand(distribution, "curl")
  checks.push({
    key: "curl",
    name: "curl",
    purpose: "Without it the API of GitHub cannot be asked",
    present: curl.ok,
    detail: curl.detail,
    question: "May curl be installed?",
    install: "distribution",
    ...(curlCommand ? { installCommand: curlCommand } : {}),
    manualSteps: [`Install it with: ${packageInstallCommand(distribution, "curl")}`],
  })

  const docker = await versionOf(runner, REQUIREMENT_COMMANDS.docker)
  checks.push({
    key: "docker",
    name: "Docker",
    purpose: "Without it the previews of the machine cannot be built",
    present: docker.ok,
    detail: docker.detail,
    question: "May Docker be installed with the official installation of Docker?",
    install: "vendor",
    installCommand: DOCKER_INSTALL_COMMAND,
    manualSteps: [],
  })

  const runtime = await typescriptRuntime(runner)
  checks.push({
    key: "typescript",
    name: "a runtime that understands TypeScript",
    purpose: "Without it the wizard cannot run",
    present: runtime.ok,
    detail: runtime.detail,
    question: "May Node be installed with the official script of Node?",
    install: "vendor",
    installCommand: NODE_INSTALL_COMMAND,
    manualSteps: [],
  })

  const opencode = await opencodeVersion(runner)
  const latest = await latestOpencodeVersion(runner)
  const opencodeOutdated =
    opencode.version !== undefined &&
    latest.version !== undefined &&
    compareVersions(opencode.version, latest.version) < 0
  const opencodeDetail =
    opencode.ok || latest.ok ? `${opencode.detail}, ${latest.detail}` : opencode.detail
  checks.push({
    key: "opencode",
    name: "OpenCode",
    purpose: "Without it the plugin has no OpenCode to run in, and the web UI of OpenCode has nothing to serve",
    present: opencode.ok,
    // OpenCode that is there but older than the latest version gets the same
    // question as a missing one, because the wizard updates it with the same
    // installer.
    ...(opencode.ok ? { outdated: opencodeOutdated } : {}),
    detail: opencodeDetail,
    question: "May OpenCode be installed with the official installer?",
    install: "vendor",
    installCommand: OPENCODE_INSTALL_COMMAND,
    // The installer of OpenCode puts the binary into the home folder, so it
    // needs no root user and has no command of the distribution.
    manualSteps: [],
  })

  checks.push({
    key: "root",
    name: "the root user",
    purpose:
      "Without it the trust store of the machine cannot be changed and the ports 80 and 443 cannot be bound",
    present: uid === 0,
    detail: uid === 0 ? "the wizard runs as the root user" : `the wizard runs as the user ${uid}`,
    question: "May the wizard run as the root user?",
    // The root user cannot be installed: the wizard says what it cannot do
    // without it.
    install: "none",
    manualSteps: ["Run the wizard as the root user: sudo bash install.sh --wizard"],
  })

  return checks
}

/**
 * The requirement of the machine that is missing.
 *
 * The name is in plain language, the command of the wizard is with it and the
 * steps of the human are with it too, so that the human knows what to do.
 */
export function describeRequirement(check: RequirementCheck): string {
  if (check.present && check.outdated === true) {
    const update = check.installCommand ? ` Update it with: ${check.installCommand}` : ""
    return `${check.name} is older than the latest version: ${check.detail}. ${check.purpose}.${update}`
  }
  if (check.present) return `${check.name}: ${check.detail}`
  const command = check.installCommand ? ` The wizard can install it with: ${check.installCommand}.` : ""
  const steps = check.manualSteps.length > 0 ? ` ${check.manualSteps.join(" ")}` : ""
  return `${check.name} is missing. ${check.purpose}.${command}${steps}`
}

/**
 * Install a tool with the package manager of the distribution.
 *
 * The command runs with the rights of the wizard: it never calls sudo, and
 * the machine never waits for a password. A machine that is not the root
 * user cannot install a package of the system, and the report says so with
 * the command of the human.
 */
export async function installDistributionTool(
  tool: DistributionTool,
  runner: CommandRunner = runShell,
  options: { distribution?: Distribution } = {},
): Promise<{ ok: boolean; detail: string }> {
  const distribution = options.distribution ?? detectDistribution()
  const command = packageManagerInstallCommand(distribution, tool)
  if (!command) {
    return {
      ok: false,
      detail: `The package manager of the distribution is not known, so ${tool} was not installed. Install it with: ${packageInstallCommand(distribution, tool)}`,
    }
  }
  const result = await runner(command, { timeoutMs: 900_000 })
  if (!result.ok) {
    const reason = result.output.trim() || "the package manager did not answer"
    return { ok: false, detail: `The installation of ${tool} failed: ${reason}` }
  }
  const version = await versionOf(runner, DISTRIBUTION_VERSION_COMMANDS[tool])
  if (!version.ok) {
    return { ok: false, detail: `${tool} was installed, but the machine does not find it yet.` }
  }
  return { ok: true, detail: `${tool} was installed (${version.detail}).` }
}

/**
 * Install Node with the official script of Node.
 *
 * The script of Node installs into `/usr/local`, so it needs the root user.
 * The wizard never runs `sudo` by itself: it tells the human how to do it.
 */
export async function installNodeOfficial(
  runner: CommandRunner = runShell,
  options: { uid?: number } = {},
): Promise<{ ok: boolean; detail: string }> {
  const uid = options.uid ?? process.getuid?.() ?? 0
  if (uid !== 0) {
    return {
      ok: false,
      detail: `The installation of Node needs the root user. Run it by hand: sudo ${NODE_INSTALL_COMMAND}`,
    }
  }
  const result = await runner(NODE_INSTALL_COMMAND, { timeoutMs: 900_000 })
  if (!result.ok) {
    return {
      ok: false,
      detail: `The official script of Node failed: ${result.output.trim()}`,
    }
  }
  const version = await versionOf(runner, REQUIREMENT_COMMANDS.node)
  if (!version.ok) {
    return { ok: false, detail: "Node was installed, but the machine does not find it yet." }
  }
  return { ok: true, detail: `Node was installed (${version.detail}).` }
}

/**
 * Install OpenCode with the official installer of OpenCode.
 *
 * The installer puts the binary into `~/.opencode/bin`, so it needs no root
 * user. The version afterwards comes from the binary that the machine finds,
 * on the PATH or in that folder.
 */
export async function installOpencodeOfficial(
  runner: CommandRunner = runShell,
): Promise<{ ok: boolean; detail: string }> {
  const result = await runner(OPENCODE_INSTALL_COMMAND, { timeoutMs: 900_000 })
  if (!result.ok) {
    return {
      ok: false,
      detail: `The official installer of OpenCode failed: ${result.output.trim()}`,
    }
  }
  const version = await opencodeVersion(runner)
  if (!version.ok) {
    return { ok: false, detail: "OpenCode was installed, but the machine does not find it yet." }
  }
  return { ok: true, detail: `OpenCode was installed (${version.detail}).` }
}

/**
 * The answers of the human to the questions of the requirements.
 *
 * They live in the state directory of the machine, outside of every
 * repository, so that a second run of the wizard does not ask again.
 */
export function readRequirementAnswers(
  stateDir: string,
): Partial<Record<RequirementKey, RequirementAnswer>> {
  const file = asRecord(readJsonFile(join(stateDir, REQUIREMENTS_FILE)))
  const answers = asRecord(file.answers)
  const out: Partial<Record<RequirementKey, RequirementAnswer>> = {}
  for (const key of REQUIREMENT_KEYS) {
    const entry = asRecord(answers[key])
    const answer = entry.answer
    if (answer !== "yes" && answer !== "no") continue
    out[key] = {
      answer,
      at: typeof entry.at === "string" ? entry.at : "",
    }
  }
  return out
}

/** Remember the answer of the human to one question of the requirements. */
export function rememberRequirementAnswer(
  stateDir: string,
  key: RequirementKey,
  answer: "yes" | "no",
  now: Date = new Date(),
): void {
  const path = join(stateDir, REQUIREMENTS_FILE)
  const file = asRecord(readJsonFile(path))
  const answers = asRecord(file.answers)
  answers[key] = { answer, at: now.toISOString() }
  file.answers = answers
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(path, JSON.stringify(file, null, 2) + "\n")
}
