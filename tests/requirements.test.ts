import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  DOCKER_INSTALL_COMMAND,
  NODE_INSTALL_COMMAND,
  checkRequirements,
  describeRequirement,
  installNodeOfficial,
  readRequirementAnswers,
  rememberRequirementAnswer,
} from "../requirements.ts"
import type { CommandRunner } from "../runner.ts"

/**
 * A machine with the tools it has.
 *
 * The tests never touch the machine they run on: the runner answers with the
 * tools of the machine that the test describes.
 */
function machineWith(tools: Record<string, string>): CommandRunner {
  return async (command) => {
    const output = tools[command]
    if (output === undefined) {
      return {
        ok: false,
        exitCode: 127,
        output: `${command}: command not found`,
        timedOut: false,
      }
    }
    return { ok: true, exitCode: 0, output, timedOut: false }
  }
}

/** A machine with every tool that the wizard needs. */
const everything = {
  "git --version": "git version 2.43.0",
  "openssl version": "OpenSSL 3.0.13 27 Jan 2024",
  "curl --version": "curl 8.5.0",
  "docker --version": "Docker version 27.1.1, build 1234abcd",
  "node --version": "v22.6.0",
}

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "flow-requirements-"))
}

describe("the requirements of the machine", () => {
  it("finds every tool of a machine that has them all", async () => {
    const checks = await checkRequirements(machineWith(everything), { uid: 0 })
    expect(checks.length).toBe(6)
    expect(checks.filter((check) => !check.present).length).toBe(0)
    expect(checks.map((check) => check.key)).toEqual([
      "git",
      "openssl",
      "curl",
      "docker",
      "typescript",
      "root",
    ])
    const docker = checks.find((check) => check.key === "docker")
    expect(docker?.detail).toContain("27.1.1")
  })

  it("names the tool that is missing with the command that installs it", async () => {
    const tools: Record<string, string> = { ...everything }
    delete tools["docker --version"]
    const checks = await checkRequirements(machineWith(tools), { uid: 0 })
    const missing = checks.filter((check) => !check.present)
    expect(missing.length).toBe(1)
    expect(missing[0]?.key).toBe("docker")
    const described = describeRequirement(missing[0]!)
    expect(described).toContain("Docker is missing")
    expect(described).toContain("the previews of the machine cannot be built")
    expect(described).toContain(DOCKER_INSTALL_COMMAND)
  })

  it("finds the runtime of TypeScript with bun, node, deno or npx", async () => {
    const bun = await checkRequirements(
      machineWith({ ...everything, "bun --version": "1.1.20" }),
      { uid: 0 },
    )
    expect(bun.find((check) => check.key === "typescript")?.present).toBe(true)

    const deno = await checkRequirements(
      machineWith({ ...everything, "deno --version": "deno 1.46.3" }),
      { uid: 0 },
    )
    expect(deno.find((check) => check.key === "typescript")?.present).toBe(true)

    const npx = await checkRequirements(machineWith({ ...everything, "npx --version": "10.5.0" }), {
      uid: 0,
    })
    expect(npx.find((check) => check.key === "typescript")?.present).toBe(true)
  })

  it("takes node 22.6 or newer for the TypeScript of the plugin", async () => {
    const old = await checkRequirements(
      machineWith({ ...everything, "node --version": "v22.5.0" }),
      { uid: 0 },
    )
    const runtime = old.find((check) => check.key === "typescript")
    expect(runtime?.present).toBe(false)
    expect(runtime?.detail).toContain("22.6")
    expect(describeRequirement(runtime!)).toContain(NODE_INSTALL_COMMAND)
  })

  it("says that the runtime of TypeScript is missing", async () => {
    const tools: Record<string, string> = { ...everything }
    delete tools["node --version"]
    const checks = await checkRequirements(machineWith(tools), { uid: 0 })
    const runtime = checks.find((check) => check.key === "typescript")
    expect(runtime?.present).toBe(false)
    expect(runtime?.question).toContain("official script of Node")
  })

  it("asks for the root user of the trust store and of the ports", async () => {
    const withRoot = await checkRequirements(machineWith(everything), { uid: 0 })
    expect(withRoot.find((check) => check.key === "root")?.present).toBe(true)

    const withoutRoot = await checkRequirements(machineWith(everything), { uid: 1000 })
    const root = withoutRoot.find((check) => check.key === "root")
    expect(root?.present).toBe(false)
    expect(root?.purpose).toContain("80 and 443")
    expect(describeRequirement(root!)).toContain("sudo bash install.sh --wizard")
  })

  it("installs Node with the official script of Node", async () => {
    const commands: string[] = []
    const runner: CommandRunner = async (command) => {
      commands.push(command)
      return { ok: true, exitCode: 0, output: "v22.6.0", timedOut: false }
    }
    const install = await installNodeOfficial(runner, { uid: 0 })
    expect(install.ok).toBe(true)
    expect(commands[0]).toBe(NODE_INSTALL_COMMAND)
    expect(commands[0]).toContain("https://nodejs.org/install.sh")
  })

  it("says that the installation of Node needs the root user", async () => {
    const install = await installNodeOfficial(machineWith(everything), { uid: 1000 })
    expect(install.ok).toBe(false)
    expect(install.detail).toContain("root user")
    expect(install.detail).toContain(NODE_INSTALL_COMMAND)
  })

  it("remembers the answers of the human", () => {
    const stateDir = temporaryDirectory()
    expect(readRequirementAnswers(stateDir).docker).toBeUndefined()
    rememberRequirementAnswer(stateDir, "docker", "no", new Date("2026-12-17T10:00:00Z"))
    const answers = readRequirementAnswers(stateDir)
    expect(answers.docker?.answer).toBe("no")
    expect(answers.docker?.at).toBe("2026-12-17T10:00:00.000Z")
  })
})
