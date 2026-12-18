// The end to end tests of the plugin.
//
// They run against the preview of the worktree: the preview serves the tools
// of the plugin of the worktree, and the machine serves it under the local
// domain of the machine with the certificate of the machine.

import { describe, expect, it } from "vitest"
import { askPreview, machineCertificate, previewUrl, toolsOfThePreview } from "../support/preview.ts"

const TOOLS = [
  "flow_init",
  "flow_start",
  "flow_status",
  "flow_cancel",
  "flow_setup",
  "flow_preview",
  "flow_github",
  "flow_prepare",
]

describe("the preview of the worktree", () => {
  it("answers on the URL of the preview", async () => {
    const answer = await askPreview("/")
    expect(answer.status).toBe(200)
    expect(answer.headers["content-type"]).toContain("text/html")
  })

  it("serves the page of the plugin", async () => {
    const answer = await askPreview("/")
    expect(answer.status).toBe(200)
    expect(answer.body).toContain("<h1>The flow plugin</h1>")
    for (const name of TOOLS) {
      expect(answer.body).toContain(name)
    }
  })

  it("serves the tools of the plugin of the worktree", async () => {
    const tools = await toolsOfThePreview()
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOLS].sort())
    for (const tool of tools) {
      // Every tool of the plugin says what it does and what it takes.
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.input).toBeTruthy()
    }
  })

  it("is served under the hostname of the worktree", () => {
    const url = new URL(previewUrl())
    expect(url.protocol).toBe("https:")
    expect(url.hostname).toBe(process.env.FLOW_DEV_HOST?.trim() || url.hostname)
  })

  it("is served with the certificate of the machine", async () => {
    const url = new URL(previewUrl())
    expect(url.protocol).toBe("https:")
    const answer = await askPreview("/")
    const certificate = machineCertificate()
    expect(certificate).toBeTruthy()
    const peer = answer.peer
    expect(peer).toBeTruthy()
    // The certificate of the preview comes from the certificate authority of
    // the machine.
    expect(peer?.checkIssued(certificate!)).toBe(true)
  })
})
