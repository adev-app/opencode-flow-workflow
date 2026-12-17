// The policy of the categories of the tests.
//
// The categories are a rule of the machine and not a wish of a project: the
// machine names the categories that every project of the machine has to test,
// and the plugin appends the criterion of the categories to the spec of a
// task whose project has more than the category `unit`.
//
// The criterion stands in the prompt of the implementer and on the checklist
// of the reviewer, and a change whose categories do not run against the
// preview of the worktree is not merged.

import { requiredCategoriesOf } from "./config.ts"
import type { FlowConfig, FlowSpec, TestCommand, TestOutcome } from "./types.ts"

/** The category of the tests that do not need a server. */
export const UNIT_CATEGORY = "unit"

/**
 * The criterion that the plugin appends to the spec of a task.
 *
 * It names the three things that every category of a project has to do: the
 * tests exist, they run against the preview of the worktree, and they check
 * the behaviour of the project.
 */
export function testCategoryCriterion(categories: TestCommand[]): string {
  const names = categories.map((category) => category.name).join(", ")
  return `The tests of every category of the project (${names}) exist, run against the preview of the worktree (the local domain of the machine, the URL in FLOW_DEV_URL) and are meaningful: they check the behaviour of the project, they are not empty, they are not skipped silently and they do not only check that the process starts.`
}

/**
 * Does the project have more than the category `unit`?
 *
 * A project with only the unit tests keeps its own criterion: the rule of the
 * categories is about the tests that need the application.
 */
export function hasMoreThanUnit(categories: TestCommand[]): boolean {
  return categories.some((category) => category.name !== UNIT_CATEGORY)
}

/**
 * The spec of a task, with the criterion of the categories.
 *
 * The criterion is appended once: a task that comes back from the reviewer
 * keeps the criterion that it already has.
 */
export function withTestCategoryCriterion(spec: FlowSpec, categories: TestCommand[]): FlowSpec {
  if (!hasMoreThanUnit(categories)) return spec
  const criterion = testCategoryCriterion(categories)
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

/** The categories that the machine requires, from the configuration. */
export function requiredCategories(config: FlowConfig): string[] {
  return requiredCategoriesOf(config)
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
