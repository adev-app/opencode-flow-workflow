import { describe, expect, it } from "vitest"
import {
  buildImplementerPrompt,
  buildReviewerPrompt,
  MARKER_APPROVED,
  MARKER_CHANGES,
  parseCategoryVerdicts,
  parseVerdict,
} from "../protocol.ts"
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
    const prompt = buildImplementerPrompt(FLOW, [{ name: "unit", command: "npm test" }], {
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

  it("names every category of the tests", () => {
    const prompt = buildImplementerPrompt(FLOW, [
      { name: "unit", command: "npm run test:unit" },
      { name: "e2e", command: "npm run test:e2e" },
    ])
    expect(prompt).toContain("npm run test:unit")
    expect(prompt).toContain("unit")
    expect(prompt).toContain("npm run test:e2e")
    expect(prompt).toContain("e2e")
  })

  it("says that the e2e tests run against the preview", () => {
    const prompt = buildImplementerPrompt(FLOW, [{ name: "unit", command: "npm test" }], {
      url: "https://my-app.dev.local.test/",
      host: "my-app.dev.local.test",
    })
    expect(prompt).toContain("e2e")
    expect(prompt).toContain("FLOW_DEV_URL")
  })

  it("says nothing about a preview that does not exist", () => {
    const prompt = buildImplementerPrompt(FLOW, [{ name: "unit", command: "npm test" }])
    expect(prompt).not.toContain("FLOW_DEV_URL")
  })

  it("names the variables of the container of the preview, and not their values", () => {
    const prompt = buildImplementerPrompt(FLOW, [{ name: "unit", command: "npm test" }], {
      url: "https://my-app.dev.local.test/",
      host: "my-app.dev.local.test",
      env: [
        { name: "DATABASE_URL", source: "project" },
        { name: "SESSION_SECRET", source: "machine" },
      ],
    })
    expect(prompt).toContain("`DATABASE_URL`")
    expect(prompt).toContain("`SESSION_SECRET`")
    expect(prompt).toContain("the environment of the machine")
    expect(prompt).toContain("only their names do")
  })

  it("tells the implementer that the plugin is the norm", () => {
    const prompt = buildImplementerPrompt(FLOW, [{ name: "unit", command: "npm test" }])
    expect(prompt).toContain("The plugin is the norm")
    expect(prompt).toContain("you adapt the project")
    expect(prompt).toContain("A change to the plugin is not part of the task")
  })

  it("names the categories of the machine and what the project has to do with them", () => {
    const prompt = buildImplementerPrompt(
      FLOW,
      [
        { name: "unit", command: "npm run test:unit" },
        { name: "e2e", command: "npm run test:e2e" },
      ],
      { url: "https://my-app.dev.local.test/", host: "my-app.dev.local.test" },
      { requiredCategories: ["unit", "e2e", "integration", "system"] },
    )
    expect(prompt).toContain("The machine requires these categories: unit, e2e, integration, system")
    expect(prompt).toContain("This project has these")
    expect(prompt).toContain("npm run test:e2e")
    expect(prompt).toContain("A test that starts a server of its own does not test the preview")
    expect(prompt).toContain("the report says so with the reason")
  })

  it("has no rule of the categories when the machine requires nothing", () => {
    const prompt = buildImplementerPrompt(FLOW, [{ name: "unit", command: "npm run test:unit" }], undefined, {
      requiredCategories: [],
    })
    expect(prompt).toContain("The machine requires no category of the tests")
    expect(prompt).not.toContain("A category that the machine requires")
  })
})

describe("the prompt of the reviewer", () => {
  it("gives the URL of the preview", () => {
    const prompt = buildReviewerPrompt(FLOW, {
      report: "the report",
      tests: [],
      checks: [],
      diffStat: "the diff",
      baseSha: "abc123",
      preview: { url: "https://my-app.dev.local.test/", host: "my-app.dev.local.test" },
    })
    expect(prompt).toContain("https://my-app.dev.local.test/")
    expect(prompt).toContain("browser")
  })

  it("names every category of the tests with its result", () => {
    const prompt = buildReviewerPrompt(FLOW, {
      report: "the report",
      tests: [
        { name: "unit", command: "npm run test:unit", ok: true, output: "the unit tests pass" },
        { name: "e2e", command: "npm run test:e2e", ok: false, output: "the e2e tests fail" },
      ],
      checks: [],
      diffStat: "the diff",
      baseSha: "abc123",
    })
    expect(prompt).toContain("PASS")
    expect(prompt).toContain("unit")
    expect(prompt).toContain("FAIL")
    expect(prompt).toContain("e2e")
    expect(prompt).toContain("the e2e tests fail")
  })

  it("names the categories that the machine requires and asks for a verdict for each", () => {
    const prompt = buildReviewerPrompt(FLOW, {
      report: "the report",
      tests: [],
      checks: [],
      diffStat: "the diff",
      baseSha: "abc123",
      requiredCategories: ["unit", "e2e"],
    })
    expect(prompt).toContain("The machine requires these categories: unit, e2e")
    expect(prompt).toContain("- `<the category>`: accepted")
    expect(prompt).toContain("rejected")
    expect(prompt).toContain("is skipped silently")
  })

  it("names the categories that the project does not have yet", () => {
    const prompt = buildReviewerPrompt(FLOW, {
      report: "the report",
      tests: [],
      checks: [],
      diffStat: "the diff",
      baseSha: "abc123",
      requiredCategories: ["unit", "e2e", "system"],
      categories: [{ name: "unit", command: "npm run test:unit" }],
    })
    expect(prompt).toContain("The project has these categories: unit")
    expect(prompt).toContain("The categories that the project does not have yet: e2e, system")
    expect(prompt).toContain("A required category that the project does not have is rejected")
  })

  it("has no rule of the categories when the machine requires nothing", () => {
    const prompt = buildReviewerPrompt(FLOW, {
      report: "the report",
      tests: [],
      checks: [],
      diffStat: "the diff",
      baseSha: "abc123",
      requiredCategories: [],
    })
    expect(prompt).toContain("The machine requires no category of the tests")
    expect(prompt).not.toContain("- `<the category>`: accepted")
  })

  it("tells the reviewer that the plugin is the norm", () => {
    const prompt = buildReviewerPrompt(FLOW, {
      report: "the report",
      tests: [],
      checks: [],
      diffStat: "the diff",
      baseSha: "abc123",
    })
    expect(prompt).toContain("The rules of the machine")
    expect(prompt).toContain("names the project and the place in the")
    expect(prompt).toContain("You never ask for a change to the plugin")
  })

  it("says that a project that does not meet the criterion is adapted", () => {
    const prompt = buildReviewerPrompt(FLOW, {
      report: "the report",
      tests: [],
      checks: [],
      diffStat: "the diff",
      baseSha: "abc123",
      requiredCategories: ["unit"],
    })
    expect(prompt).toContain("A project that does not meet this is a project that has to be adapted")
  })
})

describe("the verdict of the reviewer", () => {
  it("reads the marker that ends the answer", () => {
    expect(parseVerdict(`the change is good\n\n${MARKER_APPROVED}`).approved).toBe(true)
    expect(parseVerdict(`the change is wrong\n\n${MARKER_CHANGES}`).approved).toBe(false)
  })

  it("is not taken for an approval when the reviewer quotes the marker of the approval", () => {
    // The reviewer explains itself with the marker of the approval and then
    // asks for changes: the verdict is the marker that ends the answer.
    const answer = `I am not writing ${MARKER_APPROVED} here.\n\nThe e2e suite is wrong\n\n${MARKER_CHANGES}`
    const verdict = parseVerdict(answer)
    expect(verdict.found).toBe(true)
    expect(verdict.approved).toBe(false)
    expect(verdict.findings).toContain("The e2e suite is wrong")
  })

  it("is not taken for a request for changes when the reviewer quotes the marker of the changes", () => {
    const answer = `I could have written ${MARKER_CHANGES}, but the change is good.\n\n${MARKER_APPROVED}`
    const verdict = parseVerdict(answer)
    expect(verdict.found).toBe(true)
    expect(verdict.approved).toBe(true)
  })
})

describe("the verdicts of the reviewer about the categories", () => {
  it("reads the categories that the reviewer accepted and the ones it rejected", () => {
    const verdicts = parseCategoryVerdicts(
      ["- `unit`: accepted", "- `e2e`: rejected — the suite starts its own server"].join("\n"),
    )
    expect(verdicts).toEqual([
      { name: "unit", accepted: true },
      { name: "e2e", accepted: false, reason: "the suite starts its own server" },
    ])
  })

  it("reads nothing when the reviewer names no category", () => {
    expect(parseCategoryVerdicts("The change is good.")).toEqual([])
    expect(parseCategoryVerdicts("")).toEqual([])
  })
})
