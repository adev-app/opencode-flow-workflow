import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, beforeEach, vi } from "vitest"
import type { CommandResult } from "../types.ts"

/**
 * The home of the machine of the tests.
 *
 * The tests of the tool never touch the machine they run on: the home of the
 * process points at a folder of the test, so that the file of the GitHub CLI
 * and the configuration of the machine are the ones of the test.
 *
 * The commands of git and of curl are stubbed, so that the tests need
 * neither the network nor a token.
 */
const { home, calls, stub } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const directory = mkdtempSync(join(tmpdir(), "flow-home-"))
  process.env.HOME = directory
  process.env.XDG_STATE_HOME = join(directory, "state")
  const calls: string[] = []

  /** The answer of the API of GitHub, as curl prints it. */
  const apiAnswer = (body: string, status = 200): string => {
    return `HTTP/1.1 200 OK\r\n\r\n${body}\r\n${status}`
  }

  const stub = async (command: string): Promise<CommandResult> => {
    calls.push(command)
    const answer = (output: string, ok = true): CommandResult => ({
      ok,
      exitCode: ok ? 0 : 1,
      output,
      timedOut: false,
    })
    if (command.startsWith("curl")) {
      return answer(
        apiAnswer(
          JSON.stringify({
            name: "my-app",
            full_name: "my-user/my-app",
            clone_url: "https://github.com/my-user/my-app.git",
            login: "my-user",
          }),
          201,
        ),
      )
    }
    if (command.includes("'remote' 'get-url' 'origin'")) {
      return answer("https://github.com/my-user/my-app.git")
    }
    if (command.includes("'rev-parse' '--abbrev-ref' 'HEAD'")) return answer("main")
    if (command.includes("'rev-parse' '--abbrev-ref' '@{upstream}'")) return answer("origin/main")
    if (command.includes("'status' '--porcelain'")) return answer("")
    if (command.includes("'log'")) return answer("abc1234 the first commit")
    return answer("")
  }

  return { home: directory, calls, stub }
})

vi.mock("../runner.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../runner.ts")>()
  return { ...original, runShell: stub }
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
let machineCount = 0
function machine(setup: Record<string, unknown> = {}): string {
  machineCount += 1
  const projects = join(home, `projects-${machineCount}`)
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

/** The commands that were run since the last call of this. */
function commandsOf(needle: string): string[] {
  return calls.filter((call) => call.includes(needle))
}

beforeEach(() => {
  calls.length = 0
})

describe("the tool of GitHub", () => {
  it("shows the state of GitHub without the token", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "status" }, call)
    expect(result.content).toContain("my-user")
    expect(result.content).toContain("https://github.com/my-user/my-app.git")
    expect(result.content).toContain("main")
    // The token never appears in the report.
    expect(result.content).not.toContain("ghp_secret")
  })

  it("says that a repository cannot be read", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "clone", repository: "not a repository" }, call)
    expect(result.content).toContain("owner/name")
    expect(commandsOf("'clone'")).toEqual([])
  })

  it("clones a repository into the folder of the projects", async () => {
    const projects = machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "clone", repository: "my-user/my-app" }, call)
    expect(result.content).toContain(join(projects, "my-app"))
    const clone = commandsOf("'clone'")
    expect(clone).toHaveLength(1)
    expect(clone[0]).toContain("'https://github.com/my-user/my-app.git'")
    // The token never appears in the command of git.
    expect(clone[0]).not.toContain("ghp_secret")
  })

  it("does not clone into a folder that is already there", async () => {
    const projects = machine()
    mkdirSync(join(projects, "my-app"), { recursive: true })
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "clone", repository: "my-user/my-app" }, call)
    expect(result.content).toContain("already there")
    expect(commandsOf("'clone'")).toEqual([])
  })

  it("asks for the name of a new repository", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "create" }, call)
    expect(result.content).toContain("name of the repository")
    expect(commandsOf("curl")).toEqual([])
  })

  it("creates a repository and the project of it", async () => {
    const projects = machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "create", name: "my-app" }, call)
    expect(result.content).toContain("my-app")
    expect(result.content).toContain("private")
    // The repository is created on GitHub, and the project gets its own git.
    expect(commandsOf("curl")).toHaveLength(1)
    expect(commandsOf("'init'")).toHaveLength(1)
    expect(commandsOf("'commit'")).toHaveLength(1)
    expect(result.content).toContain(join(projects, "my-app"))
    // The token never appears in a command.
    for (const command of calls) expect(command).not.toContain("ghp_secret")
  })

  it("asks for the permission before it changes something", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const permissions: string[] = []
    const tool = toolOfThePlugin(project, permissions)
    await tool.execute({ action: "clone", repository: "not a repository" }, call)
    expect(permissions).toEqual(["flow.github"])
  })

  it("pushes the branch of the project", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "push" }, call)
    expect(result.content).toContain("main")
    const push = commandsOf("'push'")
    expect(push).toHaveLength(1)
    expect(push[0]).toContain("'origin'")
    expect(push[0]).not.toContain("--force")
    expect(push[0]).not.toContain("ghp_secret")
  })

  it("says that there is nothing to bring in", async () => {
    machine()
    const project = mkdtempSync(join(tmpdir(), "flow-project-"))
    const tool = toolOfThePlugin(project)
    const result = await tool.execute({ action: "sync" }, call)
    // The remote has one commit that the local branch does not have.
    expect(result.content).toContain("abc1234")
    const merge = commandsOf("'merge'")
    expect(merge).toHaveLength(1)
    expect(merge[0]).toContain("'--ff-only'")
  })
})
