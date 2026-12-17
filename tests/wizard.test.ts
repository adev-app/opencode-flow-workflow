import { Readable, Writable } from "node:stream"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { changedKeys, runWizard } from "../wizard.ts"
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
 */
function machineWithout(github = githubAnswer(JSON.stringify({ login: "my-user" }), 200, { "x-oauth-scopes": "repo, read:org" })): CommandRunner {
  return async (command, options) => {
    if (/^(docker|systemctl|service)\s/.test(command)) {
      return {
        ok: false,
        exitCode: 127,
        output: `${command}: command not found`,
        timedOut: false,
      }
    }
    if (command.startsWith("curl")) {
      return {
        ok: true,
        exitCode: 0,
        output: github,
        timedOut: false,
      }
    }
    return runShell(command, options)
  }
}

const withoutDockerOrNetwork = machineWithout()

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

    const answers = ["local.test", "127.0.0.1", projectsRoot, "443", "80", "secret-password", "n", "", "", "y", "n", "n"]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
    const first = ["local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "n", "", "", "y", "n", "n"]
    const second = ["", "y", join(directory, "projects"), "443", "80", "", "n", "", "", "y", "n", "n"]
    for (const answers of [first, second]) {
      const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "ghp_secret",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "ghp_secret",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "gho_secret",
      "my-org",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "ghp_secret",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "y",
      "flow",
      "secret-password",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "y",
      "flow",
      "secret-password",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const second = ["", "y", "", "", "", "", "y", "", "", "", "", "y", "n", "n"]
    for (const answers of [first, second]) {
      const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
      "n",
      "",
      "",
      "y",
      "n",
      "n",
    ]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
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
})
