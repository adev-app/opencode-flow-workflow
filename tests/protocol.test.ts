import { describe, expect, it } from "vitest"
import { buildImplementerPrompt, buildReviewerPrompt, parseVerdict } from "../protocol.ts"
import type { FlowRecord } from "../types.ts"

const FLOW: FlowRecord = {
  id: "f123",
  slug: "a-task",
  state: "implementing",
  spec: {
    title: "A task",
    goal: "The goal of the task",
    acceptanceCriteria: ["The first criterion"],
  },
  orchestratorSessionID: "session",
  projectID: "project",
  projectDir: "/srv/projects/my-app",
  fixRounds: 0,
  reviewRounds: 0,
  history: [],
  createdAt: 0,
  updatedAt: 0,
}

describe("the prompt of the implementer", () => {
  it("names the preview and the variables of the tests", () => {
    const prompt = buildImplementerPrompt(FLOW, "npm test", {
      url: "https://my-app.dev.local.test/",
      host: "my-app.dev.local.test",
    })
    expect(prompt).toContain("https://my-app.dev.local.test/")
    expect(prompt).toContain("my-app.dev.local.test")
    expect(prompt).toContain("FLOW_DEV_URL")
    expect(prompt).toContain("FLOW_DEV_HOST")
    expect(prompt).toContain("FLOW_PROXY_CA")
    expect(prompt).toContain("NODE_EXTRA_CA_CERTS")
    expect(prompt).toContain("SSL_CERT_FILE")
    expect(prompt).toContain("CURL_CA_BUNDLE")
  })

  it("says that the e2e tests run against the preview", () => {
    const prompt = buildImplementerPrompt(FLOW, "npm test", {
      url: "https://my-app.dev.local.test/",
      host: "my-app.dev.local.test",
    })
    expect(prompt).toContain("e2e")
    expect(prompt).toContain("FLOW_DEV_URL")
  })

  it("says nothing about a preview that does not exist", () => {
    const prompt = buildImplementerPrompt(FLOW, "npm test")
    expect(prompt).not.toContain("FLOW_DEV_URL")
  })
})

describe("the prompt of the reviewer", () => {
  it("gives the URL of the preview", () => {
    const prompt = buildReviewerPrompt(FLOW, {
      report: "the report",
      testOutput: "the output",
      testCommand: "npm test",
      checks: [],
      diffStat: "the diff",
      baseSha: "abc123",
      preview: { url: "https://my-app.dev.local.test/", host: "my-app.dev.local.test" },
    })
    expect(prompt).toContain("https://my-app.dev.local.test/")
    expect(prompt).toContain("browser")
  })
})
