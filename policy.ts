// The policy of the categories of the tests.
//
// The categories are a rule of the machine and not a wish of a project: the
// machine names the categories that every project of the machine has to test,
// and the plugin appends the criterion of the categories to the spec of a
// task.
//
// The criterion stands in the prompt of the implementer and on the checklist
// of the reviewer, and a change whose categories do not run against the
// preview of the worktree is not merged.
//
// A machine that requires no category at all has no rule of the categories:
// no criterion, no verdict per category and no block.

import type { FlowSpec, TestCommand, TestOutcome } from "./types.ts"

/**
 * The criterion that the plugin appends to the spec of a task.
 *
 * It names the categories that the machine requires, and the ones that the
 * project does not have yet: they are built. The three things that every
 * category of a project has to do are in it: the tests exist, they run
 * against the preview of the worktree, and they check the behaviour of the
 * project.
 *
 * The criterion keeps its meaning: a project that does not meet it is a
 * project that has to be adapted. The change belongs to the project, and not
 * to the plugin.
 */
export function testCategoryCriterion(required: string[], categories: TestCommand[]): string {
  const missing = missingCategories(required, categories)
  const built =
    missing.length === 0
      ? ""
      : ` The categories that the project does not have yet (${missing.join(", ")}) are built.`
  return `The tests of every category that the machine requires (${required.join(", ")}) exist, run against the preview of the worktree (the local domain of the machine, the URL in FLOW_DEV_URL) and are meaningful: they check the behaviour of the project, they are not empty, they are not skipped silently and they do not only check that the process starts. A project that does not meet this is a project that has to be adapted: the change belongs to the project, not to the plugin.${built}`
}

/**
 * The spec of a task, with the criterion of the categories.
 *
 * The criterion is appended once: a task that comes back from the reviewer
 * keeps the criterion that it already has.
 *
 * A machine that requires no category at all has no criterion: the rule of
 * the categories is off.
 */
export function withTestCategoryCriterion(
  spec: FlowSpec,
  required: string[],
  categories: TestCommand[],
): FlowSpec {
  if (required.length === 0) return spec
  const criterion = testCategoryCriterion(required, categories)
  if (spec.acceptanceCriteria.includes(criterion)) return spec
  return { ...spec, acceptanceCriteria: [...spec.acceptanceCriteria, criterion] }
}

/**
 * The categories of the machine that the project does not have.
 *
 * They are the categories that the implementer has to build, or that the
 * human has to take out of the policy of the machine.
 */
export function missingCategories(required: string[], categories: TestCommand[]): string[] {
  const present = new Set(categories.map((category) => category.name))
  return required.filter((name) => !present.has(name))
}

/**
 * The line of the summary that names every category of the tests with its
 * result.
 */
export function describeCategoryResults(outcomes: TestOutcome[]): string {
  if (outcomes.length === 0) return "none configured"
  return outcomes.map((outcome) => `${outcome.name}: ${outcome.ok ? "passed" : "failed"}`).join(", ")
}

/**
 * The line of the summary that names the categories that are missing.
 *
 * A machine that requires nothing has no missing category.
 */
export function describeMissingCategories(required: string[], categories: TestCommand[]): string {
  const missing = missingCategories(required, categories)
  if (missing.length === 0) return "none"
  return missing.join(", ")
}
