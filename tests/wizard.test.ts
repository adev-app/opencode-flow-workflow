import { Readable, Writable } from "node:stream"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { runWizard } from "../wizard.ts"

describe("the guided setup of the machine", () => {
  it("asks for the answers, writes them and creates the certificate", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-wizard-"))
    const configPath = join(directory, "flow.json")
    const stateDir = join(directory, "state")
    const projectsRoot = join(directory, "projects")

    const answers = ["local.test", "127.0.0.1", projectsRoot, "443", "80", "secret-password", "y", "n", "n"]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
    let output = ""
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        output += chunk.toString()
        callback()
      },
    })

    const report = await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: sink as unknown as NodeJS.WritableStream,
      configPath,
      stateDir,
    })

    expect(output).toContain("The local domain of the machine")
    expect(output).toContain("The IP of the local DNS server")
    expect(output).toContain("The folder that holds the projects")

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
    const answers = ["not a domain", "local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "y", "n", "n"]
    const input = Readable.from(answers.map((answer) => `${answer}\n`))
    let output = ""
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        output += chunk.toString()
        callback()
      },
    })

    await runWizard({
      input: input as unknown as NodeJS.ReadableStream,
      output: sink as unknown as NodeJS.WritableStream,
      configPath: join(directory, "flow.json"),
      stateDir: join(directory, "state"),
    })

    expect(output).toContain("at least two parts")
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

    const first = ["local.test", "127.0.0.1", join(directory, "projects"), "443", "80", "", "y", "n", "n"]
    for (const answers of [first, first]) {
      const input = Readable.from(answers.map((answer) => `${answer}\n`))
      const sink = new Writable({
        write(_chunk, _encoding, callback) {
          callback()
        },
      })
      await runWizard({
        input: input as unknown as NodeJS.ReadableStream,
        output: sink as unknown as NodeJS.WritableStream,
        configPath,
        stateDir,
      })
    }

    const config = JSON.parse(readFileSync(configPath, "utf8")) as { setup: Record<string, unknown> }
    expect(Object.keys(config.setup).length).toBe(5)
    expect(existsSync(join(stateDir, "ca", "ca.crt"))).toBe(true)
  })
})
