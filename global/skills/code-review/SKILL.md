---
name: Code Review
description: How to write review findings - severity, location, evidence, verdict. Load when reviewing a change, writing findings or judging whether a change may be merged.
metadata:
  opencode/autoinvoke: true
---

# Code Review

A review is a decision with evidence, not an opinion. The reader has to be able
to act on every finding without asking a question.

## Load this skill when

- you review a change and write findings
- you judge whether a change may be merged

## Severity

| Severity | Meaning |
| --- | --- |
| `blocking` | The change must not be merged as it is. A bug, a security hole, a broken acceptance criterion, a missing test for new behaviour, a violation of a project rule that the project enforces |
| `advisory` | Worth doing, not required. A naming preference, a simplification, a missing comment |

Order the findings by severity. If everything is advisory, approve.

## The form of a finding

Every finding names a real file and a real line that exists in the change.

```text
[blocking] src/features/order/checkout.ts:84 — The total is computed from
the client-supplied price list, so a manipulated request changes what the
customer pays. Take the price from the server-side catalogue before the
total is built.
```

- **Severity** — blocking or advisory.
- **Location** — `path/to/file.ts:42`. Verify the line before you write it.
- **What** — the concrete problem, in one sentence.
- **Why** — the consequence for the user, the product or the next developer.
- **How** — what to do about it.

Rules:

- No finding without a location.
- No finding that is a matter of taste. If two readings are both fine, it is
  not a finding.
- No finding about code the change did not touch, unless the change made it
  worse.
- One problem per finding. Do not bundle three problems into one sentence.
- Do not repeat a finding the implementer already answered correctly.
- Do not demand a refactor the task did not ask for. The size of the change
  is the task's business.

## What to check

1. **The acceptance criteria.** One line per criterion: met, not met, or not
   verifiable from the diff. A criterion without a verdict is a missing
   review.
2. **Correctness.** The edge cases: empty, one, many, zero, negative, unicode,
   concurrent, lost network. The path where the code fails.
3. **Security.** Untrusted input, authorization, secrets, injection, error
   handling that leaks. Use the `secure-coding` skill.
4. **The interface.** Feedback, error messages, empty and loading states,
   accessibility, and the consistency with the rest of the product. Use the
   `ux-heuristics`, `accessibility` and `shadcn-conventions` skills.
5. **The code.** Naming, structure, the boundaries of the modules, dead code,
   comments that explain why.
6. **The tests.** Does a test exist for the new behaviour, and would it fail
   without the change?
7. **The scope.** Unrelated changes, drive-by reformatting, a dependency that
   came along for the ride.
8. **The documentation.** What the change made obsolete: a readme, a doc
   comment, a type.

## The verdict

End the review with exactly one marker on its own line:

```text
<!--FLOW:VERDICT:APPROVED-->
```

or

```text
<!--FLOW:VERDICT:CHANGES_REQUESTED-->
```

Approve when the change does what it must, breaks nothing, and follows the
rules. Say so in one sentence, name what you checked, and approve.

Request changes when there is at least one blocking finding. Every finding
must be actionable on its own. If you cannot write the finding as
"do this, because of that", it is not a blocking finding — it is advice.

Before you write the verdict, ask yourself: would I merge this myself, today,
without asking anyone else? If yes, approve.
