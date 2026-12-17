import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { asRecord, readJsonFile } from "./config.ts"
import { detectDistribution, packageInstallCommand, type Distribution } from "./distribution.ts"
import { runShell, type CommandRunner } from "./runner.ts"

/**
 * The requirements of a fresh machine.
 *
 * The wizard checks them before it asks anything, so that the human hears
 * about a missing tool before the questions of the setup. A missing tool is a
 * question and not an error: the machine keeps working with what it has.
 *
 * The wizard installs a tool with the installation of its vendor, and never
 * with the package manager of the distribution. The command of the
 * distribution is printed for the human instead.
 */

/** The things that the machine needs. */
export type RequirementKey = "git" | "openssl" | "curl" | "docker" | "typescript" | "root"

/** The keys of the requirements, in the order in which they are checked. */
export const REQUIREMENT_KEYS: RequirementKey[] = [
  "git",
  "openssl",
  "curl",
  "docker",
  "typescript",
  "root",
]

/** The name of every requirement in the report of the wizard. */
export const REQUIREMENT_ACTIONS: Record<RequirementKey, string> = {
  git: "requirement git",
  openssl: "requirement openssl",
  curl: "requirement curl",
  docker: "requirement docker",
  typescript: "requirement typescript runtime",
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
} as const

/** The official installation of Docker. */
export const DOCKER_INSTALL_COMMAND =
  "curl -fsSL https://get.docker.com -o /tmp/get-docker.sh && sh /tmp/get-docker.sh"

/** The official script of Node. */
export const NODE_INSTALL_COMMAND =
  "curl -fsSL https://nodejs.org/install.sh | bash -s -- --lts"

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
 * `vendor` means the installation of the vendor of the thing, `manual` means
 * that only the package manager of the distribution has it, and `none` means
 * that the thing cannot be installed at all.
 */
export type RequirementInstall = "vendor" | "manual" | "none"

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
  const gitCommand = packageInstallCommand(distribution, "git")
  checks.push({
    key: "git",
    name: "git",
    purpose: "Without it the worktree, the commits and the merge of a flow do not work",
    present: git.ok,
    detail: git.detail,
    question: "May git be installed?",
    // The wizard never runs the package manager of the distribution: it
    // prints the command for the human instead.
    install: "manual",
    installCommand: gitCommand,
    manualSteps: [gitCommand],
  })

  const openssl = await versionOf(runner, REQUIREMENT_COMMANDS.openssl)
  const opensslCommand = packageInstallCommand(distribution, "openssl")
  checks.push({
    key: "openssl",
    name: "openssl",
    purpose: "Without it the certificate authority of the machine cannot be made",
    present: openssl.ok,
    detail: openssl.detail,
    question: "May openssl be installed?",
    install: "manual",
    installCommand: opensslCommand,
    manualSteps: [opensslCommand],
  })

  const curl = await versionOf(runner, REQUIREMENT_COMMANDS.curl)
  const curlCommand = packageInstallCommand(distribution, "curl")
  checks.push({
    key: "curl",
    name: "curl",
    purpose: "Without it the API of GitHub cannot be asked",
    present: curl.ok,
    detail: curl.detail,
    question: "May curl be installed?",
    install: "manual",
    installCommand: curlCommand,
    manualSteps: [curlCommand],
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
 * The name is in plain language and the command that installs it is with it,
 * so that the human knows what to do.
 */
export function describeRequirement(check: RequirementCheck): string {
  if (check.present) return `${check.name}: ${check.detail}`
  const command = check.installCommand ? ` Install it with: ${check.installCommand}` : ""
  const steps = check.installCommand ? "" : ` ${check.manualSteps.join(" ")}`
  return `${check.name} is missing. ${check.purpose}.${command}${steps}`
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
