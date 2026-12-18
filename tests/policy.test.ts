import { describe, expect, it } from "vitest"
import {
  DEFAULT_REQUIRED_TEST_CATEGORIES,
  defaultConfig,
  mergeConfig,
  parseRequiredTestCategories,
  requiredCategoriesOf,
} from "../config.ts"
import {
  describeCategoryResults,
  describeMissingCategories,
  missingCategories,
  testCategoryCriterion,
  withTestCategoryCriterion,
} from "../policy.ts"
import type { FlowSpec, TestCommand } from "../types.ts"

const SPEC: FlowSpec = {
  title: "A task",
  goal: "The goal of the task",
  acceptanceCriteria: ["The first criterion"],
}

const UNIT: TestCommand = { name: "unit", command: "npm run test:unit" }
const E2E: TestCommand = { name: "e2e", command: "npm run test:e2e" }

describe("the policy of the categories of the tests", () => {
  it("requires the four categories of the machine by default", () => {
    expect(requiredCategoriesOf(defaultConfig())).toEqual(["unit", "e2e", "integration", "system"])
    expect(DEFAULT_REQUIRED_TEST_CATEGORIES).toEqual(["unit", "e2e", "integration", "system"])
  })

  it("takes the categories of the machine from its own configuration", () => {
    const config = mergeConfig(defaultConfig(), {
      setup: { requiredTestCategories: ["unit", "e2e"] },
    })
    expect(requiredCategoriesOf(config)).toEqual(["unit", "e2e"])
  })

  it("keeps the categories of the machine when the value is not a list", () => {
    const config = mergeConfig(defaultConfig(), { setup: { requiredTestCategories: "unit" } })
    expect(requiredCategoriesOf(config)).toEqual(["unit", "e2e", "integration", "system"])
  })

  it("drops a name that is not a name and a name that comes twice", () => {
    expect(parseRequiredTestCategories(["unit", "e2e tests", "e2e", "Unit"])).toEqual([
      "unit",
      "e2e",
    ])
    expect(parseRequiredTestCategories("unit")).toBeUndefined()
  })

  it("lets the machine require nothing at all", () => {
    const config = mergeConfig(defaultConfig(), { setup: { requiredTestCategories: [] } })
    expect(requiredCategoriesOf(config)).toEqual([])
  })

  it("names the categories that the project does not have", () => {
    expect(missingCategories(["unit", "e2e", "integration"], [UNIT])).toEqual(["e2e", "integration"])
    expect(missingCategories(["unit", "e2e"], [UNIT, E2E])).toEqual([])
  })
})

describe("the criterion that the plugin appends", () => {
  it("appends the criterion when the machine requires categories", () => {
    const spec = withTestCategoryCriterion(SPEC, ["unit", "e2e"], [UNIT, E2E])
    expect(spec.acceptanceCriteria.length).toBe(2)
    const criterion = spec.acceptanceCriteria[1]!
    expect(criterion).toContain("unit, e2e")
    expect(criterion).toContain("FLOW_DEV_URL")
    expect(criterion).toContain("the local domain of the machine")
    expect(criterion).toContain("meaningful")
  })

  it("names the categories that the project does not have yet", () => {
    const spec = withTestCategoryCriterion(SPEC, ["unit", "e2e", "system"], [UNIT])
    const criterion = spec.acceptanceCriteria[1]!
    expect(criterion).toContain("unit, e2e, system")
    expect(criterion).toContain("e2e, system")
  })

  it("leaves the spec alone when the machine requires nothing", () => {
    expect(withTestCategoryCriterion(SPEC, [], [UNIT, E2E])).toBe(SPEC)
  })

  it("appends the criterion only once", () => {
    const once = withTestCategoryCriterion(SPEC, ["unit", "e2e"], [UNIT, E2E])
    const twice = withTestCategoryCriterion(once, ["unit", "e2e"], [UNIT, E2E])
    expect(twice.acceptanceCriteria.length).toBe(2)
  })

  it("names the criterion after the categories that the machine requires", () => {
    expect(testCategoryCriterion(["e2e"], [])).toContain("(e2e)")
  })

  it("keeps the meaning of the criterion and says that the project is adapted", () => {
    const criterion = testCategoryCriterion(["unit", "e2e"], [UNIT])
    expect(criterion).toContain("run against the preview of the worktree")
    expect(criterion).toContain("FLOW_DEV_URL")
    expect(criterion).toContain("the change belongs to the project, not to the plugin")
  })
})

describe("the summary of the flow", () => {
  it("names every category with its result", () => {
    expect(
      describeCategoryResults([
        { name: "unit", command: "npm run test:unit", ok: true, output: "" },
        { name: "e2e", command: "npm run test:e2e", ok: false, output: "" },
      ]),
    ).toBe("unit: passed, e2e: failed")
  })

  it("names the categories that are missing", () => {
    expect(describeMissingCategories(["unit", "e2e", "system"], [UNIT])).toBe("e2e, system")
    expect(describeMissingCategories(["unit"], [UNIT])).toBe("none")
  })
})
