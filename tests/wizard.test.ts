import { Readable, Writable } from "node:stream"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { changedKeys, runWizard, validateTestCategories } from "../wizard.ts"
import {
  OPENCODE_INSTALL_COMMAND,
  OPENCODE_LATEST_COMMAND,
  OPENCODE_LOCAL_VERSION_COMMAND,
  OPENCODE_VERSION_COMMAND,
} from "../requirements.ts"
import type { Distribution } from "../distribution.ts"
import { runShell, type CommandRunner } from "../runner.ts"

/**
 * The answer of the API of GitHub, for the tests.
 *
 * The tests of the plugin never touch the network: the command of curl is
 * stubbed, so that the tests need neither the network nor a token.
 */
function githubAnswer(body: string, status = 200, headers: Record<string, string> = {}): string {
  const lines = ["HTTP/1.1 200 OK", ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`)]
  return `${lines.join("\r\n")}\r\n\r\n${body}\r\n${status}`
}

/**
 * A machine without Docker and without the network.
 *
 * The tests of the plugin never touch Docker and never touch the network:
 * their commands are stubbed, so that the tests need neither Docker nor the
 * network nor a token. The other commands run for real: openssl makes the
 * certificate of the machine, and it is a local program.
 *
 * The check of the requirements is stubbed too, so that the questions of the
 * wizard are the same on every machine that runs the tests.
 */
function machineWithout(github = githubAnswer(JSON.stringify({ login: "my-user" }), 200, { "x-oauth-scopes": "repo, read:org" })): CommandRunner {
  return machineRunner({ github })
}

/**
 * The runner of a machine, with the answers of the machine.
 *
 * The tools of the requirements answer with the version that the machine has,
 * so that the questions of the wizard do not depend on the machine that runs
 * the tests. OpenCode answers with a version that the registry of npm names
 * as the latest one, so that the wizard does not ask about it, unless the
 * test says so.
 */
function machineRunner(options: {
  /** The answer of the API of GitHub. */
  github?: string
  /** The tools that are not on the machine. */
  missing?: string[]
  /** The web server of the machine does not answer. */
  withoutWebServer?: boolean
  /** The user that runs the wizard. The root user by default. */
  uid?: number
  /** The version of OpenCode that the machine has, or none when it is missing. */
  opencode?: string | null
  /** The version that the registry of npm reports as the latest one. */
  npm?: string
  /** The answer of the official installer of OpenCode. */
  opencodeInstaller?: string
  /** The official installer of OpenCode fails. */
  opencodeInstallerFails?: boolean
} = {}): CommandRunner {
  const github =
    options.github ?? githubAnswer(JSON.stringify({ login: "my-user" }), 200, { "x-oauth-scopes": "repo, read:org" })
  const missing = new Set(options.missing ?? [])
  const found = (output: string) => ({ ok: true, exitCode: 0, output, timedOut: false })
  const absent = (command: string) => ({
    ok: false,
    exitCode: 127,
    output: `${command}: command not found`,
    timedOut: false,
  })
  return async (command, options_) => {
    if (missing.has(command)) return absent(command)
    if (command === "id -u") return found(String(options.uid ?? 0))
    if (command === "git --version") return found("git version 2.43.0")
    if (command === "openssl version") return found("OpenSSL 3.0.13 27 Jan 2024")
    if (command === "curl --version") return found("curl 8.5.0")
    if (command === "node --version") return found("v22.6.0")
    if (command === "bun --version" || command === "deno --version") return absent(command)
    // OpenCode: the version of the machine, the latest one from the registry
    // of npm, and the official installer. The tests never touch the network.
    if (command === OPENCODE_VERSION_COMMAND || command === OPENCODE_LOCAL_VERSION_COMMAND) {
      return options.opencode === null
        ? absent(command)
        : found(options.opencode ?? "opencode v2.6.1")
    }
    if (command === OPENCODE_LATEST_COMMAND) {
      return found(options.npm ?? JSON.stringify({ version: "2.6.1" }))
    }
    if (command === OPENCODE_INSTALL_COMMAND) {
      if (options.opencodeInstallerFails) {
        return {
          ok: false,
          exitCode: 1,
          output: options.opencodeInstaller ?? "curl: (6) could not resolve opencode.ai",
          timedOut: false,
        }
      }
      return found(options.opencodeInstaller ?? "Downloading OpenCode 2.7.0...")
    }
    // The web server of the machine: the wizard asks it before it asks about
    // the web UI.
    if (command.includes("--max-time")) {
      if (options.withoutWebServer) {
        return { ok: false, exitCode: 7, output: "Failed to connect to the machine", timedOut: false }
      }
      return found("")
    }
    if (command.startsWith("curl")) return found(github)
    if (/^(docker|systemctl|service)\s/.test(command)) return absent(command)
    return runShell(command, options_)
  }
}

const withoutDockerOrNetwork = machineWithout()

/** The distribution of the tests: the command of its package manager is known. */
const DEBIAN: Distribution = { name: "Debian GNU/Linux", id: "debian", family: "debian" }

/**
 * A machine without git.
 *
 * The wizard asks for git, and the package manager of the distribution
 * installs it. The commands that ran are recorded, so that the test can
 * see that the wizard never runs a command of its own.
 */
function machineWithoutGit(commands: string[]): CommandRunner {
  const base = machineRunner({ missing: ["git --version"] })
  let installed = false
  return async (command, options_) => {
    if (command.includes("apt-get")) {
      commands.push(command)
      installed = true
      return { ok: true, exitCode: 0, output: "", timedOut: false }
    }
    if (command === "git --version" && installed) {
      return { ok: true, exitCode: 0, output: "git version 2.43.0", timedOut: false }
    }
    return base(command, options_)
  }
}

/** A machine without git, whose package manager does not succeed. */
function machineWithoutGitAndFailing(commands: string[]): CommandRunner {
  const base = machineRunner({ missing: ["git --version"] })
  return async (command, options_) => {
    if (command.includes("apt-get")) {
      commands.push(command)
      return {
        ok: false,
        exitCode: 100,
        output: "E: Could not open lock file /var/lib/dpkg/lock-frontend",
        timedOut: false,
      }
    }
    return base(command, options_)
  }
}

/**
 * The answers of the wizard.
 *
 * The wizard asks about the requirements of the machine before the questions
 * of the setup: the first answer is the one about Docker. The levels of the
 * installation come next: every level gets a question of its own.
 */
function inputFrom(
  answers: string[],
  options: { requirements?: string[]; levels?: string[] } = {},
): Readable {
  const lines = [
    ...(options.requirements ?? ["n"]),
    ...(options.levels ?? ["n", "n", "n"]),
    ...answers,
  ]
  return Readable.from(lines.map((answer) => `${answer}\n`))
}

/** A DNS server that knows the domain and points it at the machine. */
async function resolveDns(server: string, name: string): Promise<string[]> {
  if (name.endsWith(".local.test") || name === "local.test") return ["10.10.10.20"]
  throw new Error(`The name ${name} does not exist.`)
}

/** The proxy of the machine, without a process of its own. */
async function startProxy(): Promise<{ started: boolean; detail: string }> {
  return { started: true, detail: "The proxy of the machine runs in the process 4242." }
}

function sink(): { stream: Writable; text: () => string } {
  let output = ""
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString()
      callback()
    },
  })
  return { stream, text: () => output }
}

describe("the guided setup of the machine", () => {
  it("asks for the answers, writes them and creates the certificate", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    const projectsRoot = join(directory, "projects")

    const answers = ["local.test", "127.0.0.1", projectsRoot, "443", "80", "secret-password", "", "n", "", "", "y", "n", "n"]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("The local domain of the machine")
    expect(text()).toContain("The IP of the local DNS server")
    expect(text()).toContain("The folder that holds the projects")

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: { domain: string; dnsIp: string; projectsRoot: string; proxyPassword: string }
    }
    expect(config.setup.domain).toBe("local.test")
    expect(config.setup.dnsIp).toBe("127.0.0.1")
    expect(config.setup.projectsRoot).toBe(projectsRoot)
    expect(config.setup.proxyPassword).toBe("secret-password")

    expect(existsSync(join(stateDir, "ca", "ca.crt"))).toBe(true)
    expect(existsSync(projectsRoot)).toBe(true)
    expect(report.failed.length).toBe(0)
  })

  it("asks again when an answer is not accepted", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const answers = [
      "not a domain",
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath: join(directory, "flow.json"),
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("at least two parts")
    const config = JSON.parse(readFileSync(join(directory, "flow.json"), "utf8")) as {
      setup: { domain: string; proxyPassword?: string }
    }
    expect(config.setup.domain).toBe("local.test")
    expect(config.setup.proxyPassword).toBeUndefined()
  })

  it("changes nothing when the machine is already set up", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")

    // The first run has no DNS server yet: the wizard asks for the address.
    // The second one has one: the wizard asks whether it is the right one.
    // The second run does not ask about Docker: the answer of the first run
    // is remembered.
    const first = ["local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "", "n", "", "", "y", "n", "n"]
    const second = ["", "y", join(directory, "projects"), "443", "80", "", "", "n", "", "", "y", "n", "n"]
    const runs = [
      { answers: first, requirements: ["n"] },
      { answers: second, requirements: [], levels: [] },
    ]
    for (const run of runs) {
      const input = inputFrom(run.answers, { requirements: run.requirements })
      const { stream } = sink()
      await runWizard({
        input: input as unknown as NodeJS.ReadableStream,
        output: stream as unknown as NodeJS.WritableStream,
        configPath,
        stateDir,
        hostsPath: join(directory, "gh", "hosts.yml"),
        runner: withoutDockerOrNetwork,
        resolveDns,
        detectDns: () => undefined,
        machineIps: ["10.10.10.20"],
        startProxy,
      })
    }

    const config = JSON.parse(readFileSync(configPath, "utf8")) as { setup: Record<string, unknown> }
    expect(Object.keys(config.setup).length).toBe(5)
    expect(existsSync(join(stateDir, "ca", "ca.crt"))).toBe(true)
  })

  it("changes an answer that is already there when the human asks for it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    writeFileSync(
      configPath,
      JSON.stringify({ setup: { domain: "old.test", dnsIp: "127.0.0.1", projectsRoot: "/tmp" } }, null, 2),
    )

    const answers = [
      "new.test",
      "y",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: { domain: string; dnsIp: string }
    }
    expect(config.setup.domain).toBe("new.test")
    // The keys that the human did not touch stay as they are.
    expect(config.setup.dnsIp).toBe("127.0.0.1")
  })

  it("names the keys whose answer changed", () => {
    expect(changedKeys({ domain: "old.test", dnsIp: "127.0.0.1" }, { domain: "new.test" })).toEqual([
      "domain",
    ])
    expect(changedKeys({ domain: "old.test" }, { domain: "old.test" })).toEqual([])
    expect(changedKeys({ domain: "old.test" }, { dnsIp: "127.0.0.1" })).toEqual([])
  })

  it("says what is missing in the local DNS", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const answers = [
      "local.test",
      "n",
      "10.10.10.11",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath: join(directory, "flow.json"),
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      // The DNS server knows nothing about the domain.
      resolveDns: async () => {
        throw new Error("The name does not exist.")
      },
      detectDns: () => "127.0.0.1",
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const dns = report.warnings.find((warning) => warning.action === "dns")
    expect(dns).toBeTruthy()
    expect(dns?.detail).toContain("*.local.test")
    expect(dns?.detail).toContain("10.10.10.20")
  })
})

describe("the DNS server of the machine", () => {
  it("proposes the DNS server that it found and asks whether it is the right one", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      "local.test",
      "y",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => "10.10.10.11",
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("10.10.10.11")
    expect(text()).toContain("Is it the right one?")

    const config = JSON.parse(readFileSync(configPath, "utf8")) as { setup: { dnsIp?: string } }
    expect(config.setup.dnsIp).toBe("10.10.10.11")
  })

  it("writes nothing when the human does not confirm the DNS server", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      "local.test",
      "n",
      "",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => "10.10.10.11",
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("The DNS server of the machine is not changed.")

    const config = JSON.parse(readFileSync(configPath, "utf8")) as { setup: { dnsIp?: string } }
    // A value that the human never confirmed is never written.
    expect(config.setup.dnsIp).toBeUndefined()
  })

  it("writes the other address that the human gives", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      "local.test",
      "n",
      "10.10.10.99",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => "10.10.10.11",
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const config = JSON.parse(readFileSync(configPath, "utf8")) as { setup: { dnsIp?: string } }
    expect(config.setup.dnsIp).toBe("10.10.10.99")
  })

  it("keeps the DNS server that is already there", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    writeFileSync(
      configPath,
      JSON.stringify({ setup: { domain: "local.test", dnsIp: "10.10.10.11", projectsRoot: "/tmp" } }, null, 2),
    )
    const answers = [
      "",
      "y",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => "127.0.0.1",
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const config = JSON.parse(readFileSync(configPath, "utf8")) as { setup: { dnsIp?: string } }
    expect(config.setup.dnsIp).toBe("10.10.10.11")
  })
})

describe("the token of GitHub", () => {
  it("asks for the token with a hidden input and writes it into the file of the GitHub CLI", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const hostsPath = join(directory, "gh", "hosts.yml")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "ghp_secret",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath,
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("The GitHub token")
    // The report names the account of the token, never the token itself.
    expect(text()).toContain("my-user")
    expect(text()).not.toContain("ghp_secret")

    const hosts = readFileSync(hostsPath, "utf8")
    expect(hosts).toContain("github.com:")
    expect(hosts).toContain("    users:")
    expect(hosts).toContain("        my-user:")
    expect(hosts).toContain("            oauth_token: ghp_secret")
    // The file of the token belongs to the machine alone.
    expect(statSync(hostsPath).mode & 0o777).toBe(0o600)

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: { githubAccount?: string }
    }
    expect(config.setup.githubAccount).toBe("my-user")
  })

  it("replaces the account that is there when the token belongs to another one", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const hostsPath = join(directory, "gh", "hosts.yml")
    mkdirSync(join(directory, "gh"), { recursive: true })
    writeFileSync(
      hostsPath,
      "github.com:\n    users:\n        old-user:\n            oauth_token: ghp_old\n",
    )
    writeFileSync(
      configPath,
      JSON.stringify({ setup: { githubAccount: "old-user", projectsRoot: join(directory, "projects") } }),
    )
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "ghp_secret",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath,
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    // The account of the machine is the one of the new token.
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: { githubAccount?: string }
    }
    expect(config.setup.githubAccount).toBe("my-user")

    // The entry of the old account stays in the file of the GitHub CLI.
    const hosts = readFileSync(hostsPath, "utf8")
    expect(hosts).toContain("old-user:")
    expect(hosts).toContain("ghp_old")
    expect(hosts).toContain("my-user:")
  })

  it("writes the token of an organization under the organizations", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const hostsPath = join(directory, "gh", "hosts.yml")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "gho_secret",
      "my-org",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath,
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const hosts = readFileSync(hostsPath, "utf8")
    expect(hosts).toContain("    organizations:")
    expect(hosts).toContain("        my-org:")
    expect(hosts).toContain("            oauth_token: gho_secret")
    expect(hosts).not.toContain("users:")

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: { githubOrganization?: string }
    }
    expect(config.setup.githubOrganization).toBe("my-org")
  })

  it("keeps the token that is there when the answer is empty", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const hostsPath = join(directory, "gh", "hosts.yml")
    mkdirSync(join(directory, "gh"), { recursive: true })
    writeFileSync(
      hostsPath,
      "github.com:\n    users:\n        my-user:\n            oauth_token: ghp_old\n",
    )
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath,
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const hosts = readFileSync(hostsPath, "utf8")
    expect(hosts).toContain("oauth_token: ghp_old")
    expect(hosts).not.toContain("ghp_new")
  })

  it("says that a token does not work and writes nothing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const hostsPath = join(directory, "gh", "hosts.yml")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "ghp_secret",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath,
      runner: machineWithout(githubAnswer(JSON.stringify({ message: "Bad credentials" }), 401)),
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("did not accept")
    expect(text()).not.toContain("ghp_secret")
    expect(existsSync(hostsPath)).toBe(false)
  })
})

describe("the web UI of OpenCode", () => {
  it("asks whether it is served and writes the user name and the password", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "y",
      "flow",
      "secret-password",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("The web UI of OpenCode should be served under opencode.local.test")
    expect(text()).toContain("The user name of the web UI of OpenCode")
    expect(text()).toContain("The password of the web UI of OpenCode")
    // The password of the web UI never appears in the output.
    expect(text()).not.toContain("secret-password")

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: { webUiHost?: string; webUiUser?: string; webUiPassword?: string }
    }
    expect(config.setup.webUiHost).toBe("opencode.local.test")
    expect(config.setup.webUiUser).toBe("flow")
    expect(config.setup.webUiPassword).toBe("secret-password")

    // The file of the machine holds a password: it belongs to the human alone.
    expect(statSync(configPath).mode & 0o777).toBe(0o600)

    const webUi = report.done.find((entry) => entry.action === "web UI")
    expect(webUi).toBeTruthy()
    expect(webUi?.detail).toContain("opencode.local.test")
    expect(webUi?.detail).toContain("10.10.10.27:9999")
  })

  it("stores nothing when the human says that it is not served", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("The web UI of OpenCode should be served under opencode.local.test")
    // The user name and the password are not asked when the answer is no.
    expect(text()).not.toContain("The user name of the web UI of OpenCode")

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: Record<string, unknown>
    }
    expect(config.setup.webUiHost).toBeUndefined()
    expect(config.setup.webUiUser).toBeUndefined()
    expect(config.setup.webUiPassword).toBeUndefined()
  })

  it("keeps the password that is there when the answer is empty", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const first = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "y",
      "flow",
      "secret-password",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const second = ["", "y", "", "", "", "", "", "y", "", "", "", "", "y", "n", "n"]
    const runs = [
      { answers: first, requirements: ["n"] },
      { answers: second, requirements: [], levels: [] },
    ]
    for (const run of runs) {
      const input = inputFrom(run.answers, { requirements: run.requirements })
      const { stream } = sink()
      await runWizard({
        input: input as unknown as NodeJS.ReadableStream,
        output: stream as unknown as NodeJS.WritableStream,
        configPath,
        stateDir: join(directory, "state"),
        hostsPath: join(directory, "gh", "hosts.yml"),
        runner: withoutDockerOrNetwork,
        resolveDns,
        detectDns: () => undefined,
        machineIps: ["10.10.10.20"],
        startProxy,
      })
    }

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: { webUiHost?: string; webUiUser?: string; webUiPassword?: string }
    }
    expect(config.setup.webUiHost).toBe("opencode.local.test")
    expect(config.setup.webUiUser).toBe("flow")
    expect(config.setup.webUiPassword).toBe("secret-password")
  })

  it("takes the settings of the web UI away when the human says that it is not served", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          setup: {
            domain: "local.test",
            dnsIp: "127.0.0.1",
            projectsRoot: join(directory, "projects"),
            webUiHost: "opencode.local.test",
            webUiUser: "flow",
            webUiPassword: "secret-password",
          },
        },
        null,
        2,
      ),
    )
    const answers = [
      "",
      "y",
      "",
      "",
      "",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: Record<string, unknown>
    }
    expect(config.setup.webUiHost).toBeUndefined()
    expect(config.setup.webUiUser).toBeUndefined()
    expect(config.setup.webUiPassword).toBeUndefined()

    const webUi = report.done.find((entry) => entry.action === "web UI")
    expect(webUi?.detail).toContain("not served any more")
  })

  it("asks whether the web UI should be started when no web server answers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      // The web server of the machine does not answer.
      "y",
      "9999",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: machineRunner({ withoutWebServer: true }),
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("The web UI of OpenCode does not answer on this machine")
    expect(text()).toContain("Should it be started?")
    expect(text()).toContain("The port of the web server of the machine")
    // The human does not want the web UI under the subdomain.
    expect(text()).toContain("The web UI of OpenCode should be served under opencode.local.test")
  })

  it("changes nothing when there is no web UI and the human does not want one", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      // The human does not want the web UI to be started.
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: machineRunner({ withoutWebServer: true }),
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("Should it be started?")
    // There is no web UI: the wizard does not ask where it should be served.
    expect(text()).not.toContain("should be served under")

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: Record<string, unknown>
    }
    expect(config.setup.webUiHost).toBeUndefined()
    expect(config.setup.webUiUser).toBeUndefined()
    expect(config.setup.webUiPassword).toBeUndefined()
    expect(config.setup.webUiPort).toBeUndefined()
  })
})

describe("the requirements of the machine", () => {
  it("asks one question for every missing thing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      // The requirements of the machine come first.
      "n",
      "n",
      "n",
      "n",
      "n",
      "n",
      // The levels of the installation come next.
      "n",
      "n",
      "n",
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers, { requirements: [], levels: [] })
    const { stream, text } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: machineRunner({
        missing: [
          "git --version",
          "openssl version",
          "curl --version",
          "docker --version",
          "node --version",
          "bun --version",
          "deno --version",
          "npx --version",
          "opencode --version",
          OPENCODE_LOCAL_VERSION_COMMAND,
        ],
      }),
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    // Every missing thing is named with the command that installs it.
    expect(text()).toContain("git is missing")
    expect(text()).toContain("openssl is missing")
    expect(text()).toContain("curl is missing")
    expect(text()).toContain("Docker is missing")
    expect(text()).toContain("a runtime that understands TypeScript is missing")
    expect(text()).toContain("OpenCode is missing")
    expect(text()).toContain("get.docker.com")
    expect(text()).toContain("nodejs.org/install.sh")
    expect(text()).toContain("https://opencode.ai/install")

    // And every missing thing gets a question of its own.
    expect(text()).toContain("May git be installed?")
    expect(text()).toContain("May openssl be installed?")
    expect(text()).toContain("May curl be installed?")
    expect(text()).toContain("May Docker be installed with the official installation of Docker?")
    expect(text()).toContain("May Node be installed with the official script of Node?")
    expect(text()).toContain("May OpenCode be installed with the official installer?")

    // A missing thing is a question and not an error.
    expect(report.failed.length).toBe(0)
    const git = report.skipped.find((entry) => entry.action === "requirement git")
    expect(git?.detail).toContain("was not installed")
  })

  it("asks about the root user when the wizard does not run as the root user", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      // The requirements of the machine come first: Docker and the root
      // user are missing.
      "n",
      "n",
      // The levels of the installation come next.
      "n",
      "n",
      "n",
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers, { requirements: [], levels: [] })
    const { stream, text } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: machineRunner({ uid: 1000 }),
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    // The root user is named with what the machine cannot do without it.
    expect(text()).toContain("the root user is missing")
    expect(text()).toContain("80 and 443")
    // And it gets a question of its own.
    expect(text()).toContain("May the wizard run as the root user?")

    // The wizard says what it cannot do without the root user.
    const root = report.skipped.find((entry) => entry.action === "requirement root user")
    expect(root?.detail).toContain("80 and 443")
    expect(root?.detail).toContain("sudo bash install.sh --wizard")
    expect(report.failed.length).toBe(0)
  })

  it("does not ask again about a thing that the human said no to", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    // The second run finds the settings of the machine: it asks whether the
    // DNS server is the right one.
    const secondAnswers = [
      "",
      "y",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]

    const first = inputFrom(answers)
    const firstSink = sink()
    await runWizard({
      input: first as unknown as NodeJS.ReadableStream,
      output: firstSink.stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })
    expect(firstSink.text()).toContain("May Docker be installed")

    // The second run remembers the answer: it does not ask again.
    const second = inputFrom(secondAnswers, { requirements: [], levels: [] })
    const secondSink = sink()
    const report = await runWizard({
      input: second as unknown as NodeJS.ReadableStream,
      output: secondSink.stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(secondSink.text()).not.toContain("May Docker be installed")
    const docker = report.skipped.find((entry) => entry.action === "requirement docker")
    expect(docker?.detail).toContain("the human said no")
  })
})

describe("the requirement of OpenCode", () => {
  it("installs OpenCode with the official installer when the human says yes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    // The machine has no OpenCode, and the registry of npm has 2.7.0. The
    // first answer is the one about Docker, which is missing as well.
    const base = machineRunner({ npm: JSON.stringify({ version: "2.7.0" }) })
    let installed = false
    const runner: CommandRunner = async (command, options_) => {
      if (command === OPENCODE_INSTALL_COMMAND) {
        installed = true
        return { ok: true, exitCode: 0, output: "Downloading OpenCode 2.7.0...", timedOut: false }
      }
      if (command === OPENCODE_VERSION_COMMAND || command === OPENCODE_LOCAL_VERSION_COMMAND) {
        return installed
          ? { ok: true, exitCode: 0, output: "opencode v2.7.0", timedOut: false }
          : { ok: false, exitCode: 127, output: `${command}: command not found`, timedOut: false }
      }
      return base(command, options_)
    }
    const answers = ["local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "", "n", "", "", "y", "n", "n"]
    const input = inputFrom(answers, { requirements: ["n", "y"] })
    const { stream, text } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("May OpenCode be installed with the official installer?")
    const opencode = report.done.find((entry) => entry.action === "requirement opencode")
    expect(opencode?.detail).toContain("installed")
    expect(opencode?.detail).toContain("2.7.0")
    expect(report.failed.length).toBe(0)
    // The answer is remembered in the state directory of the machine.
    const remembered = JSON.parse(readFileSync(join(stateDir, "requirements.json"), "utf8")) as {
      answers: Record<string, { answer: string }>
    }
    expect(remembered.answers.opencode?.answer).toBe("yes")
  })

  it("does not ask about OpenCode that is present and up to date, and reports it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = ["local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "", "n", "", "", "y", "n", "n"]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    // The question is not asked, and the version that the machine has is in
    // the report.
    expect(text()).not.toContain("May OpenCode be installed")
    const opencode = report.skipped.find((entry) => entry.action === "requirement opencode")
    expect(opencode?.detail).toContain("up to date")
    expect(opencode?.detail).toContain("2.6.1")
  })

  it("asks about OpenCode that is older than the latest version and remembers the no", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    // The machine has 2.6.1, and the registry of npm has 2.7.0.
    const runner = machineRunner({ npm: JSON.stringify({ version: "2.7.0" }) })
    const answers = ["local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "", "n", "", "", "y", "n", "n"]
    const input = inputFrom(answers, { requirements: ["n", "n"] })
    const { stream, text } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("older than the latest version")
    expect(text()).toContain("May OpenCode be installed with the official installer?")
    const opencode = report.skipped.find((entry) => entry.action === "requirement opencode")
    expect(opencode?.detail).toContain("the human said no")
    // The answer is remembered in the state directory of the machine.
    const remembered = JSON.parse(readFileSync(join(stateDir, "requirements.json"), "utf8")) as {
      answers: Record<string, { answer: string }>
    }
    expect(remembered.answers.opencode?.answer).toBe("no")
  })

  it("runs the installer again without asking when the answer of yes is remembered", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    // The registry of npm has 2.8.0, so the OpenCode of the machine stays
    // older than the latest one, in both runs. The first answer of each run
    // is the one about Docker, which is missing as well.
    const runner = machineRunner({ npm: JSON.stringify({ version: "2.8.0" }) })
    const answers = ["local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "", "n", "", "", "y", "n", "n"]
    const secondAnswers = ["", "y", join(directory, "projects"), "443", "80", "", "", "n", "", "", "y", "n", "n"]

    const first = inputFrom(answers, { requirements: ["n", "y"] })
    const firstSink = sink()
    await runWizard({
      input: first as unknown as NodeJS.ReadableStream,
      output: firstSink.stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })
    expect(firstSink.text()).toContain("May OpenCode be installed")

    // The second run remembers the answer: it asks nothing and runs the
    // installer all the same.
    const second = inputFrom(secondAnswers, { requirements: [], levels: [] })
    const secondSink = sink()
    const report = await runWizard({
      input: second as unknown as NodeJS.ReadableStream,
      output: secondSink.stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(secondSink.text()).not.toContain("May OpenCode be installed")
    const opencode = report.done.find((entry) => entry.action === "requirement opencode")
    expect(opencode?.detail).toContain("installed")
  })

  it("reports the failure of the installer of OpenCode with its output", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    // The machine has no OpenCode, and the installer does not answer.
    const runner = machineRunner({
      npm: JSON.stringify({ version: "2.7.0" }),
      opencode: null,
      opencodeInstallerFails: true,
    })
    const answers = ["local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "", "n", "", "", "y", "n", "n"]
    const input = inputFrom(answers, { requirements: ["n", "y"] })
    const { stream } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const opencode = report.warnings.find((entry) => entry.action === "requirement opencode")
    expect(opencode?.detail).toContain("failed")
    expect(opencode?.detail).toContain("curl: (6) could not resolve opencode.ai")
    expect(report.failed.length).toBe(0)
  })
})

describe("the tools of the distribution", () => {
  /** The answers of the wizard, after the questions of the requirements. */
  function answersOf(directory: string): string[] {
    return [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
  }

  it("asks for git before any other question and installs it when the human says yes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    const commands: string[] = []
    // The machine has no git and no Docker: the wizard asks for git first.
    const input = inputFrom(answersOf(directory), { requirements: ["y", "n"] })
    const { stream, text } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: machineWithoutGit(commands),
      distribution: DEBIAN,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    // The question about git comes before every other question.
    expect(text()).toContain("May git be installed?")
    expect(text().indexOf("May git be installed?")).toBeLessThan(
      text().indexOf("May Docker be installed"),
    )
    // The package manager of the distribution ran, and nothing else did.
    expect(commands).toEqual(["apt-get update && apt-get install -y git"])
    // The wizard never calls sudo: the package manager runs with the rights
    // of the wizard.
    expect(commands[0]).not.toContain("sudo")
    // And the report says that git is installed.
    const git = report.done.find((entry) => entry.action === "requirement git")
    expect(git?.detail).toContain("installed")
    expect(report.failed.length).toBe(0)
  })

  it("does not install the tool when the human says no", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    const commands: string[] = []
    const input = inputFrom(answersOf(directory), { requirements: ["n", "n"] })
    const { stream } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: machineWithoutGit(commands),
      distribution: DEBIAN,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    // No package manager ran.
    expect(commands.length).toBe(0)
    const git = report.skipped.find((entry) => entry.action === "requirement git")
    expect(git?.detail).toContain("was not installed")
    // And the wizard says what the machine cannot do without it.
    expect(git?.detail).toContain("the worktree, the commits and the merge of a flow do not work")
    // The human has the command of the distribution in the report.
    expect(git?.detail).toContain("sudo apt install git")
  })

  it("reports the failure of the package manager with the reason", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    const commands: string[] = []
    const input = inputFrom(answersOf(directory), { requirements: ["y", "n"] })
    const { stream } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: machineWithoutGitAndFailing(commands),
      distribution: DEBIAN,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(commands.length).toBe(1)
    const git = report.warnings.find((entry) => entry.action === "requirement git")
    expect(git?.detail).toContain("failed")
    expect(git?.detail).toContain("Could not open lock file")
    // And the human has the command of the distribution in the report.
    expect(git?.detail).toContain("sudo apt install git")
    expect(report.failed.length).toBe(0)
  })

  it("does not ask again about a tool that the human said no to", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    const commands: string[] = []
    const first = inputFrom(answersOf(directory), { requirements: ["n", "n"] })
    const firstSink = sink()
    await runWizard({
      input: first as unknown as NodeJS.ReadableStream,
      output: firstSink.stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: machineWithoutGit(commands),
      distribution: DEBIAN,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })
    expect(firstSink.text()).toContain("May git be installed?")

    // The second run remembers the answer: it does not ask again, and it does
    // not install anything.
    const secondAnswers = [
      "",
      "y",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const second = inputFrom(secondAnswers, { requirements: [], levels: [] })
    const secondSink = sink()
    const report = await runWizard({
      input: second as unknown as NodeJS.ReadableStream,
      output: secondSink.stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: machineWithoutGit(commands),
      distribution: DEBIAN,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(secondSink.text()).not.toContain("May git be installed?")
    expect(commands.length).toBe(0)
    const git = report.skipped.find((entry) => entry.action === "requirement git")
    expect(git?.detail).toContain("the human said no")
  })
})

describe("the levels of the installation", () => {
  it("asks one question for every level", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    // Every level of the installation gets a question of its own.
    expect(text()).toContain("May the npm dependencies of the plugin be installed?")
    expect(text()).toContain("May the browsers of the e2e tests be installed?")
    expect(text()).toContain("May the system libraries of the browsers be installed?")
  })

  it("does not ask again about a level", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const secondAnswers = [
      "",
      "y",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]

    const first = inputFrom(answers)
    const firstSink = sink()
    await runWizard({
      input: first as unknown as NodeJS.ReadableStream,
      output: firstSink.stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })
    expect(firstSink.text()).toContain("May the browsers of the e2e tests be installed?")

    // The second run remembers the answers of the levels: it asks nothing
    // about them again.
    const second = inputFrom(secondAnswers, { requirements: [], levels: [] })
    const secondSink = sink()
    await runWizard({
      input: second as unknown as NodeJS.ReadableStream,
      output: secondSink.stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(secondSink.text()).not.toContain("May the browsers of the e2e tests be installed?")
    expect(secondSink.text()).not.toContain("May the system libraries of the browsers be installed?")
    // The answers of the levels live in the state directory of the machine.
    const levels = JSON.parse(readFileSync(join(stateDir, "levels.json"), "utf8")) as {
      answers: Record<string, { answer: string }>
    }
    expect(levels.answers.browsers?.answer).toBe("no")
    expect(levels.answers.browserLibraries?.answer).toBe("no")
  })
})

describe("the categories of the tests of the machine", () => {
  it("shows them and lets the human change them", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const answers = [
      "local.test",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "unit, e2e",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream, text } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    expect(text()).toContain("The categories of the tests that every project of the machine has")
    expect(text()).toContain("unit, e2e, integration, system")
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: { requiredTestCategories?: string[] }
    }
    expect(config.setup.requiredTestCategories).toEqual(["unit", "e2e"])
  })

  it("keeps the categories that are there when the answer is empty", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    writeFileSync(
      configPath,
      JSON.stringify({ setup: { domain: "local.test", requiredTestCategories: ["unit"] } }, null, 2),
    )
    const answers = [
      "",
      "127.0.0.1",
      join(directory, "projects"),
      "443",
      "80",
      "",
      "",
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = inputFrom(answers)
    const { stream } = sink()

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir: join(directory, "state"),
      hostsPath: join(directory, "gh", "hosts.yml"),
      runner: withoutDockerOrNetwork,
      resolveDns,
      detectDns: () => undefined,
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      setup: { requiredTestCategories?: string[] }
    }
    expect(config.setup.requiredTestCategories).toEqual(["unit"])
  })

  it("does not accept a name that is not a name", () => {
    expect(validateTestCategories("unit, e2e").ok).toBe(true)
    expect(validateTestCategories("unit, e2e tests").ok).toBe(false)
    expect(validateTestCategories("").ok).toBe(false)
  })
})
