import { describe, expect, it } from "vitest"
import { promptAndWait, reviewDecision, workCycle, type Verification } from "../flow.ts"
import { MARKER_APPROVED, MARKER_CHANGES, VERDICT_MARKERS, missingMarkerPrompt } from "../protocol.ts"
import type { FlowRecord } from "../types.ts"

function flowOf(): FlowRecord {
  return {
    id: "f123",
    slug: "a-task",
    state: "created",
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
}

/** Everything passes: the tests and the checks are green. */
const GREEN: Verification = { ok: true, what: "tests", names: [], output: "", prompt: "" }

describe("the loop of the review", () => {
  it("merges the change when the reviewer approves it", async () => {
    const reviews: string[] = []
    const cycle = await workCycle({
      flow: flowOf(),
      prompt: "the first prompt",
      implement: async () => "the report of the implementer",
      verify: async () => GREEN,
      review: async (report) => {
        reviews.push(report)
        return `the change is good\n\n${MARKER_APPROVED}`
      },
      maxFixRounds: 3,
      maxReviewRounds: 2,
    })

    expect(cycle.approved).toBe(true)
    expect(cycle.report).toBe("the report of the implementer")
    // The reviewer looked at the change once.
    expect(reviews.length).toBe(1)
  })

  it("sends the findings back to the implementer and looks at the answer again", async () => {
    const prompts: string[] = []
    const reviews: string[] = []
    let round = 0
    const flow = flowOf()
    const cycle = await workCycle({
      flow,
      prompt: "the first prompt",
      implement: async (prompt) => {
        prompts.push(prompt)
        return `the report of the implementer\n\nround ${prompts.length}`
      },
      verify: async () => GREEN,
      review: async (report) => {
        reviews.push(report)
        round++
        return round === 1
          ? `the e2e suite starts a server of its own\n\n${MARKER_CHANGES}`
          : `the change is good now\n\n${MARKER_APPROVED}`
      },
      maxFixRounds: 3,
      maxReviewRounds: 2,
    })

    // The reviewer asked for changes, so the findings went back to the
    // implementer and the reviewer looked at the answer.
    expect(cycle.approved).toBe(true)
    expect(prompts.length).toBe(2)
    expect(prompts[1]).toContain("the e2e suite starts a server of its own")
    expect(reviews.length).toBe(2)
    expect(reviews[1]).toContain("round 2")
    expect(flow.reviewRounds).toBe(1)
  })

  it("escalates when the reviewer writes no verdict at all", async () => {
    await expect(
      workCycle({
        flow: flowOf(),
        prompt: "the first prompt",
        implement: async () => "the report of the implementer",
        verify: async () => GREEN,
        review: async () => "I have nothing to say about this change.",
        maxFixRounds: 3,
        maxReviewRounds: 2,
      }),
    ).rejects.toThrow(/did not return a verdict/)
  })

  it("escalates when the reviewer asks for changes too often", async () => {
    await expect(
      workCycle({
        flow: flowOf(),
        prompt: "the first prompt",
        implement: async () => "the report of the implementer",
        verify: async () => GREEN,
        review: async () => `not good enough\n\n${MARKER_CHANGES}`,
        maxFixRounds: 3,
        maxReviewRounds: 1,
      }),
    ).rejects.toThrow(/requested changes/)
  })

  it("stops before the tests when the flow is cancelled while the implementer works", async () => {
    const flow = flowOf()
    let verified = false
    let reviewed = false
    await expect(
      workCycle({
        flow,
        prompt: "the first prompt",
        implement: async () => {
          flow.state = "cancelled"
          return "the report of the implementer"
        },
        verify: async () => {
          verified = true
          return GREEN
        },
        review: async () => {
          reviewed = true
          return `the change is good\n\n${MARKER_APPROVED}`
        },
        maxFixRounds: 3,
        maxReviewRounds: 2,
      }),
    ).rejects.toThrow(/cancelled/)
    // The worktree of a cancelled flow may be gone, so no test command runs.
    expect(verified).toBe(false)
    expect(reviewed).toBe(false)
  })

  it("stops before the reviewer when the flow is cancelled during the tests", async () => {
    const flow = flowOf()
    let reviewed = false
    await expect(
      workCycle({
        flow,
        prompt: "the first prompt",
        implement: async () => "the report of the implementer",
        verify: async () => {
          flow.state = "cancelled"
          return GREEN
        },
        review: async () => {
          reviewed = true
          return `the change is good\n\n${MARKER_APPROVED}`
        },
        maxFixRounds: 3,
        maxReviewRounds: 2,
      }),
    ).rejects.toThrow(/cancelled/)
    expect(reviewed).toBe(false)
  })
})

describe("the verdict of the reviewer", () => {
  it("knows both markers", () => {
    expect(VERDICT_MARKERS).toContain(MARKER_APPROVED)
    expect(VERDICT_MARKERS).toContain(MARKER_CHANGES)
  })

  it("hears a verdict that requests changes", async () => {
    // A session that ends its answer with the marker of the changes is
    // heard: the flow does not wait for the marker of the approval.
    const answer = `the e2e suite is wrong\n\n${MARKER_CHANGES}`
    const ctx = {
      session: {
        prompt: async () => undefined,
        wait: async () => undefined,
        get: async () => ({ time: { busy: 0, idle: 1 } }),
        context: async () => [{ type: "assistant", content: [{ type: "text", text: answer }] }],
      },
    }
    const text = await promptAndWait(ctx as never, "session", "the prompt", 10_000, VERDICT_MARKERS)
    expect(text).toBe(answer)
  })

  it("names both markers when the answer holds none of them", () => {
    const prompt = missingMarkerPrompt(VERDICT_MARKERS)
    expect(prompt).toContain(MARKER_APPROVED)
    expect(prompt).toContain(MARKER_CHANGES)
  })

  it("reads a verdict that requests changes", () => {
    const decision = reviewDecision(`the e2e suite is wrong\n\n${MARKER_CHANGES}`)
    expect(decision.found).toBe(true)
    expect(decision.approved).toBe(false)
    expect(decision.findings).toBe("the e2e suite is wrong")
  })

  it("reads a verdict that approves the change", () => {
    const decision = reviewDecision(`the change is good\n\n${MARKER_APPROVED}`)
    expect(decision.found).toBe(true)
    expect(decision.approved).toBe(true)
  })

  it("knows that a session that says nothing wrote no verdict", () => {
    const decision = reviewDecision("I have nothing to say about this change.")
    expect(decision.found).toBe(false)
    expect(decision.approved).toBe(false)
  })

  it("blocks the merge when the reviewer rejects a category", () => {
    const decision = reviewDecision(
      `the e2e suite starts a server of its own\n\n- \`unit\`: accepted\n- \`e2e\`: rejected — it does not use the preview\n\n${MARKER_APPROVED}`,
      { requiredCategories: ["unit", "e2e"] },
    )
    expect(decision.approved).toBe(false)
    expect(decision.accepted).toEqual(["unit"])
    expect(decision.findings).toContain("it does not use the preview")
  })

  it("has no verdict per category when the machine requires nothing", () => {
    const decision = reviewDecision(
      `the change is good\n\n- \`e2e\`: rejected — it does not use the preview\n\n${MARKER_APPROVED}`,
      { requiredCategories: [] },
    )
    expect(decision.approved).toBe(true)
    expect(decision.rejected).toEqual([])
  })
})
