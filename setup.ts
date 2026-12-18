import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { ensureCertificateAuthority, installTrustedCertificate } from "./ca.ts"
import { FLOW_STATE_DIR, GLOBAL_CONFIG_PATH, asRecord, readJsonFile, requiredCategoriesOfAnswer } from "./config.ts"
import { checkLocalDns } from "./dns.ts"
import { INSTALLATION_LEVELS, installLevel, type LevelKey } from "./levels.ts"
import { DOCKER_INSTALL_COMMAND } from "./requirements.ts"
import { runShell, shellQuote, type CommandRunner } from "./runner.ts"
import type { SetupConfig, SetupOutcome, SetupQuestion, SetupReport } from "./types.ts"
import { readWebServerCredentials, webUiRouteOf } from "./webui.ts"

/**
 * The setup of the machine.
 *
 * It asks for the local domain, the DNS server and the folder of the
 * projects, it writes the answers into the configuration of the machine, it
 * creates the certificate authority and it makes sure that Docker is there.
 *
 * The setup never overwrites a setting that the human has already made, and a
 * second run with the same answers changes nothing.
 */

/** The result of the validation of one answer. */
export type Validation<T> = { ok: true; value: T } | { ok: false; reason: string }

/** The answers of the setup. Every key is optional. */
export type SetupAnswers = Partial<SetupConfig>

/** What the setup may do without asking again. */
export type SetupConsent = {
  /** Write the answers into the configuration of the machine. */
  writeConfig?: boolean
  /** Put the certificate of the machine into the trust store of the machine. */
  installTrustStore?: boolean
  /** Install Docker with the official installation of Docker. */
  installDocker?: boolean
  /** Start the daemon of Docker and enable it. */
  startDocker?: boolean
  /** Install the npm dependencies of the installed copy of the plugin. */
  installPackageDependencies?: boolean
  /** Install the browsers of the e2e tests in the cache of the machine. */
  installBrowsers?: boolean
  /** Install the system libraries of the browsers. It needs the root user. */
  installBrowserLibraries?: boolean
}

export type SetupOptions = {
  /** The file of the machine. It is never replaced, only merged into. */
  configPath?: string
  /** The state directory of the machine. */
  stateDir?: string
  runner?: CommandRunner
  consent?: SetupConsent
  /** The installed copy of the plugin. Its dependencies come with it. */
  packageDir?: string
  /** The cache of the browsers of Playwright, for the whole machine. */
  browsersCacheDir?: string
  /**
   * The user that runs the setup.
   *
   * The tests give it, so that the steps that need the root user are the
   * same on every machine that runs them.
   */
  uid?: number
  /** Ask the human when a step of the setup needs a confirmation. */
  confirm?: (request: { action: keyof SetupConsent; question: string }) => Promise<boolean>
  /**
   * The keys that the human asked to change.
   *
   * A key that is not named here is never overwritten, even when an answer
   * for it comes in.
   */
  overwrite?: string[]
  /**
   * The keys that the human asked to remove.
   *
   * The settings of the web UI of OpenCode go away when the human says
   * that the web UI is not served.
   */
  remove?: string[]
  /** The function that asks the DNS server. The tests replace it. */
  resolveDns?: (server: string, name: string) => Promise<string[]>
  /** The addresses of the machine. They are found when they are not given. */
  machineIps?: string[]
}

/** The questions of the setup, in the order in which they are asked. */
export const SETUP_QUESTIONS: SetupQuestion[] = [
  {
    key: "domain",
    question: "The local domain of the machine",
    example: "local.test",
    required: true,
  },
  {
    key: "dnsIp",
    question: "The IP of the local DNS server that resolves the domain",
    example: "127.0.0.1",
    required: true,
  },
  {
    key: "projectsRoot",
    question: "The folder that holds the projects of the machine",
    example: "/home/you/projects",
    required: true,
  },
  {
    key: "httpsPort",
    question: "The port of the HTTPS proxy",
    example: "443",
    required: false,
  },
  {
    key: "httpPort",
    question: "The port of the HTTP proxy",
    example: "80",
    required: false,
  },
  {
    key: "proxyPassword",
    question: "The password of the proxy (an empty answer means no password)",
    example: "",
    required: false,
  },
]

/** The questions that the setup has to ask when they are not answered yet. */
export function missingSetupQuestions(setup: SetupConfig): SetupQuestion[] {
  return SETUP_QUESTIONS.filter((question) => {
    if (!question.required) return false
    const value = setup[question.key]
    return typeof value !== "string" || !value.trim()
  })
}

/** The domain of the development previews. It is `dev.<domain>` by default. */
export function devDomainOf(domain: string, configured?: string): string {
  const value = configured?.trim()
  if (value) return value.toLowerCase()
  return `dev.${domain.toLowerCase()}`
}

/** The name of the Docker network of the previews. */
export const DEFAULT_DOCKER_NETWORK = "flow-preview"

/** The name of the folder of the certificate authority. */
export const CA_DIR = "ca"

// ---------------------------------------------------------------- validation

/** A hostname of the machine: at least two parts, letters, digits and hyphens. */
function validateHostname(input: string, label: string, example: string): Validation<string> {
  const value = input.trim().toLowerCase()
  if (!value) {
    return { ok: false, reason: `The ${label} is empty. It looks like ${example}.` }
  }
  if (value.length > 253) {
    return { ok: false, reason: `The ${label} is longer than 253 characters.` }
  }
  const parts = value.split(".")
  if (parts.length < 2) {
    return { ok: false, reason: `The ${label} needs at least two parts, for example ${example}.` }
  }
  for (const part of parts) {
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(part)) {
      return {
        ok: false,
        reason: `The part "${part}" may only hold letters, digits and hyphens, and it may not start or end with a hyphen.`,
      }
    }
    if (part.length > 63) {
      return { ok: false, reason: `The part "${part}" is longer than 63 characters.` }
    }
  }
  return { ok: true, value }
}

/** A domain of the machine: at least two parts, letters, digits and hyphens. */
export function validateDomain(input: string): Validation<string> {
  return validateHostname(input, "domain", "local.test")
}

/** A host of the machine, for example `opencode.local.test`. */
export function validateHost(input: string): Validation<string> {
  return validateHostname(input, "host", "opencode.local.test")
}

/**
 * The user name of the web UI.
 *
 * The credentials of Basic Auth are separated by a colon, so the user name
 * may not hold one.
 */
export function validateUserName(input: string): Validation<string> {
  const value = input.trim()
  if (!value) {
    return { ok: false, reason: "The user name is empty." }
  }
  if (value.length > 64) {
    return { ok: false, reason: "The user name is longer than 64 characters." }
  }
  if (value.includes(":")) {
    return {
      ok: false,
      reason:
        "The user name may not hold a colon: the user name and the password of Basic Auth are separated by one.",
    }
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, reason: "The user name may not hold a control character." }
  }
  return { ok: true, value }
}

/** The address of the web server of the machine: an IP address or a host name. */
export function validateAddress(input: string): Validation<string> {
  const value = input.trim()
  if (!value) {
    return {
      ok: false,
      reason: "The address of the web server is empty. It looks like 10.10.10.27.",
    }
  }
  if (isIPv4(value) || isIPv6(value)) return { ok: true, value }
  if (!/^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(value)) {
    return {
      ok: false,
      reason:
        "The address of the web server needs to be an IP address or a host name, for example 10.10.10.27.",
    }
  }
  if (value.split(".").some((part) => !part)) {
    return {
      ok: false,
      reason:
        "The address of the web server needs to be an IP address or a host name, for example 10.10.10.27.",
    }
  }
  return { ok: true, value }
}

/** An IPv4 address. */
export function isIPv4(value: string): boolean {
  const parts = value.split(".")
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** An IPv6 address, with or without the shortened form. */
export function isIPv6(value: string): boolean {
  if (!value.includes(":")) return false
  const halves = value.split("::")
  if (halves.length > 2) return false
  const head = halves[0] ?? ""
  const tail = halves.length === 2 ? (halves[1] ?? "") : ""
  const headParts = head === "" ? [] : head.split(":")
  const tailParts = tail === "" ? [] : tail.split(":")
  const parts = [...headParts, ...tailParts]
  if (parts.length === 0) return halves.length === 2
  let count = 0
  for (const [index, part] of parts.entries()) {
    if (part === "") return false
    if (part.includes(".")) {
      if (index !== parts.length - 1 || !isIPv4(part)) return false
      count += 2
      continue
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return false
    count += 1
  }
  return halves.length === 2 ? count <= 8 : count === 8
}

/** The IP of the local DNS server: an IPv4 or an IPv6 address. */
export function validateDnsIp(input: string): Validation<string> {
  const value = input.trim()
  if (!value) {
    return { ok: false, reason: "The IP of the DNS server is empty. It looks like 127.0.0.1." }
  }
  if (!isIPv4(value) && !isIPv6(value)) {
    return {
      ok: false,
      reason: "The DNS server needs an IP address, for example 127.0.0.1 or fd00::1.",
    }
  }
  return { ok: true, value }
}

/** `~/projects` becomes `/home/you/projects`. */
export function expandHome(path: string): string {
  const value = path.trim()
  if (value === "~") return homedir()
  if (value.startsWith("~/")) return join(homedir(), value.slice(2))
  return value
}

/** The folder of the projects: an absolute path that can be written to. */
export function validateProjectsRoot(input: string): Validation<string> {
  const value = expandHome(input)
  if (!value) {
    return { ok: false, reason: "The folder of the projects is empty. It looks like /home/you/projects." }
  }
  if (!isAbsolute(value)) {
    return {
      ok: false,
      reason: "The folder of the projects must be an absolute path, for example /home/you/projects.",
    }
  }
  // The folder itself may not exist yet, but the folder that holds it has to
  // be writable, otherwise it can never be created.
  let existing = value
  while (!existsSync(existing)) {
    const parent = dirname(existing)
    if (parent === existing) break
    existing = parent
  }
  try {
    accessSync(existing, constants.W_OK)
  } catch {
    return {
      ok: false,
      reason: `The folder ${existing} cannot be written to, so the projects cannot live in ${value}.`,
    }
  }
  return { ok: true, value }
}

/** Can the folder be created? The folder itself may not be there yet. */
export function canCreateDirectory(path: string): boolean {
  let existing = path
  while (!existsSync(existing)) {
    const parent = dirname(existing)
    if (parent === existing) break
    existing = parent
  }
  try {
    accessSync(existing, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The folder that the wizard proposes for the projects.
 *
 * `/srv/projects` is the folder of a machine that holds the projects of
 * several people, and `~/projects` is the folder of the machine of one
 * human. The proposal is only a default: the answer of the human wins.
 */
export function proposeProjectsRoot(
  options: { current?: string; home?: string; canCreate?: (path: string) => boolean } = {},
): string {
  const current = options.current?.trim()
  if (current) return current
  const shared = "/srv/projects"
  const canCreate = options.canCreate ?? canCreateDirectory
  if (canCreate(shared)) return shared
  return join(options.home ?? homedir(), "projects")
}

/** A port of the proxy: a number between 1 and 65535. */
export function validatePort(input: string | number): Validation<number> {
  const text = typeof input === "number" ? String(input) : input.trim()
  if (!text) {
    return { ok: false, reason: "The port is empty. It looks like 443." }
  }
  if (!/^\d+$/.test(text)) {
    return { ok: false, reason: "A port is a number, for example 443." }
  }
  const value = Number(text)
  if (value < 1 || value > 65535) {
    return { ok: false, reason: "A port is between 1 and 65535." }
  }
  return { ok: true, value }
}

/**
 * The password of the proxy. An empty answer means that there is none.
 *
 * The label is the name of the secret, so that the reason names the one
 * that was asked for.
 */
export function validatePassword(input: string, label = "The password of the proxy"): Validation<string> {
  const value = input
  if (!value.trim()) {
    return { ok: true, value: "" }
  }
  if (value.trim().length < 8) {
    return {
      ok: false,
      reason: `${label} needs at least 8 characters.`,
    }
  }
  return { ok: true, value }
}

/**
 * The answers of the setup, checked one by one.
 *
 * An answer that is not accepted comes back as a question with the reason,
 * so that the wizard can ask it again.
 */
export function validateAnswers(raw: Record<string, unknown>): {
  values: SetupAnswers
  questions: SetupQuestion[]
} {
  const values: SetupAnswers = {}
  const questions: SetupQuestion[] = []

  const question = (key: keyof SetupConfig): SetupQuestion => {
    const found = SETUP_QUESTIONS.find((entry) => entry.key === key)
    if (found) return found
    return { key, question: String(key), example: "", required: false }
  }

  const text = (key: keyof SetupConfig): string | undefined => {
    const value = raw[key]
    if (value === undefined || value === null) return undefined
    if (typeof value === "string") return value
    if (typeof value === "number" || typeof value === "boolean") return String(value)
    return undefined
  }

  const domain = text("domain")
  if (domain !== undefined) {
    const result = validateDomain(domain)
    if (result.ok) values.domain = result.value
    else questions.push({ ...question("domain"), reason: result.reason })
  }

  const devDomain = text("devDomain")
  if (devDomain !== undefined && devDomain.trim()) {
    const result = validateDomain(devDomain)
    if (result.ok) values.devDomain = result.value
    else questions.push({ ...question("devDomain"), reason: result.reason })
  }

  const dnsIp = text("dnsIp")
  if (dnsIp !== undefined) {
    const result = validateDnsIp(dnsIp)
    if (result.ok) values.dnsIp = result.value
    else questions.push({ ...question("dnsIp"), reason: result.reason })
  }

  const projectsRoot = text("projectsRoot")
  if (projectsRoot !== undefined) {
    const result = validateProjectsRoot(projectsRoot)
    if (result.ok) values.projectsRoot = result.value
    else questions.push({ ...question("projectsRoot"), reason: result.reason })
  }

  for (const key of ["httpsPort", "httpPort", "fallbackHttpsPort", "fallbackHttpPort"] as const) {
    const value = text(key)
    if (value === undefined) continue
    const result = validatePort(value)
    if (result.ok) values[key] = result.value
    else questions.push({ ...question(key), reason: result.reason })
  }

  const proxyPassword = raw.proxyPassword
  if (proxyPassword !== undefined && proxyPassword !== null) {
    const value = typeof proxyPassword === "string" ? proxyPassword : String(proxyPassword)
    const result = validatePassword(value)
    if (result.ok) {
      if (result.value) values.proxyPassword = result.value
    } else {
      questions.push({ ...question("proxyPassword"), reason: result.reason })
    }
  }

  const dockerNetwork = text("dockerNetwork")
  if (dockerNetwork !== undefined && dockerNetwork.trim()) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(dockerNetwork.trim())) {
      questions.push({
        ...question("dockerNetwork"),
        reason: "The name of the Docker network may only hold letters, digits, dots, hyphens and underscores.",
      })
    } else {
      values.dockerNetwork = dockerNetwork.trim()
    }
  }

  // The web UI of OpenCode. It is a service of the machine, not a preview.
  const webUiHost = text("webUiHost")
  if (webUiHost !== undefined && webUiHost.trim()) {
    const result = validateHost(webUiHost)
    if (result.ok) values.webUiHost = result.value
    else questions.push({ ...question("webUiHost"), reason: result.reason })
  }

  const webUiUser = text("webUiUser")
  if (webUiUser !== undefined && webUiUser.trim()) {
    const result = validateUserName(webUiUser)
    if (result.ok) values.webUiUser = result.value
    else questions.push({ ...question("webUiUser"), reason: result.reason })
  }

  const webUiPassword = raw.webUiPassword
  if (webUiPassword !== undefined && webUiPassword !== null) {
    const value = typeof webUiPassword === "string" ? webUiPassword : String(webUiPassword)
    const result = validatePassword(value, "The password of the web UI of OpenCode")
    if (result.ok) {
      if (result.value) values.webUiPassword = result.value
    } else {
      questions.push({ ...question("webUiPassword"), reason: result.reason })
    }
  }

  const webUiAddress = text("webUiAddress")
  if (webUiAddress !== undefined && webUiAddress.trim()) {
    const result = validateAddress(webUiAddress)
    if (result.ok) values.webUiAddress = result.value
    else questions.push({ ...question("webUiAddress"), reason: result.reason })
  }

  const webUiPort = text("webUiPort")
  if (webUiPort !== undefined && webUiPort.trim()) {
    const result = validatePort(webUiPort)
    if (result.ok) values.webUiPort = result.value
    else questions.push({ ...question("webUiPort"), reason: result.reason })
  }

  // The account and the organization of GitHub. The token itself never comes
  // through the configuration: it lives in the file of the GitHub CLI.
  for (const key of ["githubAccount", "githubOrganization"] as const) {
    const value = text(key)
    if (value === undefined) continue
    const name = value.trim()
    if (!name) continue
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      questions.push({
        ...question(key),
        reason: `The name of GitHub may only hold letters, digits, dots, hyphens and underscores. "${name}" cannot be one.`,
      })
      continue
    }
    values[key] = name
  }

  // The categories of the tests that every project of the machine has. The
  // names come from the outside, so they are checked before they are used.
  // The rule is the rule of the tool `flow_setup`: what the tool accepts,
  // the setup accepts too. An empty list is a choice: the rule of the
  // categories is off.
  const requiredCategories = raw.requiredTestCategories
  if (requiredCategories !== undefined && requiredCategories !== null) {
    const answer = requiredCategoriesOfAnswer(requiredCategories)
    if (answer.ok) {
      values.requiredTestCategories = answer.value
    } else {
      questions.push({
        ...question("requiredTestCategories"),
        reason: answer.reason,
      })
    }
  }

  return { values, questions }
}

// -------------------------------------------------------------- the settings

export type SetupMerge = {
  /** The new content of the file of the machine. */
  file: Record<string, unknown>
  /** The settings of the machine after the merge. */
  setup: SetupConfig
  /** The keys that the merge added. */
  changed: string[]
  /** The keys that the human had already set and that stay as they are. */
  kept: string[]
  /** The keys that the human asked to remove. */
  removed: string[]
}

/**
 * Merge the answers of the setup into the file of the machine.
 *
 * A key that the human has already set is never overwritten, a key that the
 * plugin does not know stays untouched, and the file stays valid JSON.
 *
 * A key that is named in `overwrite` is the one the human asked to change.
 * The answer still has to be different, so that a setup that runs twice with
 * the same answers changes nothing.
 *
 * A key that is named in `remove` goes away: the human asked for it to be
 * gone, for example the settings of the web UI when it is not served.
 */
export function mergeSetupAnswers(
  file: unknown,
  answers: SetupAnswers,
  options: { overwrite?: string[]; remove?: string[] } = {},
): SetupMerge {
  const base = { ...asRecord(file) }
  const existing = { ...asRecord(base.setup) }
  const setup: Record<string, unknown> = { ...existing }
  const changed: string[] = []
  const kept: string[] = []
  const removed: string[] = []
  const overwrite = new Set(options.overwrite ?? [])

  for (const [key, value] of Object.entries(answers)) {
    if (value === undefined) continue
    const current = existing[key]
    if (current !== undefined && current !== null) {
      const same = JSON.stringify(current) === JSON.stringify(value)
      if (same || !overwrite.has(key)) {
        kept.push(key)
        continue
      }
    }
    setup[key] = value
    changed.push(key)
  }

  // A key that the human asked to take away goes away, whatever the answers
  // say: the human said that it is not there any more.
  for (const key of options.remove ?? []) {
    if (!(key in setup)) continue
    delete setup[key]
    removed.push(key)
    const keptIndex = kept.indexOf(key)
    if (keptIndex !== -1) kept.splice(keptIndex, 1)
  }

  base.setup = setup
  return {
    file: base,
    setup: setup as SetupConfig,
    changed,
    kept,
    removed,
  }
}

/**
 * Write the file of the machine.
 *
 * The old file is kept as a backup, and the new file replaces it in one
 * step, so that a reader never sees half of it.
 *
 * A file that holds a password keeps the mode 0600: the password of the
 * proxy and the password of the web UI of OpenCode are secrets of the
 * machine.
 */
export function writeMachineConfig(
  path: string,
  file: Record<string, unknown>,
): { backup?: string; mode: number } {
  const existingMode = existsSync(path) ? statSync(path).mode & 0o777 : undefined
  const setup = asRecord(file.setup)
  const hasPassword =
    typeof setup.proxyPassword === "string" || typeof setup.webUiPassword === "string"
  const mode = hasPassword ? 0o600 : (existingMode ?? 0o644)
  mkdirSync(dirname(path), { recursive: true })
  let backup: string | undefined
  if (existsSync(path)) {
    backup = `${path}.backup`
    copyFileSync(path, backup)
  }
  const temporary = `${path}.tmp-${process.pid}`
  writeFileSync(temporary, JSON.stringify(file, null, 2) + "\n", { mode })
  renameSync(temporary, path)
  chmodSync(path, mode)
  return { ...(backup ? { backup } : {}), mode }
}

// ------------------------------------------------------------------- Docker

export type DockerState = {
  installed: boolean
  running: boolean
  version?: string
  detail: string
}

/** The official installation of Docker. */
export { DOCKER_INSTALL_COMMAND } from "./requirements.ts"

/** Is Docker on the machine, and does its daemon answer? */
export async function detectDocker(runner: CommandRunner = runShell): Promise<DockerState> {
  const version = await runner("docker --version", { timeoutMs: 30_000 })
  if (!version.ok) {
    return {
      installed: false,
      running: false,
      detail: "Docker is not on this machine.",
    }
  }
  const info = await runner("docker info", { timeoutMs: 60_000 })
  const text = version.output.trim()
  if (!info.ok) {
    return {
      installed: true,
      running: false,
      ...(text ? { version: text } : {}),
      detail: `Docker is installed (${text}), but its daemon does not answer: ${info.output.trim()}`,
    }
  }
  return {
    installed: true,
    running: true,
    ...(text ? { version: text } : {}),
    detail: `Docker is installed and running (${text}).`,
  }
}

/** Start the daemon of Docker and enable it, with systemd or with the service command. */
export async function startDockerDaemon(
  runner: CommandRunner = runShell,
): Promise<{ ok: boolean; detail: string }> {
  const systemd = await runner("systemctl enable --now docker", { timeoutMs: 180_000 })
  if (systemd.ok) {
    const info = await runner("docker info", { timeoutMs: 60_000 })
    if (info.ok) {
      return {
        ok: true,
        detail: "The daemon of Docker was started with systemd and enabled for every boot.",
      }
    }
    return {
      ok: false,
      detail: `The daemon of Docker was started, but it does not answer yet: ${info.output.trim()}`,
    }
  }
  const service = await runner("service docker start", { timeoutMs: 180_000 })
  if (service.ok) {
    const info = await runner("docker info", { timeoutMs: 60_000 })
    if (info.ok) {
      return { ok: true, detail: "The daemon of Docker was started with the service command." }
    }
    return {
      ok: false,
      detail: `The daemon of Docker was started, but it does not answer yet: ${info.output.trim()}`,
    }
  }
  return {
    ok: false,
    detail:
      "The daemon of Docker could not be started. Start it by hand with: sudo systemctl enable --now docker",
  }
}

/** Install Docker with the official installation of Docker. */
export async function installDockerOfficial(
  runner: CommandRunner = runShell,
  options: { uid?: number } = {},
): Promise<{ ok: boolean; detail: string }> {
  const uid = options.uid ?? process.getuid?.() ?? 0
  if (uid !== 0) {
    return {
      ok: false,
      detail: `The installation of Docker needs the root user. Run it by hand: sudo ${DOCKER_INSTALL_COMMAND}`,
    }
  }
  const result = await runner(DOCKER_INSTALL_COMMAND, { timeoutMs: 900_000 })
  if (!result.ok) {
    return {
      ok: false,
      detail: `The official installation of Docker failed: ${result.output.trim()}`,
    }
  }
  const state = await detectDocker(runner)
  return { ok: state.running, detail: state.detail }
}

/** The Docker network of the previews. It is created when it is missing. */
export async function ensureDockerNetwork(
  network: string,
  runner: CommandRunner = runShell,
): Promise<{ ok: boolean; created: boolean; detail: string }> {
  const inspect = await runner(`docker network inspect ${shellQuote(network)}`, { timeoutMs: 60_000 })
  if (inspect.ok) {
    return {
      ok: true,
      created: false,
      detail: `The Docker network ${network} is already there.`,
    }
  }
  const create = await runner(`docker network create ${shellQuote(network)}`, { timeoutMs: 120_000 })
  if (!create.ok) {
    return {
      ok: false,
      created: false,
      detail: `The Docker network ${network} could not be created: ${create.output.trim()}`,
    }
  }
  return { ok: true, created: true, detail: `The Docker network ${network} was created.` }
}

/** The first DNS server of the machine, when it can be read. */
export function detectDnsServer(): string | undefined {
  try {
    const raw = readFileSync("/etc/resolv.conf", "utf8")
    for (const line of raw.split("\n")) {
      const match = /^\s*nameserver\s+(\S+)/.exec(line)
      if (match?.[1]) return match[1]
    }
  } catch {
    // The file of the resolver is not readable. The wizard asks the human.
  }
  return undefined
}

// -------------------------------------------------------------------- report

/** The steps of the setup that need a confirmation of the human. */
export const CONSENT_QUESTIONS: Record<keyof SetupConsent, string> = {
  writeConfig: "May the answers be written into the configuration of the machine?",
  installTrustStore:
    "May the certificate of the machine be added to the trust store of the machine? It changes a file of the system.",
  installDocker:
    "May Docker be installed with the official installation of Docker? It needs the network and the root user.",
  startDocker: "May the daemon of Docker be started and enabled?",
  installPackageDependencies: "May the npm dependencies of the plugin be installed?",
  installBrowsers: "May the browsers of the e2e tests be installed?",
  installBrowserLibraries:
    "May the system libraries of the browsers be installed? It needs the root user.",
}

/**
 * The consent that every level of the installation needs.
 *
 * The levels are asked for on their own, and every one of them has a
 * question of its own.
 */
export const LEVEL_CONSENTS: Record<LevelKey, keyof SetupConsent> = {
  packageDependencies: "installPackageDependencies",
  browsers: "installBrowsers",
  browserLibraries: "installBrowserLibraries",
}

function outcome(action: string, ok: boolean, detail: string): SetupOutcome {
  return { action, ok, detail }
}

/**
 * What the setup did with the web UI of OpenCode.
 *
 * The web UI is a route of the proxy and not a preview: no container, no
 * image and no build. The proxy asks for the user name and the password of
 * the web UI before it forwards anything to the web server of the machine.
 */
export function webUiOutcomes(
  setup: SetupConfig,
  domain: string,
  removed: string[] = [],
): { done: SetupOutcome[]; skipped: SetupOutcome[] } {
  const route = webUiRouteOf(setup, domain)
  if (!route) {
    if (removed.some((key) => key.startsWith("webUi"))) {
      return {
        done: [
          outcome(
            "web UI",
            true,
            "The web UI of OpenCode is not served any more. Its settings were removed from the configuration of the machine.",
          ),
        ],
        skipped: [],
      }
    }
    return {
      done: [],
      skipped: [
        outcome(
          "web UI",
          true,
          "The web UI of OpenCode is not served. There is no password for it in the configuration of the machine.",
        ),
      ],
    }
  }
  const credentials = readWebServerCredentials(route.envPath)
  return {
    done: [
      outcome(
        "web UI",
        true,
        [
          `The web UI of OpenCode is served under ${route.host}.`,
          `The proxy asks for the user name and the password of the web UI before it forwards anything to the web server of the machine (${route.address}:${route.port}).`,
          credentials
            ? "The proxy replaces the credentials of the browser with the ones of the web server, so that the browser is asked once and not twice."
            : `The file ${route.envPath} could not be read: the web server of the machine asks the browser for its own login.`,
        ].join(" "),
      ),
    ],
    skipped: [],
  }
}

/** The report of the setup, in words for the human. */
export function formatSetupReport(report: SetupReport): string {
  const lines: string[] = []
  if (report.done.length > 0) {
    lines.push("What was done:")
    for (const entry of report.done) lines.push(`  - ${entry.action}: ${entry.detail}`)
  }
  if (report.skipped.length > 0) {
    lines.push("What was kept as it is:")
    for (const entry of report.skipped) lines.push(`  - ${entry.action}: ${entry.detail}`)
  }
  if (report.warnings.length > 0) {
    lines.push("What should be looked at:")
    for (const entry of report.warnings) lines.push(`  - ${entry.action}: ${entry.detail}`)
  }
  if (report.failed.length > 0) {
    lines.push("What could not be done:")
    for (const entry of report.failed) lines.push(`  - ${entry.action}: ${entry.detail}`)
  }
  if (report.questions.length > 0) {
    lines.push("What is still missing:")
    for (const question of report.questions) {
      lines.push(`  - ${question.question}${question.reason ? ` (${question.reason})` : ""}`)
    }
  }
  if (lines.length === 0) lines.push("The machine is already set up. Nothing changed.")
  return lines.join("\n")
}

/**
 * The whole setup of the machine.
 *
 * It reports what it did, what it skipped and what it could not do. A second
 * run with the same answers changes nothing.
 */
export async function runMachineSetup(
  answers: SetupAnswers,
  options: SetupOptions = {},
): Promise<SetupReport> {
  const runner = options.runner ?? runShell
  const configPath = options.configPath ?? GLOBAL_CONFIG_PATH
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const report: SetupReport = {
    done: [],
    skipped: [],
    failed: [],
    warnings: [],
    questions: [],
    setup: {},
  }

  const allowed = async (action: keyof SetupConsent): Promise<boolean> => {
    const preset = options.consent?.[action]
    if (preset !== undefined) return preset
    if (!options.confirm) return false
    try {
      return await options.confirm({ action, question: CONSENT_QUESTIONS[action] })
    } catch {
      // A question that cannot be asked is a question that is not confirmed.
      return false
    }
  }

  // 1. The answers, checked one by one.
  const validation = validateAnswers(answers as Record<string, unknown>)
  report.questions = validation.questions
  if (validation.questions.length > 0) {
    for (const question of validation.questions) {
      report.failed.push(
        outcome(
          question.key,
          false,
          question.reason ?? `The answer for ${question.key} was not accepted.`,
        ),
      )
    }
    return report
  }

  // 2. The settings of the machine, merged into the file of the machine.
  const file = readJsonFile(configPath)
  const merge = mergeSetupAnswers(file, validation.values, {
    ...(options.overwrite ? { overwrite: options.overwrite } : {}),
    ...(options.remove ? { remove: options.remove } : {}),
  })
  report.setup = merge.setup
  if (merge.changed.length === 0 && merge.removed.length === 0) {
    const kept = merge.kept.length > 0 ? ` (${merge.kept.join(", ")})` : ""
    report.skipped.push(
      outcome("configuration", true, `The settings of the machine are already there${kept}.`),
    )
  } else if (!(await allowed("writeConfig"))) {
    report.failed.push(
      outcome(
        "configuration",
        false,
        "The settings of the machine were not written, because the change was not confirmed.",
      ),
    )
    return report
  } else {
    const written = writeMachineConfig(configPath, merge.file)
    report.done.push(
      outcome(
        "configuration",
        true,
        [
          `The settings of the machine are in ${configPath}.`,
          written.backup ? `The old file was kept as ${written.backup}.` : "",
          `Set: ${merge.changed.join(", ")}.`,
          merge.kept.length > 0 ? `Kept as they are: ${merge.kept.join(", ")}.` : "",
          merge.removed.length > 0 ? `Removed: ${merge.removed.join(", ")}.` : "",
        ]
          .filter((line) => line.length > 0)
          .join(" "),
      ),
    )
  }

  // 3. The levels of the installation. The machine needs the npm
  //    dependencies of the installed copy of the plugin, the browsers of the
  //    e2e tests and the system libraries of those browsers. Every level is
  //    asked for on its own, and the report names what was done, what was
  //    kept and what could not be done.
  //
  //    The levels do not need the settings of the machine: they are part of
  //    the installation of the package, and they run even when the setup of
  //    the machine is not complete yet.
  for (const level of INSTALLATION_LEVELS) {
    const consent = LEVEL_CONSENTS[level.key]
    if (!(await allowed(consent))) {
      report.skipped.push(
        outcome(
          level.name,
          true,
          `${level.name} were not installed, because the step was not confirmed. ${level.purpose}.`,
        ),
      )
      continue
    }
    const result = await installLevel(level.key, {
      ...(options.packageDir ? { packageDir: options.packageDir } : {}),
      ...(options.browsersCacheDir ? { cacheDir: options.browsersCacheDir } : {}),
      ...(options.uid !== undefined ? { uid: options.uid } : {}),
      runner,
    })
    if (!result.ok) {
      report.failed.push(outcome(level.name, false, result.detail))
      continue
    }
    if (result.changed) {
      report.done.push(outcome(level.name, true, result.detail))
    } else {
      report.skipped.push(outcome(level.name, true, result.detail))
    }
  }

  const domain = merge.setup.domain
  const devDomain = devDomainOf(domain ?? "", merge.setup.devDomain)
  const projectsRoot = merge.setup.projectsRoot
  const dockerNetwork = merge.setup.dockerNetwork || DEFAULT_DOCKER_NETWORK

  if (!domain) {
    report.questions = missingSetupQuestions(merge.setup)
    return report
  }

  // 4. The web UI of OpenCode. It is a route of the proxy, not a preview:
  // no container, no image and no build.
  const webUi = webUiOutcomes(merge.setup, domain, merge.removed)
  report.done.push(...webUi.done)
  report.skipped.push(...webUi.skipped)

  // 5. The certificate authority of the machine.
  try {
    const authority = await ensureCertificateAuthority({
      dir: join(stateDir, CA_DIR),
      domain,
      devDomain,
      runner,
    })
    if (authority.created.length > 0) {
      report.done.push(
        outcome(
          "certificate",
          true,
          `Created ${authority.created.join(" and ")}. It covers ${authority.names.join(", ")}.`,
        ),
      )
    } else {
      report.skipped.push(
        outcome(
          "certificate",
          true,
          `The certificate of the machine is already there and is valid until ${authority.expiresAt ?? "later"}.`,
        ),
      )
    }

    // 6. The trust store of the machine.
    if (await allowed("installTrustStore")) {
      const trust = await installTrustedCertificate({
        certPath: authority.paths.caCert,
        runner,
      })
      if (trust.ok) {
        report.done.push(outcome("trust store", true, trust.detail))
      } else {
        report.failed.push(
          outcome(
            "trust store",
            false,
            [
              trust.detail,
              trust.manualSteps.length > 0 ? "Do it by hand:" : "",
              ...trust.manualSteps.map((step) => `  ${step}`),
            ]
              .filter((line) => line.length > 0)
              .join("\n"),
          ),
        )
      }
    } else {
      report.skipped.push(
        outcome(
          "trust store",
          true,
          `The certificate was not added to the trust store of the machine. Without it every browser shows a warning.`,
        ),
      )
    }
  } catch (error) {
    report.failed.push(
      outcome(
        "certificate",
        false,
        `The certificate of the machine could not be created: ${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }

  // 7. Docker.
  const docker = await detectDocker(runner)
  let dockerRunning = docker.running
  if (!docker.installed) {
    if (await allowed("installDocker")) {
      const install = await installDockerOfficial(runner)
      if (install.ok) {
        report.done.push(outcome("docker", true, install.detail))
        dockerRunning = true
      } else {
        report.failed.push(outcome("docker", false, install.detail))
      }
    } else {
      report.skipped.push(
        outcome(
          "docker",
          true,
          `Docker is not on this machine. The official installation is one command away: ${DOCKER_INSTALL_COMMAND}`,
        ),
      )
    }
  } else if (!docker.running) {
    if (await allowed("startDocker")) {
      const started = await startDockerDaemon(runner)
      if (started.ok) {
        report.done.push(outcome("docker", true, started.detail))
        dockerRunning = true
      } else {
        report.failed.push(outcome("docker", false, started.detail))
      }
    } else {
      report.skipped.push(
        outcome("docker", true, `${docker.detail} The daemon was not started, because it was not confirmed.`),
      )
    }
  } else {
    report.skipped.push(outcome("docker", true, docker.detail))
  }

  // 8. The folder of the projects.
  if (projectsRoot) {
    try {
      mkdirSync(projectsRoot, { recursive: true })
      report.done.push(outcome("projects root", true, `The folder ${projectsRoot} is there.`))
    } catch (error) {
      report.failed.push(
        outcome(
          "projects root",
          false,
          `The folder ${projectsRoot} could not be created: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
    }
  }

  // 9. The Docker network of the previews.
  if (dockerRunning) {
    const network = await ensureDockerNetwork(dockerNetwork, runner)
    if (!network.ok) {
      report.failed.push(outcome("docker network", false, network.detail))
    } else if (network.created) {
      report.done.push(outcome("docker network", true, network.detail))
    } else {
      report.skipped.push(outcome("docker network", true, network.detail))
    }
  }

  // 10. The local DNS. The previews are only reachable by their hostname
  // when the DNS of the machine points those names at the machine.
  const dnsIp = merge.setup.dnsIp
  if (domain && dnsIp) {
    const check = await checkLocalDns({
      domain,
      dnsIp,
      ...(options.machineIps ? { machineIps: options.machineIps } : {}),
      ...(options.resolveDns ? { resolve: options.resolveDns } : {}),
    })
    if (check.ok) {
      report.done.push(
        outcome(
          "dns",
          true,
          `The DNS server ${dnsIp} points ${domain} and the hosts under it at this machine.`,
        ),
      )
    } else {
      report.warnings.push(
        outcome(
          "dns",
          false,
          check.instruction ??
            `The DNS server ${dnsIp} does not point ${domain} at this machine.`,
        ),
      )
    }
  }

  report.questions = missingSetupQuestions(merge.setup)
  return report
}
