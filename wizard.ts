import { readFileSync } from "node:fs"
import { createInterface, type Interface } from "node:readline"
import { Writable } from "node:stream"
import { FLOW_STATE_DIR, GLOBAL_CONFIG_PATH, asRecord, DEFAULT_REQUIRED_TEST_CATEGORIES, parseRequiredTestCategories, readJsonFile } from "./config.ts"
import {
  checkGithubToken,
  ghHostsPath,
  readGithubToken,
  setGithubEntry,
  writeAskpassHelper,
  writeGithubHosts,
  writeGithubSecret,
  type GithubCheck,
} from "./github.ts"
import { createHiddenInput } from "./hidden.ts"
import {
  INSTALLATION_LEVELS,
  readLevelAnswers,
  rememberLevelAnswer,
  type LevelKey,
} from "./levels.ts"
import { detectDistribution, type Distribution } from "./distribution.ts"
import { startDetachedMachineProxy } from "./proxy.ts"
import {
  REQUIREMENT_ACTIONS,
  checkRequirements,
  describeRequirement,
  installDistributionTool,
  installNodeOfficial,
  installOpencodeOfficial,
  machineUserId,
  readRequirementAnswers,
  rememberRequirementAnswer,
  type RequirementCheck,
  type RequirementKey,
} from "./requirements.ts"
import { runShell, type CommandRunner } from "./runner.ts"
import {
  SETUP_QUESTIONS,
  devDomainOf,
  detectDnsServer,
  installDockerOfficial,
  missingSetupQuestions,
  proposeProjectsRoot,
  runMachineSetup,
  validateAddress,
  validateDomain,
  validateDnsIp,
  validatePassword,
  validatePort,
  validateProjectsRoot,
  type SetupAnswers,
  type SetupOptions,
  type Validation,
} from "./setup.ts"
import type { SetupConfig, SetupQuestion, SetupReport } from "./types.ts"
import {
  WEB_SERVER_USER,
  WEB_UI_DEFAULT_ADDRESS,
  WEB_UI_DEFAULT_PORT,
  WEB_UI_KEYS,
  WEB_UI_PORT_QUESTION,
  webUiHostOf,
  webServerAnswers,
} from "./webui.ts"

/**
 * The question of the categories of the tests that the machine requires.
 *
 * The categories are a rule of the machine: every project of the machine is
 * tested in them.
 */
export const REQUIRED_TEST_CATEGORIES_QUESTION =
  "The categories of the tests that every project of the machine has (an empty answer keeps them)"

/**
 * The categories of the tests, from the answer of the human.
 *
 * The names are separated by commas. A name that is not a name is not
 * accepted, and the question is asked again with the reason.
 */
export function validateTestCategories(input: string): Validation<string[]> {
  const names = input
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0)
  if (names.length === 0) {
    return {
      ok: false,
      reason: "The answer needs at least one category, for example unit, e2e.",
    }
  }
  const parsed = parseRequiredTestCategories(names)
  if (!parsed || parsed.length !== names.length) {
    return {
      ok: false,
      reason:
        "A category may only hold letters, digits and hyphens, for example unit, e2e, integration or system.",
    }
  }
  return { ok: true, value: parsed }
}

/**
 * Ask for the categories of the tests that the machine requires.
 *
 * An empty answer keeps the categories that are there, and nothing is
 * written. An answer that is not accepted is asked again with the reason.
 */
export async function askTestCategories(
  reader: Reader,
  output: NodeJS.WritableStream,
  current: string[] | undefined,
): Promise<string[] | undefined> {
  const hint = current && current.length > 0 ? ` [${current.join(", ")}]` : ""
  for (;;) {
    output.write(`${REQUIRED_TEST_CATEGORIES_QUESTION}${hint}: `)
    const answer = (await reader.next()).trim()
    if (!answer) {
      output.write("\n")
      return undefined
    }
    const result = validateTestCategories(answer)
    if (result.ok) {
      output.write("\n")
      return result.value
    }
    output.write(`\n${result.reason}\n`)
  }
}

/**
 * The guided setup of the machine.
 *
 * It asks for the local domain, the DNS server and the folder of the
 * projects, and it asks for the ports and the password of the proxy when the
 * human wants to change them. Every answer is checked before it is used, and
 * an answer that is not accepted is asked again with the reason.
 */

export type WizardOptions = {
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream
  /** The file of the machine. */
  configPath?: string
  /** The state directory of the machine. */
  stateDir?: string
  /** The file of the GitHub CLI. The tests give them one of their own. */
  hostsPath?: string
  runner?: CommandRunner
  /**
   * The distribution of the machine.
   *
   * The wizard finds it in the file of the system. The tests give one of
   * their own, so that the questions do not depend on the machine that runs
   * them.
   */
  distribution?: Distribution
  /** The function that asks the DNS server. The tests replace it. */
  resolveDns?: (server: string, name: string) => Promise<string[]>
  /**
   * The DNS server that the machine uses, when it can be read.
   *
   * The wizard proposes it, and it never writes it without a confirmation.
   * The tests replace it.
   */
  detectDns?: () => string | undefined
  /** The addresses of the machine. They are found when they are not given. */
  machineIps?: string[]
  /**
   * Start the proxy of the machine when the setup is complete.
   *
   * The wizard is a program of its own, so the proxy it starts runs in a
   * process of its own. The tests replace it.
   */
  startProxy?: (options: { stateDir: string; configPath: string }) => Promise<{
    started: boolean
    detail: string
  }>
}

/**
 * The answers of the human, one line at a time.
 *
 * The lines that arrive before the question is asked are kept, so that the
 * wizard also works when the answers come from a pipe.
 */
class Reader {
  private readonly lines: string[] = []
  private readonly waiting: ((line: string) => void)[] = []

  constructor(interface_: Interface) {
    interface_.on("line", (answer: string) => {
      const waiter = this.waiting.shift()
      if (waiter) {
        waiter(answer)
        return
      }
      this.lines.push(answer)
    })
  }

  next(): Promise<string> {
    const answer = this.lines.shift()
    if (answer !== undefined) return Promise.resolve(answer)
    return new Promise((resolve) => this.waiting.push(resolve))
  }
}

/** Ask a question until the answer is accepted. */
async function askValidated<T>(
  reader: Reader,
  output: NodeJS.WritableStream,
  question: SetupQuestion,
  current: string | undefined,
  validate: (value: string) => Validation<T>,
): Promise<T | undefined> {
  for (;;) {
    const hint = current ? ` [${current}]` : ""
    output.write(`${question.question} (for example ${question.example})${hint}: `)
    const answer = (await reader.next()).trim()
    if (!answer) {
      if (current) {
        const result = validate(current)
        if (result.ok) return result.value
      }
      output.write(`\nThe answer is needed. ${question.question}, for example ${question.example}.\n`)
      continue
    }
    const result = validate(answer)
    if (result.ok) return result.value
    output.write(`\n${result.reason}\n`)
  }
}

/** Ask a question that is answered with yes or no. */
export async function askYesNo(reader: Reader, output: NodeJS.WritableStream, question: string): Promise<boolean> {
  for (;;) {
    output.write(`${question} [y/N]: `)
    const answer = (await reader.next()).trim().toLowerCase()
    if (answer === "" || answer === "n" || answer === "no") return false
    if (answer === "y" || answer === "yes") return true
    output.write("\nPlease answer with y or n.\n")
  }
}

/**
 * The IP of the DNS server, when the human gives one.
 *
 * An empty answer changes nothing: the DNS server of the machine stays as
 * it is. A required answer is asked again, because the previews are only
 * reachable by their name when the machine has one.
 */
export async function askDnsAddress(
  reader: Reader,
  output: NodeJS.WritableStream,
  required: boolean,
): Promise<string | undefined> {
  const question = SETUP_QUESTIONS[1]!
  for (;;) {
    output.write(`${question.question} (for example ${question.example}): `)
    const answer = (await reader.next()).trim()
    if (!answer) {
      if (!required) {
        output.write("\nThe DNS server of the machine is not changed.\n")
        return undefined
      }
      output.write(`\nThe answer is needed. ${question.question}, for example ${question.example}.\n`)
      continue
    }
    const result = validateDnsIp(answer)
    if (result.ok) return result.value
    output.write(`\n${result.reason}\n`)
  }
}

/**
 * The DNS server of the machine, with a confirmation.
 *
 * The wizard may propose the DNS server that it found in the resolver of
 * the machine, but it never writes a value that the human did not confirm:
 * only a confirmation or another address is stored.
 */
export async function askDnsServer(
  reader: Reader,
  output: NodeJS.WritableStream,
  options: { current?: string; detected?: string },
): Promise<string | undefined> {
  const proposal = options.current ?? options.detected
  if (!proposal) return askDnsAddress(reader, output, true)

  const question = options.current
    ? `The DNS server of the machine is ${options.current}. Is it the right one?`
    : `The wizard found the DNS server ${options.detected} in the resolver of the machine. Is it the right one?`
  const confirmed = await askYesNo(reader, output, question)
  output.write("\n")
  if (confirmed) return proposal
  // The human says that it is not the right one: the answer is another
  // address, or nothing at all.
  return askDnsAddress(reader, output, false)
}

/**
 * The question of the organization of GitHub.
 *
 * The organization is optional: with it the token belongs to the
 * organization, without it to the account of the person.
 */
export const GITHUB_ORGANIZATION_QUESTION =
  "The GitHub organization that the token belongs to (an empty answer means the account of the person)"

/** The question of the user name of the web UI of OpenCode. */
export const WEB_UI_USER_QUESTION = "The user name of the web UI of OpenCode"

/** The question of the password of the web UI of OpenCode. */
export const WEB_UI_PASSWORD_QUESTION =
  "The password of the web UI of OpenCode (an empty answer keeps the password that is there)"

/**
 * The question of the port of the web server of the machine.
 *
 * The wizard asks it when no web server of the machine answers and the human
 * wants the web UI to be started.
 */
export const WEB_UI_PORT_SETUP_QUESTION: SetupQuestion = {
  key: "webUiPort",
  question: WEB_UI_PORT_QUESTION,
  example: String(WEB_UI_DEFAULT_PORT),
  required: false,
}

/**
 * The report of the check of a token, without the token itself.
 *
 * The report names the account or the organization and the permissions that
 * GitHub names.
 */
export function describeGithubCheck(check: GithubCheck): string {
  const owners: string[] = []
  if (check.login) owners.push(`the account ${check.login}`)
  if (check.organizations && check.organizations.length > 0) {
    owners.push(`the organization ${check.organizations.join(", ")}`)
  }
  const owner = owners.length > 0 ? owners.join(" and ") : "the machine"
  const scopes =
    check.scopes && check.scopes.length > 0
      ? check.scopes.join(", ")
      : "no list of scopes of its own (a fine-grained token has the permissions of the person who made it)"
  return `GitHub accepted the token. It belongs to ${owner}. Its permissions: ${scopes}.`
}

/**
 * Ask a question whose answer may be empty.
 *
 * An empty answer keeps the answer that is already there, and the question
 * shows it, so that the human knows what the machine has.
 */
export async function askOptional(
  reader: Reader,
  output: NodeJS.WritableStream,
  question: string,
  current?: string,
): Promise<string | undefined> {
  const hint = current ? ` [${current}]` : ""
  output.write(`${question}${hint}: `)
  const answer = (await reader.next()).trim()
  if (!answer) return current
  return answer
}

/** The settings of the machine that are already there. */
export function currentSetup(configPath: string): SetupConfig {
  return asRecord(asRecord(readJsonFile(configPath)).setup) as SetupConfig
}

/** What the wizard did with the requirements of the machine. */
type RequirementOutcome = {
  key: RequirementKey
  status: "installed" | "skipped" | "failed"
  detail: string
}

/**
 * Install a requirement of the machine.
 *
 * git, openssl and curl come with the package manager of the distribution,
 * and the wizard runs it with the rights it has. Docker comes with the
 * official installation of Docker, Node with the official script of Node,
 * and OpenCode with the official installer of OpenCode.
 */
async function installRequirement(
  check: RequirementCheck,
  runner: CommandRunner,
  uid: number,
  distribution: Distribution | undefined,
): Promise<{ ok: boolean; detail: string }> {
  if (check.key === "git" || check.key === "openssl" || check.key === "curl") {
    return installDistributionTool(check.key, runner, { distribution })
  }
  if (check.key === "docker") return installDockerOfficial(runner, { uid })
  if (check.key === "typescript") return installNodeOfficial(runner, { uid })
  // The installer of OpenCode puts the binary into the home folder, so it
  // needs no root user.
  if (check.key === "opencode") return installOpencodeOfficial(runner)
  return {
    ok: false,
    detail: `The wizard does not install ${check.name} by itself. ${check.manualSteps.join(" ")}`,
  }
}

/**
 * The questions of the requirements of the machine.
 *
 * They come before the first question of the setup: the human hears about a
 * missing tool before the questions. Every missing thing gets a question of
 * its own, and OpenCode that is there but older than the latest version gets
 * the same question as a missing one, because the wizard updates it with the
 * same installer. The answer of the human is remembered, so that a second run
 * does not ask again.
 */
async function askRequirements(
  reader: Reader,
  output: NodeJS.WritableStream,
  options: {
    runner: CommandRunner
    stateDir: string
    uid: number
    distribution: Distribution | undefined
  },
): Promise<RequirementOutcome[]> {
  const checks = await checkRequirements(options.runner, {
    uid: options.uid,
    distribution: options.distribution,
  })
  const toAsk = checks.filter((check) => !check.present || check.outdated === true)
  const outcomes: RequirementOutcome[] = []
  if (toAsk.length > 0) {
    output.write("The wizard checks what the machine needs before it asks anything:\n")
    for (const check of toAsk) {
      output.write(`  - ${describeRequirement(check)}\n`)
    }
    output.write("\n")

    const remembered = readRequirementAnswers(options.stateDir)
    for (const check of toAsk) {
      const known = remembered[check.key]
      // Every missing thing gets a question of its own. The answer of the
      // human is remembered, so that a second run does not ask again.
      let answer = known?.answer
      if (!answer) {
        const yes = await askYesNo(reader, output, check.question)
        output.write("\n")
        answer = yes ? "yes" : "no"
        rememberRequirementAnswer(options.stateDir, check.key, answer)
      }
      if (answer === "no") {
        // The human says no: the machine stays as it is, and the wizard says
        // what it cannot do without the thing. A thing of the distribution
        // keeps its steps: the human may want it later.
        const steps =
          check.install === "none" || check.install === "distribution"
            ? ` ${check.manualSteps.join(" ")}`
            : ""
        const verb = check.outdated === true ? "updated" : "installed"
        outcomes.push({
          key: check.key,
          status: "skipped",
          detail: `${check.name} was not ${verb}: the human said no${known?.at ? ` on ${known.at}` : ""}. ${check.purpose}.${steps}`,
        })
        continue
      }
      if (check.install === "none") {
        // The root user cannot be installed: the wizard says what it cannot do
        // without it, and how to have it.
        outcomes.push({
          key: check.key,
          status: "skipped",
          detail: `The wizard cannot install ${check.name} by itself. ${check.purpose}. ${check.manualSteps.join(" ")}`,
        })
        continue
      }
      const install = await installRequirement(
        check,
        options.runner,
        options.uid,
        options.distribution,
      )
      // A tool of the distribution that could not be installed keeps the
      // command of the human: the wizard may run without the root user.
      const steps = check.install === "distribution" ? ` ${check.manualSteps.join(" ")}` : ""
      outcomes.push({
        key: check.key,
        status: install.ok ? "installed" : "failed",
        detail: install.ok
          ? install.detail
          : `${install.detail} ${check.purpose}.${steps}`,
      })
    }
  }
  // OpenCode that is present and up to date gets no question: the wizard
  // reports the version that it found, so that the human sees what the
  // machine has.
  const opencode = checks.find((check) => check.key === "opencode")
  if (
    opencode?.present &&
    opencode.outdated !== true &&
    !outcomes.some((outcome) => outcome.key === "opencode")
  ) {
    outcomes.push({
      key: "opencode",
      status: "skipped",
      detail: `OpenCode is installed and up to date: ${opencode.detail}.`,
    })
  }
  return outcomes
}

/**
 * The questions of the levels of the installation.
 *
 * The machine needs the npm dependencies of the installed copy of the plugin,
 * the browsers of the e2e tests and the system libraries of those browsers.
 * Every level is asked for on its own, and the answer of the human is
 * remembered, so that a second run asks nothing again.
 */
async function askLevels(
  reader: Reader,
  output: NodeJS.WritableStream,
  options: { stateDir: string },
): Promise<Partial<Record<LevelKey, boolean>>> {
  const remembered = readLevelAnswers(options.stateDir)
  const answers: Partial<Record<LevelKey, boolean>> = {}
  for (const level of INSTALLATION_LEVELS) {
    const known = remembered[level.key]
    let answer = known?.answer
    if (!answer) {
      const yes = await askYesNo(reader, output, level.question)
      output.write("\n")
      answer = yes ? "yes" : "no"
      rememberLevelAnswer(options.stateDir, level.key, answer)
    }
    answers[level.key] = answer === "yes"
  }
  return answers
}

/**
 * The guided setup.
 *
 * The wizard never changes a setting of the machine without a confirmation,
 * and it writes a backup of the file it changes.
 */
export async function runWizard(options: WizardOptions = {}): Promise<SetupReport> {
  const configPath = options.configPath ?? GLOBAL_CONFIG_PATH
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const hostsPath = options.hostsPath ?? ghHostsPath()
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const runner = options.runner ?? runShell

  // The output of the interface goes through this writer, so that the
  // password of the proxy can be hidden while it is typed. The stars come
  // from the line of the interface: the terminal sends three characters for
  // a backspace, and only one of them is a character of the secret.
  let interface_: Interface | undefined
  const hidden = createHiddenInput(output, { typed: () => interface_?.line.length ?? 0 })
  const forward = new Writable({
    write(chunk, _encoding, callback) {
      hidden.write(chunk.toString())
      callback()
    },
  })
  const rl = createInterface({
    input,
    output: forward,
    // A terminal shows what the human types. A pipe does not, and every line
    // of it is an answer of its own.
    terminal: (input as { isTTY?: boolean }).isTTY === true,
  })
  interface_ = rl
  const reader = new Reader(rl)

  const setup = currentSetup(configPath)
  const answers: SetupAnswers = {}

  try {
    // The requirements of the machine come before the first question: the
    // human hears about a missing tool before the questions of the setup.
    const uid = await machineUserId(runner)
    const distribution = options.distribution ?? detectDistribution()
    const requirements = await askRequirements(reader, output, {
      runner,
      stateDir,
      uid,
      distribution,
    })

    // The levels of the installation. Every level gets a question of its own,
    // and the answer of the human is remembered.
    const levels = await askLevels(reader, output, { stateDir })

    const domain = await askValidated(reader, output, SETUP_QUESTIONS[0]!, setup.domain, validateDomain)
    if (domain) answers.domain = domain

    // The DNS server that the machine uses. The wizard only proposes it: the
    // human has to confirm it before it is written.
    const detected = options.detectDns ? options.detectDns() : detectDnsServer()
    const dnsDefault = setup.dnsIp ?? detected
    const dnsIp = await askDnsServer(reader, output, {
      ...(setup.dnsIp ? { current: setup.dnsIp } : {}),
      ...(dnsDefault ? { detected: dnsDefault } : {}),
    })
    if (dnsIp) answers.dnsIp = dnsIp

    const rootDefault = proposeProjectsRoot({ current: setup.projectsRoot })
    const projectsRoot = await askValidated(
      reader,
      output,
      SETUP_QUESTIONS[2]!,
      rootDefault,
      validateProjectsRoot,
    )
    if (projectsRoot) answers.projectsRoot = projectsRoot

    const httpsPort = await askValidated(
      reader,
      output,
      SETUP_QUESTIONS[3]!,
      String(setup.httpsPort ?? 443),
      validatePort,
    )
    if (httpsPort !== undefined) answers.httpsPort = httpsPort

    const httpPort = await askValidated(
      reader,
      output,
      SETUP_QUESTIONS[4]!,
      String(setup.httpPort ?? 80),
      validatePort,
    )
    if (httpPort !== undefined) answers.httpPort = httpPort

    output.write(`${SETUP_QUESTIONS[5]!.question}: `)
    hidden.active = true
    const password = (await reader.next()).trim()
    hidden.active = false
    output.write("\n")
    const passwordResult = validatePassword(password)
    if (!passwordResult.ok) {
      output.write(`${passwordResult.reason}\n`)
    } else if (passwordResult.value) {
      answers.proxyPassword = passwordResult.value
    }

    // The categories of the tests that the machine requires. They are a rule
    // of the machine, and the human may change them.
    const categories = await askTestCategories(
      reader,
      output,
      setup.requiredTestCategories ?? [...DEFAULT_REQUIRED_TEST_CATEGORIES],
    )
    if (categories) answers.requiredTestCategories = categories

    // The web UI of OpenCode. It is a service of the machine and not a
    // preview: no container, no image and no build. The wizard asks about it
    // only when there is one.
    const webUiHost = webUiHostOf(answers.domain ?? setup.domain ?? "")
    const webUiAddress = setup.webUiAddress ?? WEB_UI_DEFAULT_ADDRESS
    const address = validateAddress(webUiAddress)
    let webUiPort: number | undefined
    let webUiThere = address.ok
      ? await webServerAnswers(runner, address.value, setup.webUiPort ?? WEB_UI_DEFAULT_PORT)
      : false
    if (!webUiThere) {
      // No web server of the machine answers: the human decides whether the
      // web UI should be started, and on which port.
      const start = await askYesNo(
        reader,
        output,
        "The web UI of OpenCode does not answer on this machine. Should it be started?",
      )
      output.write("\n")
      if (start) {
        const port = await askValidated(
          reader,
          output,
          WEB_UI_PORT_SETUP_QUESTION,
          String(setup.webUiPort ?? WEB_UI_DEFAULT_PORT),
          validatePort,
        )
        if (port !== undefined) webUiPort = port
        webUiThere = true
      }
    }
    let serveWebUi = false
    if (webUiThere) {
      serveWebUi = await askYesNo(
        reader,
        output,
        `The web UI of OpenCode should be served under ${webUiHost}`,
      )
      output.write("\n")
    }
    const remove: string[] = []
    if (serveWebUi) {
      answers.webUiHost = webUiHost
      if (webUiPort !== undefined) answers.webUiPort = webUiPort
      const user = await askOptional(
        reader,
        output,
        WEB_UI_USER_QUESTION,
        setup.webUiUser ?? WEB_SERVER_USER,
      )
      if (user) answers.webUiUser = user
      // The password is a secret: it is asked with a hidden input, and an
      // empty answer keeps the password that is there.
      for (;;) {
        output.write(`${WEB_UI_PASSWORD_QUESTION}: `)
        hidden.active = true
        const webUiPassword = (await reader.next()).trim()
        hidden.active = false
        output.write("\n")
        if (!webUiPassword) {
          if (setup.webUiPassword) break
          output.write("The password of the web UI of OpenCode is needed.\n")
          continue
        }
        const webUiPasswordResult = validatePassword(
          webUiPassword,
          "The password of the web UI of OpenCode",
        )
        if (!webUiPasswordResult.ok) {
          output.write(`${webUiPasswordResult.reason}\n`)
          continue
        }
        answers.webUiPassword = webUiPasswordResult.value
        break
      }
    } else if (webUiThere) {
      // The human does not want the web UI: its settings go away.
      remove.push(...WEB_UI_KEYS)
    }

    // The token of GitHub. It is asked with a hidden input, because it is a
    // secret, and an empty answer keeps the token that is there.
    output.write("The GitHub token (an empty answer keeps the token that is there): ")
    hidden.active = true
    const token = (await reader.next()).trim()
    hidden.active = false
    output.write("\n")

    const organization = await askOptional(
      reader,
      output,
      GITHUB_ORGANIZATION_QUESTION,
      setup.githubOrganization,
    )

    // The check of the token. The API of GitHub says whether the token works
    // and which account or organization it belongs to. The token itself never
    // appears in the report.
    let check: GithubCheck | undefined
    let newToken = token
    if (newToken) {
      check = await checkGithubToken({
        token: newToken,
        stateDir,
        ...(organization ? { organization } : {}),
        ...(options.runner ? { runner: options.runner } : {}),
      })
      if (check.ok) {
        output.write(`\n${describeGithubCheck(check)}\n`)
      } else {
        output.write(`\n${check.reason ?? "GitHub did not accept the token."}\n`)
        output.write("The machine keeps working without it.\n")
        newToken = ""
      }
    }

    const account = organization ? undefined : check?.login ?? setup.githubAccount

    // The account and the organization of GitHub belong to the settings of
    // the machine. The token itself never comes into the configuration. The
    // answers go into the answers of the setup before the keys that changed
    // are computed, so that a new account really replaces the old one.
    if (organization) answers.githubOrganization = organization
    if (account) answers.githubAccount = account

    output.write("\nThese are the settings of the machine:\n")
    output.write(`  domain:        ${answers.domain ?? setup.domain ?? "(unchanged)"}\n`)
    output.write(`  dns server:    ${answers.dnsIp ?? setup.dnsIp ?? "(not set)"}\n`)
    output.write(`  projects:      ${answers.projectsRoot ?? setup.projectsRoot ?? "(unchanged)"}\n`)
    output.write(`  https port:    ${answers.httpsPort ?? setup.httpsPort ?? 443}\n`)
    output.write(`  http port:     ${answers.httpPort ?? setup.httpPort ?? 80}\n`)
    output.write(
      `  password:      ${answers.proxyPassword ? "yes" : setup.proxyPassword ? "yes (unchanged)" : "no"}\n`,
    )
    output.write(
      `  test categories: ${(answers.requiredTestCategories ?? setup.requiredTestCategories ?? [...DEFAULT_REQUIRED_TEST_CATEGORIES]).join(", ")}\n`,
    )
    const webUiState = serveWebUi
      ? (answers.webUiHost ?? setup.webUiHost ?? webUiHost)
      : webUiThere
        ? "not served"
        : "not there (nothing changed)"
    output.write(`  web UI:        ${webUiState}\n`)
    output.write(
      `  github token:  ${newToken ? "yes" : setup.githubAccount || setup.githubOrganization ? "yes (unchanged)" : "no"}\n`,
    )
    output.write(
      `  github org:    ${organization ?? setup.githubOrganization ?? "(the account of the person)"}\n`,
    )
    if (answers.domain) {
      output.write(`  dev domain:    ${devDomainOf(answers.domain, setup.devDomain)}\n`)
    }
    output.write("\n")

    const confirmed = await askYesNo(reader, output, "May these settings be written into the machine?")
    if (!confirmed) {
      return {
        done: [],
        skipped: [],
        failed: [
          {
            action: "configuration",
            ok: false,
            detail: "Nothing was changed, because the settings were not confirmed.",
          },
        ],
        warnings: [],
        questions: [],
        setup,
      }
    }

    const setupOptions: SetupOptions = {
      configPath,
      stateDir,
      // The human has already confirmed the settings with the question
      // above. The steps that change the machine still ask again.
      consent: {
        writeConfig: true,
        // The requirements were asked before the questions of the setup: the
        // wizard never asks about Docker twice.
        ...(requirements.some((outcome) => outcome.key === "docker")
          ? { installDocker: false }
          : {}),
        // The levels of the installation were asked as well: the wizard
        // never asks about them twice.
        installPackageDependencies: levels.packageDependencies === true,
        installBrowsers: levels.browsers === true,
        installBrowserLibraries: levels.browserLibraries === true,
      },
      // An answer that is different from the one that is already there is a
      // change the human asked for. A key is never overwritten silently.
      overwrite: changedKeys(setup, answers),
      // The settings of the web UI go away when the human says that the web
      // UI is not served.
      ...(remove.length > 0 ? { remove } : {}),
      ...(options.runner ? { runner: options.runner } : {}),
      ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
      ...(options.machineIps ? { machineIps: options.machineIps } : {}),
      // The user that runs the wizard. The steps that need the root user
      // say so when the wizard does not have it.
      uid,
      confirm: async (request) => {
        const answer = await askYesNo(reader, output, request.question)
        output.write("\n")
        return answer
      },
    }

    const report = await runMachineSetup(answers, setupOptions)

    // The requirements of the machine are part of the report of the wizard.
    // A missing thing is a question and not an error: the machine keeps
    // working with what it has.
    for (const outcome of requirements) {
      const action = REQUIREMENT_ACTIONS[outcome.key]
      if (outcome.status === "installed") {
        report.done.push({ action, ok: true, detail: outcome.detail })
      } else if (outcome.status === "skipped") {
        report.skipped.push({ action, ok: true, detail: outcome.detail })
      } else {
        report.warnings.push({ action, ok: false, detail: outcome.detail })
      }
    }

    // The token of GitHub goes into the file of the GitHub CLI, outside of
    // every repository. The entries of other accounts stay as they are.
    const github = writeGithubToken({
      token: newToken,
      stateDir,
      hostsPath,
      ...(organization ? { organization } : {}),
      ...(account ? { account } : {}),
    })
    if (github.detail) {
      if (github.ok) report.done.push({ action: "github", ok: true, detail: github.detail })
      else report.warnings.push({ action: "github", ok: false, detail: github.detail })
    }

    // The proxy of the machine starts as soon as the setup is complete. The
    // plugin does not have to be reloaded for it.
    if (missingSetupQuestions(report.setup).length === 0) {
      const startProxy = options.startProxy ?? startDetachedMachineProxy
      const proxy = await startProxy({ stateDir, configPath })
      if (proxy.started) {
        report.done.push({ action: "proxy", ok: true, detail: proxy.detail })
      } else {
        report.failed.push({ action: "proxy", ok: false, detail: proxy.detail })
      }
    }
    return report
  } finally {
    rl.close()
  }
}

/**
 * The token of GitHub, in the file of the GitHub CLI.
 *
 * The file keeps the mode 0600 and its folder keeps the mode 0700. The
 * entries of other accounts stay untouched, and the plugin writes only its
 * own entry.
 */
export function writeGithubToken(options: {
  /** The token of the human. An empty token keeps the one that is there. */
  token: string
  /** The state directory of the machine. */
  stateDir: string
  /** The file of the GitHub CLI. */
  hostsPath?: string
  /** The organization the token belongs to. */
  organization?: string
  /** The account the token belongs to. */
  account?: string
}): { ok: boolean; detail: string } {
  const hostsPath = options.hostsPath ?? ghHostsPath()
  if (!options.token) {
    // The token that is there stays. The secret of the machine is refreshed
    // with it, so that git and the API of GitHub use the same one.
    const known = readGithubToken({
      hostsPath,
      stateDir: options.stateDir,
      ...(options.organization ? { organization: options.organization } : {}),
      ...(options.account ? { account: options.account } : {}),
    })
    if (!known) {
      return { ok: true, detail: "There is no GitHub token on the machine. Nothing was changed." }
    }
    writeAskpassHelper(options.stateDir)
    return {
      ok: true,
      detail: `The GitHub token was not changed. The one of ${known.name || "the machine"} stays in ${hostsPath}.`,
    }
  }
  const name = options.organization ?? options.account ?? ""
  if (!name) {
    return {
      ok: false,
      detail:
        "The account of the GitHub token is unknown, so the token was not written. The machine keeps working without it.",
    }
  }
  let text = ""
  try {
    text = readFileSync(hostsPath, "utf8")
  } catch {
    // The file of the GitHub CLI is not there yet.
  }
  const section = options.organization ? "organizations" : "users"
  const next = setGithubEntry(text, { section, name, token: options.token })
  writeGithubHosts(hostsPath, next)
  writeGithubSecret(options.stateDir, options.token)
  writeAskpassHelper(options.stateDir)
  return {
    ok: true,
    detail: `The GitHub token was written into ${hostsPath} under ${section}, for ${name}. The other accounts of the file stay as they are.`,
  }
}

/**
 * The keys whose answer is different from the one that is already there.
 *
 * They are the keys the human asked to change. The merge only writes them
 * when the answer is really different.
 */
export function changedKeys(setup: SetupConfig, answers: SetupAnswers): string[] {
  const changed: string[] = []
  for (const [key, value] of Object.entries(answers)) {
    if (value === undefined) continue
    const current = setup[key as keyof SetupConfig]
    if (current === undefined || current === null) continue
    if (JSON.stringify(current) === JSON.stringify(value)) continue
    changed.push(key)
  }
  return changed
}
