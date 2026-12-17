import { describe, expect, it } from "vitest"
import { defaultConfig, mergeConfig, parseModelRef, slugify } from "../config.ts"

describe("the three levels of the configuration", () => {
  it("merges the fields of the machine over the defaults of the code", () => {
    const config = mergeConfig(defaultConfig(), { limits: { maxFixRounds: 8 }, test: { command: "npm test" } })
    expect(config.limits.maxFixRounds).toBe(8)
    expect(config.limits.maxReviewRounds).toBe(defaultConfig().limits.maxReviewRounds)
    expect(config.test.command).toBe("npm test")
    expect(config.test.timeoutMs).toBe(defaultConfig().test.timeoutMs)
  })

  it("lets the project win over the machine", () => {
    const machine = mergeConfig(defaultConfig(), { worktree: { branchPrefix: "machine/" } })
    const project = mergeConfig(machine, { worktree: { branchPrefix: "project/" } })
    expect(project.worktree.branchPrefix).toBe("project/")
  })

  it("takes the models of the machine without losing the other ones", () => {
    const config = mergeConfig(defaultConfig(), { models: { implementer: "a/b" } })
    expect(config.models.implementer).toBe("a/b")
    expect(config.models.reviewer).toBeUndefined()
  })

  it("makes a slug of a title", () => {
    expect(slugify("Fix login bug")).toBe("fix-login-bug")
    expect(slugify("")).toBe("task")
  })

  it("reads a model reference", () => {
    expect(parseModelRef("opencode/grok-code")).toEqual({ providerID: "opencode", id: "grok-code" })
    expect(parseModelRef("opencode/grok-code#variant")).toEqual({
      providerID: "opencode",
      id: "grok-code",
      variant: "variant",
    })
    expect(parseModelRef("grok-code")).toBeUndefined()
  })
})
