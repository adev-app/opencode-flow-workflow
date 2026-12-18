// The integration tests of the plugin.
//
// They run against the preview of the worktree, and they run the tools of the
// plugin: a tool and the modules behind it — the registry of the previews,
// the configuration of the machine, the state of the proxy — have to work
// together.

import { describe, expect, it } from "vitest"
import { askPreview } from "../support/preview.ts"

/** Run a tool of the plugin, in the preview of the worktree. */
async function runTool(name: string, input: unknown): Promise<string> {
  const answer = await askPreview("/tool", { method: "POST", body: { name, input } })
  if (answer.status !== 200) {
    throw new Error(
      `The preview of the worktree answered with the status ${answer.status} on the tool ${name}.`,
    )
  }
  const parsed = JSON.parse(answer.body) as { content?: string; error?: string }
  if (typeof parsed.content !== "string") {
    throw new Error(`The tool ${name} answered without any text: ${parsed.error ?? answer.body}`)
  }
  return parsed.content
}

describe("the tools of the plugin", () => {
  it("registers a route of a preview and lists it", async () => {
    const registered = await runTool("flow_preview", {
      action: "register",
      project: "my-app",
      kind: "development",
      port: 4321,
    })
    expect(registered).toContain("my-app")
    expect(registered).toContain("4321")

    const listed = await runTool("flow_preview", { action: "list" })
    expect(listed).toContain("my-app")
    // The route of a development preview lives under the domain of the
    // machine, and the machine names the port of the preview server.
    expect(listed).toContain("my-app.dev.")
    expect(listed).toContain("4321")
  })

  it("removes a route of a preview", async () => {
    await runTool("flow_preview", {
      action: "register",
      project: "my-app",
      kind: "development",
      port: 4321,
    })
    const removed = await runTool("flow_preview", { action: "remove", project: "my-app", kind: "development" })
    expect(removed).toContain("my-app")

    const listed = await runTool("flow_preview", { action: "list" })
    expect(listed).not.toContain("my-app")
  })

  it("refuses a route with a name that is not one", async () => {
    const answer = await askPreview("/tool", {
      method: "POST",
      body: { name: "flow_preview", input: { action: "register", project: "My App", port: 4321 } },
    })
    expect(answer.status).toBe(200)
    const content = (JSON.parse(answer.body) as { content: string }).content
    expect(content).toContain("hyphen")
  })

  it("answers the state of the tasks of the project", async () => {
    const answer = await runTool("flow_status", {})
    expect(answer.length).toBeGreaterThan(0)
    // The status of the tasks names the tasks that run, or says that none
    // runs.
    expect(answer).toMatch(/task|flow|project/i)
  })

  it("does not know a tool that the plugin does not have", async () => {
    const answer = await askPreview("/tool", { method: "POST", body: { name: "flow_nothing", input: {} } })
    expect(answer.status).toBe(404)
    const parsed = JSON.parse(answer.body) as { error: string }
    expect(parsed.error).toContain("flow_nothing")
  })
})
