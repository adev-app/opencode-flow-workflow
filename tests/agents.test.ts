// The rule of the norm in the global agents.
//
// The plugin is the norm and the projects are adapted to it. The three roles
// carry the rule in their own words, and the wording is checked here: a rule
// that only the documentation knows is a rule that nobody follows.

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const AGENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "global", "agents")

/** The text of one of the global agents. */
function agent(name: string): string {
  // The text is folded into one line: a rule that is wrapped in the file is
  // the same rule.
  return readFileSync(join(AGENTS_DIR, `${name}.md`), "utf8").replace(/\s+/g, " ")
}

describe("the rule of the norm in the implementer", () => {
  it("tells the implementer that the project is adapted to the plugin", () => {
    const text = agent("implementer")
    expect(text).toContain("## The plugin is the norm")
    expect(text).toContain("The plugin and the rules of the machine are the norm")
    expect(text).toContain("you adapt the project")
    expect(text).toContain("its configuration, its code, its tests")
  })

  it("names the rules of the machine that the project has to meet", () => {
    const text = agent("implementer")
    expect(text).toContain("A category of the tests that is")
    expect(text).toContain("missing")
    expect(text).toContain("does not run against the preview")
    expect(text).toContain("does not fit the preview runtime")
  })

  it("tells the implementer that the plugin is not part of the task", () => {
    const text = agent("implementer")
    expect(text).toContain("A change to the plugin is not part of your task")
    expect(text).toContain("a change to it is a task of its own")
    expect(text).toContain("the report names")
  })
})

describe("the rule of the norm in the reviewer", () => {
  it("tells the reviewer that a finding names the project", () => {
    const text = agent("reviewer")
    expect(text).toContain("## The plugin is the norm")
    expect(text).toContain("names the project and the place in the")
    expect(text).toContain("project where the rule is not met")
  })

  it("forbids the reviewer to ask for a change to the plugin", () => {
    const text = agent("reviewer")
    expect(text).toContain("You never ask for a change to the plugin")
    expect(text).toContain("for a rule that the machine sets")
    expect(text).toContain("a change to it is a task of its own")
  })
})

describe("the rule of the norm in the orchestrator", () => {
  it("puts the rules of the machine into the spec", () => {
    const text = agent("orchestrator")
    expect(text).toContain("## The rules of the machine")
    expect(text).toContain("are a part of the spec of every")
    expect(text).toContain("You do not weaken them for the sake of a project")
  })

  it("tells the orchestrator that a test command wins over the categories", () => {
    const text = agent("orchestrator")
    expect(text).toContain("A test command in the spec overrides the categories of the project")
  })

  it("tells the orchestrator that the plugin is the norm", () => {
    const text = agent("orchestrator")
    expect(text).toContain("The plugin is the norm")
    expect(text).toContain("A change to the plugin is a task of its own")
  })
})
