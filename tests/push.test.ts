import { describe, expect, it } from "vitest"
import { mayPushMerge } from "../flow.ts"

/**
 * The push of the merge.
 *
 * The push is the only automatic action on a remote, and it happens only
 * when the reviewer approved the change, the merge landed on the base branch
 * and the project has a remote.
 */
describe("the push of the merge", () => {
  it("pushes only when everything is there", () => {
    const decision = mayPushMerge({
      approved: true,
      merged: true,
      hasRemote: true,
      hasToken: true,
    })
    expect(decision.ok).toBe(true)
  })

  it("pushes nothing without the approval of the reviewer", () => {
    const decision = mayPushMerge({
      approved: false,
      merged: true,
      hasRemote: true,
      hasToken: true,
    })
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain("reviewer")
  })

  it("pushes nothing when the merge did not land", () => {
    const decision = mayPushMerge({
      approved: true,
      merged: false,
      hasRemote: true,
      hasToken: true,
    })
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain("not merged")
  })

  it("pushes nothing without a remote", () => {
    const decision = mayPushMerge({
      approved: true,
      merged: true,
      hasRemote: false,
      hasToken: true,
    })
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain("no remote")
  })

  it("pushes nothing without a token", () => {
    const decision = mayPushMerge({
      approved: true,
      merged: true,
      hasRemote: true,
      hasToken: false,
    })
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain("token")
  })
})
