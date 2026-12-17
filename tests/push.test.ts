import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { mayPushMerge, pushMerge } from "../flow.ts"
import type { CommandRunner } from "../runner.ts"
import type { CommandResult } from "../types.ts"

/**
 * The push of the merge.
 *
 * The push is the only automatic action on a remote, and it happens only
 * when the reviewer approved the change, the merge landed on the base branch
 * and the project has a remote.
 */
describe("the push of the merge", () => {
  it("pushes only when everything is there", () => {
    const decision = mayPushMerge({
      approved: true,
      merged: true,
      hasRemote: true,
      hasToken: true,
    })
    expect(decision.ok).toBe(true)
  })

  it("pushes nothing without the approval of the reviewer", () => {
    const decision = mayPushMerge({
      approved: false,
      merged: true,
      hasRemote: true,
      hasToken: true,
    })
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain("reviewer")
  })

  it("pushes nothing when the merge did not land", () => {
    const decision = mayPushMerge({
      approved: true,
      merged: false,
      hasRemote: true,
      hasToken: true,
    })
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain("not merged")
  })

  it("pushes nothing without a remote", () => {
    const decision = mayPushMerge({
      approved: true,
      merged: true,
      hasRemote: false,
      hasToken: true,
    })
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain("no remote")
  })

  it("pushes nothing without a token", () => {
    const decision = mayPushMerge({
      approved: true,
      merged: true,
      hasRemote: true,
      hasToken: false,
    })
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain("token")
  })
})

/** The commands of git, stubbed. */
function stubbedGit(remote = "https://github.com/owner/app.git"): {
  runner: CommandRunner
  calls: string[]
} {
  const calls: string[] = []
  const runner: CommandRunner = async (command): Promise<CommandResult> => {
    calls.push(command)
    if (command.includes("'remote' 'get-url' 'origin'")) {
      return { ok: true, exitCode: 0, output: remote, timedOut: false }
    }
    return { ok: true, exitCode: 0, output: "", timedOut: false }
  }
  return { runner, calls }
}

describe("the push of the merge of a flow", () => {
  it("pushes the base branch and nothing else", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-push-"))
    const { runner, calls } = stubbedGit()
    const report = await pushMerge({
      dir,
      branch: "main",
      approved: true,
      merged: true,
      token: "ghp_secret",
      runner,
    })
    expect(report.pushed).toBe(true)
    const push = calls.find((call) => call.includes("'push'"))
    expect(push).toContain("'origin'")
    expect(push).toContain("'main'")
    // The push never rewrites the history and never pushes a tag.
    expect(push).not.toContain("--force")
    expect(push).not.toContain("--tags")
    // The token never appears in the command.
    expect(push).not.toContain("ghp_secret")
  })

  it("pushes nothing when the reviewer did not approve the change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-push-"))
    const { runner, calls } = stubbedGit()
    const report = await pushMerge({
      dir,
      branch: "main",
      approved: false,
      merged: true,
      token: "ghp_secret",
      runner,
    })
    expect(report.pushed).toBe(false)
    expect(report.detail).toContain("reviewer")
    expect(calls.some((call) => call.includes("'push'"))).toBe(false)
  })

  it("pushes nothing when the merge did not land", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-push-"))
    const { runner, calls } = stubbedGit()
    const report = await pushMerge({
      dir,
      branch: "main",
      approved: true,
      merged: false,
      token: "ghp_secret",
      runner,
    })
    expect(report.pushed).toBe(false)
    expect(report.detail).toContain("not merged")
    expect(calls.some((call) => call.includes("'push'"))).toBe(false)
  })

  it("pushes nothing when the project has no remote", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-push-"))
    const { runner, calls } = stubbedGit("")
    const report = await pushMerge({
      dir,
      branch: "main",
      approved: true,
      merged: true,
      token: "ghp_secret",
      runner,
    })
    expect(report.pushed).toBe(false)
    expect(report.detail).toContain("no remote")
    expect(calls.some((call) => call.includes("'push'"))).toBe(false)
  })

  it("pushes nothing without a token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-push-"))
    const { runner, calls } = stubbedGit()
    const report = await pushMerge({
      dir,
      branch: "main",
      approved: true,
      merged: true,
      runner,
    })
    expect(report.pushed).toBe(false)
    expect(report.detail).toContain("token")
    expect(calls.some((call) => call.includes("'push'"))).toBe(false)
  })
})
