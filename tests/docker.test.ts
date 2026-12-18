import { describe, expect, it } from "vitest"
import { detectDocker, ensureDockerNetwork, startDockerDaemon } from "../setup.ts"
import type { CommandRunner } from "../runner.ts"
import type { CommandResult } from "../types.ts"

function result(ok: boolean, output = ""): CommandResult {
  return { ok, exitCode: ok ? 0 : 1, output, timedOut: false }
}

/** A runner that answers like a machine with a known state of Docker. */
function stubbed(answers: Record<string, CommandResult>): { runner: CommandRunner; calls: string[] } {
  const calls: string[] = []
  const runner: CommandRunner = async (command) => {
    calls.push(command)
    for (const [prefix, answer] of Object.entries(answers)) {
      if (command.startsWith(prefix)) return answer
    }
    return result(false, `unknown command: ${command}`)
  }
  return { runner, calls }
}

describe("the detection of Docker", () => {
  it("says that Docker is not on the machine", async () => {
    const { runner } = stubbed({
      "docker --version": result(false, "docker: command not found"),
    })
    const state = await detectDocker(runner)
    expect(state.installed).toBe(false)
    expect(state.running).toBe(false)
    expect(state.detail).toContain("not on this machine")
  })

  it("says that Docker is installed but that its daemon does not answer", async () => {
    const { runner } = stubbed({
      "docker --version": result(true, "Docker version 27.0.0"),
      "docker info": result(false, "Cannot connect to the Docker daemon"),
    })
    const state = await detectDocker(runner)
    expect(state.installed).toBe(true)
    expect(state.running).toBe(false)
    expect(state.version).toContain("27.0.0")
    expect(state.detail).toContain("does not answer")
  })

  it("says that Docker is running", async () => {
    const { runner } = stubbed({
      "docker --version": result(true, "Docker version 27.0.0"),
      "docker info": result(true, "Server Version: 27.0.0"),
    })
    const state = await detectDocker(runner)
    expect(state.installed).toBe(true)
    expect(state.running).toBe(true)
  })

  it("starts the daemon with systemd and checks it", async () => {
    const { runner, calls } = stubbed({
      "systemctl enable --now docker": result(true),
      "docker info": result(true, "Server Version: 27.0.0"),
    })
    const started = await startDockerDaemon(runner)
    expect(started.ok).toBe(true)
    expect(calls).toContain("systemctl enable --now docker")
    expect(calls).toContain("docker info")
  })

  it("falls back to the service command", async () => {
    const { runner, calls } = stubbed({
      "systemctl enable --now docker": result(false, "not a systemd system"),
      "service docker start": result(true),
      "docker info": result(true, "Server Version: 27.0.0"),
    })
    const started = await startDockerDaemon(runner)
    expect(started.ok).toBe(true)
    expect(calls).toContain("service docker start")
  })

  it("says what to do when the daemon cannot be started", async () => {
    const { runner } = stubbed({
      "systemctl enable --now docker": result(false, "not a systemd system"),
      "service docker start": result(false, "no service"),
    })
    const started = await startDockerDaemon(runner)
    expect(started.ok).toBe(false)
    expect(started.detail).toContain("systemctl enable --now docker")
  })

  it("creates the network of the previews only once", async () => {
    const { runner, calls } = stubbed({
      "docker network inspect": result(false, "not found"),
      "docker network create": result(true, "flow-preview"),
    })
    const first = await ensureDockerNetwork("flow-preview", runner)
    expect(first.created).toBe(true)
    expect(calls.some((call) => call.startsWith("docker network create"))).toBe(true)

    const { runner: secondRunner } = stubbed({
      "docker network inspect": result(true, "[]"),
    })
    const second = await ensureDockerNetwork("flow-preview", secondRunner)
    expect(second.created).toBe(false)
    expect(second.ok).toBe(true)
  })
})
