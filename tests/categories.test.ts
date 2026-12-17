import { describe, expect, it } from "vitest"
import { runTestCategories, testFixPrompt } from "../flow.ts"
import type { CommandRunner } from "../runner.ts"
import type { CommandResult, FlowRecord, TestOutcome } from "../types.ts"

const FLOW: FlowRecord = {
  id: "f123",
  slug: "a-task",
  state: "testing",
  spec: {
    title: "A task",
    goal: "The goal of the task",
    acceptanceCriteria: ["The first criterion"],
  },
  orchestratorSessionID: "session",
  projectID: "project",
  projectDir: "/srv/projects/my-app",
  fixRounds: 0,
  reviewRounds: 0,
  history: [],
  createdAt: 0,
  updatedAt: 0,
}

/** A runner that answers like a project whose tests run. */
function stubbedTests(answers: Record<string, CommandResult> = {}): {
  runner: CommandRunner
  calls: string[]
} {
  const calls: string[] = []
  const runner: CommandRunner = async (command) => {
    calls.push(command)
    for (const [prefix, answer] of Object.entries(answers)) {
      if (command.startsWith(prefix)) return answer
    }
    return { ok: true, exitCode: 0, output: `${command} passed`, timedOut: false }
  }
  return { runner, calls }
}

describe("the categories of the tests", () => {
  it("runs every category, in the order of the configuration", async () => {
    const { runner, calls } = stubbedTests()
    const outcomes = await runTestCategories({
      categories: [
        { name: "unit", command: "npm run test:unit" },
        { name: "e2e", command: "npm run test:e2e" },
        { name: "integration", command: "npm run test:integration" },
        { name: "system", command: "npm run test:system" },
      ],
      cwd: "/srv/projects/my-app",
      runner,
    })

    expect(calls).toEqual([
      "npm run test:unit",
      "npm run test:e2e",
      "npm run test:integration",
      "npm run test:system",
    ])
    expect(outcomes.length).toBe(4)
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true)
    expect(outcomes.map((outcome) => outcome.name)).toEqual(["unit", "e2e", "integration", "system"])
  })

  it("runs the other categories even when one of them fails", async () => {
    const { runner, calls } = stubbedTests({
      "npm run test:e2e": { ok: false, exitCode: 1, output: "the e2e test fails", timedOut: false },
    })
    const outcomes = await runTestCategories({
      categories: [
        { name: "unit", command: "npm run test:unit" },
        { name: "e2e", command: "npm run test:e2e" },
      ],
      cwd: "/srv/projects/my-app",
      runner,
    })

    expect(calls.length).toBe(2)
    expect(outcomes[0]?.ok).toBe(true)
    expect(outcomes[1]?.ok).toBe(false)
    expect(outcomes[1]?.output).toContain("the e2e test fails")
  })

  it("says that a test command does not exist", async () => {
    const { runner } = stubbedTests({
      "npm run test:e2e": { ok: false, exitCode: 127, output: "not found", timedOut: false },
    })
    await expect(
      runTestCategories({
        categories: [{ name: "e2e", command: "npm run test:e2e" }],
        cwd: "/srv/projects/my-app",
        runner,
      }),
    ).rejects.toThrow("does not exist")
  })

  it("gives the output of the category that failed to the fix loop", () => {
    const outcomes: TestOutcome[] = [
      { name: "unit", command: "npm run test:unit", ok: true, output: "the unit tests pass" },
      { name: "e2e", command: "npm run test:e2e", ok: false, output: "the e2e test fails" },
    ]
    const prompt = testFixPrompt(FLOW, outcomes)
    expect(prompt).toContain("the e2e test fails")
    expect(prompt).toContain("npm run test:e2e")
    expect(prompt).not.toContain("the unit tests pass")
  })
})
