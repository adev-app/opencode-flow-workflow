import { createInterface, type Interface } from "node:readline"
import { Writable } from "node:stream"
import { FLOW_STATE_DIR, GLOBAL_CONFIG_PATH, asRecord, readJsonFile } from "./config.ts"
import type { CommandRunner } from "./runner.ts"
import {
  SETUP_QUESTIONS,
  devDomainOf,
  detectDnsServer,
  runMachineSetup,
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
  runner?: CommandRunner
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

/** The settings of the machine that are already there. */
export function currentSetup(configPath: string): SetupConfig {
  return asRecord(asRecord(readJsonFile(configPath)).setup) as SetupConfig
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
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout

  // The output of the interface goes through this writer, so that the
  // password of the proxy can be hidden while it is typed.
  const mute = { active: false }
  const forward = new Writable({
    write(chunk, _encoding, callback) {
      const text = chunk.toString()
      if (mute.active) {
        const typed = text.replace(/[\r\n]/g, "")
        if (typed.length > 0) output.write("*".repeat(typed.length))
        if (text.includes("\n")) output.write("\n")
      } else {
        output.write(text)
      }
      callback()
    },
  })
  const interface_ = createInterface({
    input,
    output: forward,
    // A terminal shows what the human types. A pipe does not, and every line
    // of it is an answer of its own.
    terminal: (input as { isTTY?: boolean }).isTTY === true,
  })
  const reader = new Reader(interface_)

  const setup = currentSetup(configPath)
  const answers: SetupAnswers = {}

  try {
    const domain = await askValidated(reader, output, SETUP_QUESTIONS[0]!, setup.domain, validateDomain)
    if (domain) answers.domain = domain

    const dnsDefault = setup.dnsIp ?? detectDnsServer() ?? "127.0.0.1"
    const dnsIp = await askValidated(reader, output, SETUP_QUESTIONS[1]!, dnsDefault, validateDnsIp)
    if (dnsIp) answers.dnsIp = dnsIp

    const rootDefault = setup.projectsRoot ?? `${process.env.HOME ?? ""}/projects`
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
    mute.active = true
    const password = (await reader.next()).trim()
    mute.active = false
    output.write("\n")
    const passwordResult = validatePassword(password)
    if (!passwordResult.ok) {
      output.write(`${passwordResult.reason}\n`)
    } else if (passwordResult.value) {
      answers.proxyPassword = passwordResult.value
    }

    output.write("\nThese are the settings of the machine:\n")
    output.write(`  domain:        ${answers.domain ?? setup.domain ?? "(unchanged)"}\n`)
    output.write(`  dns server:    ${answers.dnsIp ?? setup.dnsIp ?? "(unchanged)"}\n`)
    output.write(`  projects:      ${answers.projectsRoot ?? setup.projectsRoot ?? "(unchanged)"}\n`)
    output.write(`  https port:    ${answers.httpsPort ?? setup.httpsPort ?? 443}\n`)
    output.write(`  http port:     ${answers.httpPort ?? setup.httpPort ?? 80}\n`)
    output.write(
      `  password:      ${answers.proxyPassword ? "yes" : setup.proxyPassword ? "yes (unchanged)" : "no"}\n`,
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
        questions: [],
        setup,
      }
    }

    const setupOptions: SetupOptions = {
      configPath,
      stateDir,
      // The human has already confirmed the settings with the question
      // above. The steps that change the machine still ask again.
      consent: { writeConfig: true },
      ...(options.runner ? { runner: options.runner } : {}),
      confirm: async (request) => {
        const answer = await askYesNo(reader, output, request.question)
        output.write("\n")
        return answer
      },
    }
    return await runMachineSetup(answers, setupOptions)
  } finally {
    interface_.close()
  }
}
