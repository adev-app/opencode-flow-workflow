import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

/**
 * The home of the machine of the tests.
 *
 * The tests of the tool never touch the machine they run on: the home of the
 * process points at a folder of the test, so that the file of the GitHub CLI
 * and the configuration of the machine are the ones of the test.
 */
const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const directory = mkdtempSync(join(tmpdir(), "flow-home-"))
  process.env.HOME = directory
  process.env.XDG_STATE_HOME = join(directory, "state")
  return directory
})

const { addTools } = await import("../index.ts")

type Tool = {
  name: string
  description: string
  input: { properties?: Record<string, unknown>; required?: string[] }
  execute: (input: unknown, context: unknown) => Promise<{ content: string }>
}

/** The tool of the plugin, with a context of the test. */
function toolOfThePlugin(directory: string, permissions: string[] = []): Tool {
  const tools: Tool[] = []
  const ctx = {
    session: { get: async () => ({ location: { directory } }) },
    permission: {
      assert: async (request: { action: string }) => {
        permissions.push(request.action)
      },
    },
    location: { directory },
  }
  addTools(ctx as never)({ add: (tool: Tool) => tools.push(tool) })
  const tool = tools.find((entry) => entry.name === "flow_github")
  if (!tool) throw new Error("The tool flow_github is not there.")
  return tool
}

/** The context of a tool call. */
const call = { sessionID: "ses_1", agent: "orchestrator", messageID: "msg_1", id: "call_1" }

/** The machine of the test: a folder of projects and a token of GitHub. */
function machine(setup: Record<string, unknown> = {}): string {
  const projects = join(home, "projects")
  mkdirSync(projects, { recursive: true })
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  writeFileSync(
    join(home, ".config", "opencode", "flow.json"),
    JSON.stringify({ setup: { projectsRoot: projects, githubAccount: "my-user", ...setup } }, null, 2),
  )
  mkdirSync(join(home, ".config", "gh"), { recursive: true })
  writeFileSync(
    join(home, ".config", "gh", "hosts.yml"),
    "github.com:\n    users:\n        my-user:\n            oauth_token: ghp_secret\n",
  )
  return projects
}

describe("the tool of GitHub", () => {
  it("shows the state of GitHub without the token", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "status" }, call)
    expect(result.content).toContain("my-user")
    expect(result.content).toContain("no remote")
    // The token never appears in the report.
    expect(result.content).not.toContain("ghp_secret")
  })

  it("says that a repository cannot be read", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "clone", repository: "not a repository" }, call)
    expect(result.content).toContain("owner/name")
  })

  it("does not clone into a folder that is already there", async () => {
    const projects = machine()
    mkdirSync(join(projects, "my-app"), { recursive: true })
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "clone", repository: "owner/my-app" }, call)
    expect(result.content).toContain("already there")
  })

  it("asks for the name of a new repository", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "create" }, call)
    expect(result.content).toContain("name of the repository")
  })

  it("asks for the permission before it changes something", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const permissions: string[] = []
    const tool = toolOfThePlugin(project, permissions)
    await tool.execute({ action: "clone", repository: "not a repository" }, call)
    expect(permissions).toEqual(["flow.github"])
  })

  it("pushes nothing when the project has no remote", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "push" }, call)
    expect(result.content).toContain("no remote")
  })

  it("says that there is nothing to bring in", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "sync" }, call)
    expect(result.content).toContain("no remote")
  })
})
