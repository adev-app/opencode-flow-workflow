import { describe, expect, it } from "vitest"
import { requiredCategoriesOfAnswer } from "../config.ts"
import { addTools } from "../index.ts"
import { validateAnswers } from "../setup.ts"

type Tool = {
  name: string
  description: string
  input: { properties?: Record<string, unknown>; required?: string[] }
}

function toolsOfThePlugin(): Tool[] {
  const tools: Tool[] = []
  const editor = { add: (tool: Tool) => tools.push(tool) }
  addTools({} as never)(editor)
  return tools
}

describe("the tools of the plugin", () => {
  it("registers the tools of the workflow and of the machine", () => {
    const names = toolsOfThePlugin().map((tool) => tool.name)
    expect(names).toEqual([
      "flow_init",
      "flow_start",
      "flow_status",
      "flow_cancel",
      "flow_setup",
      "flow_preview",
      "flow_github",
      "flow_prepare",
    ])
  })

  it("describes every tool", () => {
    for (const tool of toolsOfThePlugin()) {
      expect(tool.description.length, tool.name).toBeGreaterThan(20)
      expect(tool.input.properties, tool.name).toBeTruthy()
    }
  })

  it("needs a title, a goal and the acceptance criteria for a task", () => {
    const start = toolsOfThePlugin().find((tool) => tool.name === "flow_start")
    expect(start?.input.required).toEqual(["title", "goal", "acceptanceCriteria"])
    expect(Object.keys(start?.input.properties ?? {})).toContain("limits")
  })

  it("takes the limits of the task with the three keys", () => {
    const start = toolsOfThePlugin().find((tool) => tool.name === "flow_start")
    const limits = start?.input.properties?.limits as { properties: Record<string, unknown> }
    expect(Object.keys(limits.properties)).toEqual(["maxFixRounds", "maxReviewRounds", "stepTimeoutMs"])
  })

  it("takes the answers of the setup", () => {
    const setup = toolsOfThePlugin().find((tool) => tool.name === "flow_setup")
    expect(Object.keys(setup?.input.properties ?? {})).toEqual([
      "domain",
      "dnsIp",
      "projectsRoot",
      "httpsPort",
      "httpPort",
      "proxyPassword",
      "serveWebUi",
      "webUiHost",
      "webUiUser",
      "webUiPassword",
      "webUiAddress",
      "webUiPort",
      "installTrustStore",
      "installDocker",
      "startDocker",
      "installPackageDependencies",
      "installBrowsers",
      "installBrowserLibraries",
      "requiredTestCategories",
    ])
  })

  it("takes the confirmation of the migration of a project", () => {
    const prepare = toolsOfThePlugin().find((tool) => tool.name === "flow_prepare")
    expect(Object.keys(prepare?.input.properties ?? {})).toEqual(["confirm", "previewSkill"])
  })

  it("takes the actions of the previews", () => {
    const preview = toolsOfThePlugin().find((tool) => tool.name === "flow_preview")
    const action = preview?.input.properties?.action as { enum: string[] }
    expect(action.enum).toEqual(["list", "register", "remove"])
    const kind = preview?.input.properties?.kind as { enum: string[] }
    expect(kind.enum).toEqual(["production", "development"])
  })

  it("takes the actions of GitHub", () => {
    const github = toolsOfThePlugin().find((tool) => tool.name === "flow_github")
    const action = github?.input.properties?.action as { enum: string[] }
    expect(action.enum).toEqual(["status", "clone", "create", "push", "sync"])
    expect(Object.keys(github?.input.properties ?? {})).toContain("repository")
  })
})

describe("the categories of the tests of the machine", () => {
  it("accepts the same answers in the tool and in the setup of the machine", () => {
    // The tool `flow_setup` and the setup of the machine read the answer with
    // one function, so that what the tool accepts, the setup accepts too.
    for (const value of [["unit", "e2e"], [], ["not a name"], "unit"]) {
      const answer = requiredCategoriesOfAnswer(value)
      const { values, questions } = validateAnswers({ requiredTestCategories: value })
      if (answer.ok) {
        expect(questions.length, JSON.stringify(value)).toBe(0)
        expect(values.requiredTestCategories, JSON.stringify(value)).toEqual(answer.value)
      } else {
        expect(questions.length, JSON.stringify(value)).toBe(1)
        expect(values.requiredTestCategories, JSON.stringify(value)).toBeUndefined()
      }
    }
  })

  it("takes an empty list in the tool: the rule of the categories is off", () => {
    const answer = requiredCategoriesOfAnswer([])
    expect(answer.ok).toBe(true)
    if (answer.ok) expect(answer.value).toEqual([])
  })
})
