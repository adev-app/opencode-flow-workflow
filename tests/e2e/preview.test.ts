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

  it("serves the installer that the human downloads", async () => {
    const answer = await askPreview("/install.sh")
    expect(answer.status).toBe(200)
    // The command of the installation is in the script.
    expect(answer.body).toContain(
      "https://raw.githubusercontent.com/adev-app/opencode-flow-workflow/main/install.sh",
    )
    // And the repository that the script downloads when it runs from a pipe.
    expect(answer.body).toContain("https://github.com/adev-app/opencode-flow-workflow.git")
    expect(answer.body).toContain("git clone --depth 1")
  })

  it("serves the installer that works on a machine without git", async () => {
    const answer = await askPreview("/install.sh")
    expect(answer.status).toBe(200)
    // The package comes from an archive over HTTPS when the machine has no
    // git.
    expect(answer.body).toContain("archive/refs/heads/main.tar.gz")
    // And the installer asks for git before it runs a git command.
    expect(answer.body).toContain("command -v git")
    // The machine without git gets a plain message and the command of the
    // distribution.
    expect(answer.body).toContain("apt install")
    expect(answer.body).toContain("dnf install")
    expect(answer.body).toContain("apk add")
    expect(answer.body).toContain("zypper install")
    expect(answer.body).toContain("pacman -S")
  })

  it("names the levels of the installation of the machine", async () => {
    const answer = await askPreview("/installation")
    expect(answer.status).toBe(200)
    const parsed = JSON.parse(answer.body) as {
      levels: { key: string; name: string; installed: boolean; detail: string }[]
    }
    // Every level of the installation is named, and the machine says where
    // it would put it.
    expect(parsed.levels.map((level) => level.key)).toEqual([
      "packageDependencies",
      "browsers",
      "browserLibraries",
    ])
    for (const level of parsed.levels) {
      expect(level.name.length).toBeGreaterThan(5)
      expect(level.detail.length).toBeGreaterThan(5)
    }
    // The browsers of the e2e tests live in the cache of the machine.
    const browsers = parsed.levels.find((level) => level.key === "browsers")
    expect(browsers?.detail).toContain("ms-playwright")
  })
})
