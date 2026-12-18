import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  defaultConfig,
  mergeConfig,
  parseModelRef,
  parseTestCategories,
  requiredCategoriesOfAnswer,
  slugify,
  testCategoriesOf,
  testCategoriesOfProject,
} from "../config.ts"

describe("the three levels of the configuration", () => {
  it("merges the fields of the machine over the defaults of the code", () => {
    const config = mergeConfig(defaultConfig(), { limits: { maxFixRounds: 8 }, test: { command: "npm test" } })
    expect(config.limits.maxFixRounds).toBe(8)
    expect(config.limits.maxReviewRounds).toBe(defaultConfig().limits.maxReviewRounds)
    expect(config.test.command).toBe("npm test")
    expect(config.test.timeoutMs).toBe(defaultConfig().test.timeoutMs)
  })

  it("takes the categories of the tests from the project", () => {
    const machine = mergeConfig(defaultConfig(), {
      test: { categories: [{ name: "unit", command: "npm run test:unit" }] },
    })
    const project = mergeConfig(machine, {
      test: {
        categories: [
          { name: "unit", command: "npm run test:unit" },
          { name: "e2e", command: "npm run test:e2e" },
        ],
      },
    })
    expect(project.test.categories).toEqual([
      { name: "unit", command: "npm run test:unit" },
      { name: "e2e", command: "npm run test:e2e" },
    ])
  })

  it("drops a category without a name or without a command", () => {
    const config = mergeConfig(defaultConfig(), {
      test: {
        categories: [
          { name: "unit", command: "npm run test:unit" },
          { name: "e2e" },
          { command: "npm run test:system" },
        ],
      },
    })
    expect(config.test.categories).toEqual([{ name: "unit", command: "npm run test:unit" }])
    expect(parseTestCategories("not a list")).toBeUndefined()
  })

  it("keeps a project with only a test command as the category unit", () => {
    const config = mergeConfig(defaultConfig(), { test: { command: "npm test" } })
    expect(testCategoriesOf(config)).toEqual([{ name: "unit", command: "npm test" }])
  })

  it("reads the categories of a project again while a task runs", () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-config-"))
    // A project without a configuration file names no category.
    expect(testCategoriesOfProject(directory)).toBeUndefined()

    const path = join(directory, ".opencode")
    mkdirSync(path, { recursive: true })
    writeFileSync(
      join(path, "flow.json"),
      JSON.stringify({ test: { categories: [{ name: "unit", command: "npm test" }] } }),
    )
    expect(testCategoriesOfProject(directory)).toEqual([{ name: "unit", command: "npm test" }])

    // The implementer adds a category: the flow has to see it.
    writeFileSync(
      join(path, "flow.json"),
      JSON.stringify({
        test: {
          categories: [
            { name: "unit", command: "npm test" },
            { name: "e2e", command: "npm run test:e2e" },
          ],
        },
      }),
    )
    expect(testCategoriesOfProject(directory)).toEqual([
      { name: "unit", command: "npm test" },
      { name: "e2e", command: "npm run test:e2e" },
    ])
  })

  it("runs the categories of the configuration instead of the whole command", () => {
    const config = mergeConfig(defaultConfig(), {
      test: {
        command: "npm test",
        categories: [{ name: "e2e", command: "npm run test:e2e" }],
      },
    })
    expect(testCategoriesOf(config)).toEqual([{ name: "e2e", command: "npm run test:e2e" }])
  })

  it("lets the project win over the machine", () => {
    const machine = mergeConfig(defaultConfig(), { worktree: { branchPrefix: "machine/" } })
    const project = mergeConfig(machine, { worktree: { branchPrefix: "project/" } })
    expect(project.worktree.branchPrefix).toBe("project/")
  })

  it("merges the variables of the preview field by field", () => {
    const machine = mergeConfig(defaultConfig(), {
      preview: {
        env: { DATABASE_URL: "file:/machine.db", SESSION_SECRET: "${SESSION_SECRET}" },
      },
    })
    const project = mergeConfig(machine, {
      preview: { env: { DATABASE_URL: "file:/project.db" } },
    })
    // The value of the project is never overwritten, and the variable that
    // the project says nothing about stays as it is.
    expect(project.preview.env).toEqual({
      DATABASE_URL: "file:/project.db",
      SESSION_SECRET: "${SESSION_SECRET}",
    })
  })

  it("takes only a string as the value of a variable of the preview", () => {
    const config = mergeConfig(defaultConfig(), { preview: { env: { PORT: 3000 } } })
    expect(config.preview.env?.PORT).toBeUndefined()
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

describe("the answer about the categories of the tests", () => {
  it("takes the names of the categories", () => {
    const answer = requiredCategoriesOfAnswer(["unit", "e2e", "e2e", "not a name"])
    expect(answer.ok).toBe(true)
    if (answer.ok) expect(answer.value).toEqual(["unit", "e2e"])
  })

  it("takes an empty list: the rule of the categories is off", () => {
    const answer = requiredCategoriesOfAnswer([])
    expect(answer.ok).toBe(true)
    if (answer.ok) expect(answer.value).toEqual([])
  })

  it("refuses a value that is not a list of names", () => {
    expect(requiredCategoriesOfAnswer("unit").ok).toBe(false)
    expect(requiredCategoriesOfAnswer(["not a name"]).ok).toBe(false)
  })
})
