import { configDefaults, defineConfig } from "vitest/config"

/**
 * The categories of the tests that run against the preview of the worktree.
 *
 * They live in a folder of their own, and they run one by one: the name of
 * the category is in the environment.
 */
const CATEGORY_FOLDERS = ["e2e", "integration", "system"]

/** The category of the tests that run, when it is not the unit one. */
const category = process.env.FLOW_TEST_CATEGORY?.trim()

export default defineConfig({
  test: {
    // The unit tests run with `npm test`. A category runs the tests of its
    // own folder, and nothing else.
    include: category ? [`tests/${category}/**/*.test.ts`] : ["tests/**/*.test.ts"],
    exclude: category
      ? configDefaults.exclude
      : [...configDefaults.exclude, ...CATEGORY_FOLDERS.map((folder) => `tests/${folder}/**`)],
  },
})
