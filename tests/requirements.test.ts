import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  DOCKER_INSTALL_COMMAND,
  NODE_INSTALL_COMMAND,
  OPENCODE_INSTALL_COMMAND,
  OPENCODE_LATEST_COMMAND,
  OPENCODE_LOCAL_VERSION_COMMAND,
  checkRequirements,
  compareVersions,
  describeRequirement,
  installDistributionTool,
  installNodeOfficial,
  installOpencodeOfficial,
  latestOpencodeVersion,
  opencodeVersion,
  parseOpencodeVersion,
  readRequirementAnswers,
  rememberRequirementAnswer,
} from "../requirements.ts"
import { packageManagerInstallCommand, type Distribution, type DistributionFamily } from "../distribution.ts"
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

/** The manifest of the npm registry, for the version of OpenCode that is out. */
function npmRegistry(version: string): string {
  return JSON.stringify({ name: "opencode-ai", version })
}

/** A machine with every tool that the wizard needs. */
const everything = {
  "git --version": "git version 2.43.0",
  "openssl version": "OpenSSL 3.0.13 27 Jan 2024",
  "curl --version": "curl 8.5.0",
  "docker --version": "Docker version 27.1.1, build 1234abcd",
  "node --version": "v22.6.0",
  "opencode --version": "opencode v2.6.1",
  [OPENCODE_LOCAL_VERSION_COMMAND]: "opencode v2.6.1",
  [OPENCODE_LATEST_COMMAND]: npmRegistry("2.6.1"),
}

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "flow-requirements-"))
}

/** The distribution of the tests. The command of its package manager is known. */
const DEBIAN: Distribution = { name: "Debian GNU/Linux", id: "debian", family: "debian" }

describe("the tools of the distribution", () => {
  it("knows the command of every family of the distribution", () => {
    const families: { family: DistributionFamily; command: string }[] = [
      { family: "debian", command: "apt-get update && apt-get install -y git" },
      { family: "rhel", command: "dnf install -y git" },
      { family: "alpine", command: "apk add --no-cache git" },
      { family: "suse", command: "zypper --non-interactive install git" },
      { family: "arch", command: "pacman -S --noconfirm git" },
    ]
    for (const entry of families) {
      const distribution: Distribution = {
        name: entry.family,
        id: entry.family,
        family: entry.family,
      }
      expect(packageManagerInstallCommand(distribution, "git")).toBe(entry.command)
    }
    // A distribution whose package manager the wizard does not know has no
    // command.
    expect(
      packageManagerInstallCommand({ name: "Other", id: "other", family: "other" }, "git"),
    ).toBeUndefined()
    expect(packageManagerInstallCommand(undefined, "git")).toBeUndefined()
  })

  it("asks for every missing tool of the distribution with a question of its own", async () => {
    const tools: Record<string, string> = { ...everything }
    delete tools["git --version"]
    delete tools["openssl version"]
    delete tools["curl --version"]
    const checks = await checkRequirements(machineWith(tools), { uid: 0, distribution: DEBIAN })

    const missing = checks.filter((check) => !check.present)
    expect(missing.map((check) => check.key)).toEqual(["git", "openssl", "curl"])
    expect(missing.map((check) => check.question)).toEqual([
      "May git be installed?",
      "May openssl be installed?",
      "May curl be installed?",
    ])
    for (const check of missing) {
      // Every one of them comes with the package manager of the distribution.
      expect(check.install).toBe("distribution")
      expect(check.installCommand).toContain("apt-get install -y")
      // The wizard never calls sudo: the package manager runs with the rights
      // of the wizard.
      expect(check.installCommand).not.toContain("sudo")
      // And the human has the command of the distribution in the report.
      expect(check.manualSteps.join(" ")).toContain("sudo apt install")
    }
  })

  it("runs the command of the package manager of the distribution", async () => {
    const commands: string[] = []
    const runner: CommandRunner = async (command) => {
      commands.push(command)
      if (command === "git --version") {
        return { ok: true, exitCode: 0, output: "git version 2.43.0", timedOut: false }
      }
      return { ok: true, exitCode: 0, output: "", timedOut: false }
    }

    const install = await installDistributionTool("git", runner, { distribution: DEBIAN })
    expect(install.ok).toBe(true)
    expect(commands[0]).toBe("apt-get update && apt-get install -y git")
    expect(commands[0]).not.toContain("sudo")
    expect(install.detail).toContain("installed")
    expect(install.detail).toContain("2.43.0")
  })

  it("says that the installation failed and shows the reason", async () => {
    const runner: CommandRunner = async (command) => {
      if (command.startsWith("apt-get")) {
        return {
          ok: false,
          exitCode: 100,
          output: "E: Could not open lock file /var/lib/dpkg/lock-frontend",
          timedOut: false,
        }
      }
      return machineWith(everything)(command)
    }

    const install = await installDistributionTool("git", runner, { distribution: DEBIAN })
    expect(install.ok).toBe(false)
    expect(install.detail).toContain("failed")
    expect(install.detail).toContain("Could not open lock file")
  })

  it("says that the package manager is not there at all", async () => {
    const runner: CommandRunner = async (command) => ({
      ok: false,
      exitCode: 127,
      output: `${command}: command not found`,
      timedOut: false,
    })

    const install = await installDistributionTool("curl", runner, { distribution: DEBIAN })
    expect(install.ok).toBe(false)
    expect(install.detail).toContain("failed")
    expect(install.detail).toContain("command not found")
  })

  it("does not run a package manager that the wizard does not know", async () => {
    const commands: string[] = []
    const runner: CommandRunner = async (command) => {
      commands.push(command)
      return { ok: true, exitCode: 0, output: "", timedOut: false }
    }

    const install = await installDistributionTool(
      "git",
      runner,
      { distribution: { name: "Other", id: "other", family: "other" } },
    )
    expect(install.ok).toBe(false)
    expect(install.detail).toContain("not known")
    // No command of the distribution ran.
    expect(commands.length).toBe(0)
  })
})

describe("the requirements of the machine", () => {
  it("finds every tool of a machine that has them all", async () => {
    const checks = await checkRequirements(machineWith(everything), { uid: 0 })
    expect(checks.length).toBe(7)
    expect(checks.filter((check) => !check.present).length).toBe(0)
    expect(checks.map((check) => check.key)).toEqual([
      "git",
      "openssl",
      "curl",
      "docker",
      "typescript",
      "opencode",
      "root",
    ])
    const docker = checks.find((check) => check.key === "docker")
    expect(docker?.detail).toContain("27.1.1")
    const opencode = checks.find((check) => check.key === "opencode")
    expect(opencode?.detail).toContain("2.6.1")
    expect(opencode?.detail).toContain("the latest version is 2.6.1")
    expect(opencode?.outdated).toBe(false)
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

  it("reads the version of OpenCode the way the vendor prints it", () => {
    expect(parseOpencodeVersion("opencode v2.6.1")).toBe("2.6.1")
    expect(parseOpencodeVersion("opencode 2.6.1")).toBe("2.6.1")
    expect(parseOpencodeVersion("2.6.1")).toBe("2.6.1")
    expect(parseOpencodeVersion("opencode")).toBeUndefined()
    expect(parseOpencodeVersion("")).toBeUndefined()
  })

  it("compares the versions of OpenCode as numbers and not as text", () => {
    expect(compareVersions("2.6.1", "2.6.1")).toBe(0)
    expect(compareVersions("2.6.1", "2.7.0")).toBeLessThan(0)
    expect(compareVersions("2.10.0", "2.9.0")).toBeGreaterThan(0)
    expect(compareVersions("3.0.0", "2.99.99")).toBeGreaterThan(0)
    expect(compareVersions("1.2.3", "1.2.4")).toBeLessThan(0)
  })

  it("finds OpenCode on the PATH or in the folder of the installer", async () => {
    const onPath = await checkRequirements(machineWith(everything), { uid: 0 })
    const check = onPath.find((item) => item.key === "opencode")
    expect(check?.present).toBe(true)
    expect(check?.question).toBe("May OpenCode be installed with the official installer?")
    expect(check?.installCommand).toBe(OPENCODE_INSTALL_COMMAND)
    expect(check?.installCommand).toContain("https://opencode.ai/install")

    // The installer of OpenCode puts the binary into ~/.opencode/bin, and a
    // non-interactive shell does not always have that folder on its PATH.
    const tools: Record<string, string> = { ...everything }
    delete tools["opencode --version"]
    const local = await checkRequirements(machineWith(tools), { uid: 0 })
    const localCheck = local.find((item) => item.key === "opencode")
    expect(localCheck?.present).toBe(true)
    expect(localCheck?.detail).toContain("2.6.1")
  })

  it("reports OpenCode as missing when there is none", async () => {
    const tools: Record<string, string> = { ...everything }
    delete tools["opencode --version"]
    delete tools[OPENCODE_LOCAL_VERSION_COMMAND]
    const checks = await checkRequirements(machineWith(tools), { uid: 0 })
    const missing = checks.filter((check) => !check.present)
    expect(missing.map((check) => check.key)).toEqual(["opencode"])
    const described = describeRequirement(missing[0]!)
    expect(described).toContain("OpenCode is missing")
    expect(described).toContain(OPENCODE_INSTALL_COMMAND)
    // The registry was asked all the same, and its version is reported.
    expect(checks.find((check) => check.key === "opencode")?.detail).toContain(
      "the latest version is 2.6.1",
    )
  })

  it("degrades to an unknown latest version when the registry of npm does not answer", async () => {
    const base = machineWith(everything)
    const runner: CommandRunner = async (command) => {
      if (command === OPENCODE_LATEST_COMMAND) {
        return { ok: false, exitCode: 7, output: "curl: (7) Failed to connect", timedOut: false }
      }
      return base(command)
    }
    const checks = await checkRequirements(runner, { uid: 0 })
    const opencode = checks.find((check) => check.key === "opencode")
    // The check does not fail when the network does: OpenCode is there, and
    // the latest version is unknown.
    expect(opencode?.present).toBe(true)
    expect(opencode?.detail).toContain("the latest version is unknown")
    // An unknown latest version is not an older one: the wizard does not ask.
    expect(opencode?.outdated).toBe(false)
  })

  it("degrades to an unknown latest version when the registry answers with something else", async () => {
    const latest = await latestOpencodeVersion(machineWith({ [OPENCODE_LATEST_COMMAND]: "not json" }))
    expect(latest.ok).toBe(false)
    expect(latest.detail).toBe("the latest version is unknown")
    const empty = await latestOpencodeVersion(
      machineWith({ [OPENCODE_LATEST_COMMAND]: JSON.stringify({ name: "opencode-ai" }) }),
    )
    expect(empty.ok).toBe(false)
  })

  it("asks about OpenCode when it is older than the latest version", async () => {
    const tools = { ...everything, [OPENCODE_LATEST_COMMAND]: npmRegistry("2.7.0") }
    const checks = await checkRequirements(machineWith(tools), { uid: 0 })
    const opencode = checks.find((check) => check.key === "opencode")
    expect(opencode?.present).toBe(true)
    expect(opencode?.outdated).toBe(true)
    const described = describeRequirement(opencode!)
    expect(described).toContain("older than the latest version")
    expect(described).toContain("2.6.1")
    expect(described).toContain("2.7.0")
    expect(described).toContain(OPENCODE_INSTALL_COMMAND)
    // The question is the same as the one for a missing OpenCode.
    expect(opencode?.question).toBe("May OpenCode be installed with the official installer?")
  })

  it("installs OpenCode with the official installer and reports the version", async () => {
    const commands: string[] = []
    const runner: CommandRunner = async (command) => {
      commands.push(command)
      if (command === OPENCODE_INSTALL_COMMAND) {
        return { ok: true, exitCode: 0, output: "Downloading OpenCode 2.7.0...", timedOut: false }
      }
      // The binary is not on the PATH of the shell that ran the installer,
      // but the machine finds it in ~/.opencode/bin.
      if (command === "opencode --version") {
        return { ok: false, exitCode: 127, output: "opencode --version: command not found", timedOut: false }
      }
      return { ok: true, exitCode: 0, output: "opencode v2.7.0", timedOut: false }
    }
    const install = await installOpencodeOfficial(runner)
    expect(install.ok).toBe(true)
    expect(commands[0]).toBe(OPENCODE_INSTALL_COMMAND)
    expect(install.detail).toContain("installed")
    expect(install.detail).toContain("2.7.0")
  })

  it("says that the installer of OpenCode failed and shows its output", async () => {
    const runner: CommandRunner = async (command) => {
      if (command === OPENCODE_INSTALL_COMMAND) {
        return { ok: false, exitCode: 1, output: "curl: (6) could not resolve opencode.ai", timedOut: false }
      }
      return machineWith(everything)(command)
    }
    const install = await installOpencodeOfficial(runner)
    expect(install.ok).toBe(false)
    expect(install.detail).toContain("failed")
    expect(install.detail).toContain("curl: (6) could not resolve opencode.ai")
  })

  it("says that OpenCode was installed when the machine does not find it yet", async () => {
    const runner: CommandRunner = async (command) => {
      if (command === OPENCODE_INSTALL_COMMAND) {
        return { ok: true, exitCode: 0, output: "Downloading OpenCode 2.7.0...", timedOut: false }
      }
      // Neither the PATH nor ~/.opencode/bin has the binary yet.
      if (command === "opencode --version" || command === OPENCODE_LOCAL_VERSION_COMMAND) {
        return { ok: false, exitCode: 127, output: `${command}: command not found`, timedOut: false }
      }
      return machineWith(everything)(command)
    }
    const install = await installOpencodeOfficial(runner)
    expect(install.ok).toBe(false)
    expect(install.detail).toContain("does not find it yet")
  })

  it("finds the version of OpenCode in the folder of the installer when the PATH does not have it", async () => {
    const tools: Record<string, string> = { ...everything }
    delete tools["opencode --version"]
    const version = await opencodeVersion(machineWith(tools))
    expect(version.ok).toBe(true)
    expect(version.version).toBe("2.6.1")
  })

  it("remembers the answers of the human", () => {
    const stateDir = temporaryDirectory()
    expect(readRequirementAnswers(stateDir).docker).toBeUndefined()
    rememberRequirementAnswer(stateDir, "docker", "no", new Date("2026-12-17T10:00:00Z"))
    const answers = readRequirementAnswers(stateDir)
    expect(answers.docker?.answer).toBe("no")
    expect(answers.docker?.at).toBe("2026-12-17T10:00:00.000Z")
  })

  it("remembers the answer about OpenCode like the answers to the other requirements", () => {
    const stateDir = temporaryDirectory()
    expect(readRequirementAnswers(stateDir).opencode).toBeUndefined()
    rememberRequirementAnswer(stateDir, "opencode", "yes", new Date("2026-12-18T10:00:00Z"))
    const answers = readRequirementAnswers(stateDir)
    expect(answers.opencode?.answer).toBe("yes")
    expect(answers.opencode?.at).toBe("2026-12-18T10:00:00.000Z")
  })
})
