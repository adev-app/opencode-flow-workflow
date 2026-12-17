import { Readable, Writable } from "node:stream"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { changedKeys, runWizard } from "../wizard.ts"
import { runShell, type CommandRunner } from "../runner.ts"

/**
 * A machine without Docker.
 *
 * The tests of the plugin never touch Docker: its commands are stubbed, so
 * that the tests need neither Docker nor the network. The other commands
 * run for real: openssl makes the certificate of the machine, and it is a
 * local program.
 */
const withoutDocker: CommandRunner = async (command, options) => {
  if (/^(docker|systemctl|service)\s/.test(command)) {
    return {
      ok: false,
      exitCode: 127,
      output: `${command}: command not found`,
      timedOut: false,
    }
  }
  return runShell(command, options)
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

    const answers = ["local.test", "127.0.0.1", projectsRoot, "443", "80", "secret-password", "y", "n", "n"]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
    const { stream, text } = sink()

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: stream as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
      runner: withoutDocker,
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
      runner: withoutDocker,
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
    const first = ["local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "y", "n", "n"]
    const second = ["", "y", join(directory, "projects"), "443", "80", "", "y", "n", "n"]
    for (const answers of [first, second]) {
      const input = Readable.from(answers.map((answer) => `${answer}\n`))
      const { stream } = sink()
      await runWizard({
        input: input as unknown as NodeJS.ReadableStream,
        output: stream as unknown as NodeJS.WritableStream,
        configPath,
        stateDir,
        runner: withoutDocker,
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
      runner: withoutDocker,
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
      runner: withoutDocker,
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
      runner: withoutDocker,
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
      runner: withoutDocker,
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
      runner: withoutDocker,
      resolveDns,
      detectDns: () => "127.0.0.1",
      machineIps: ["10.10.10.20"],
      startProxy,
    })

    const config = JSON.parse(readFileSync(configPath, "utf8")) as { setup: { dnsIp?: string } }
    expect(config.setup.dnsIp).toBe("10.10.10.11")
  })
})
