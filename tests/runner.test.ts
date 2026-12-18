import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { runCommand } from "../runner.ts"

describe("the command runner", () => {
  it("names a missing working directory instead of failing to spawn the shell", async () => {
    const cwd = join(tmpdir(), `flow-missing-worktree-${randomUUID()}`)
    const result = await runCommand({ command: "npm test", cwd })

    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain(cwd)
    expect(result.output).toContain("does not exist")
  })
})
