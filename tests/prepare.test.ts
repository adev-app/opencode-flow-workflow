import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { addTools } from "../index.ts"
import {
  FLOW_CONFIG_PATH,
  PREVIEW_SKILL_PATH,
  describeChanges,
  detectE2ePreviewUsage,
  detectTestLandscape,
  formatPrepareReport,
  prepareProject,
  upgradeFlowConfig,
} from "../prepare.ts"

/**
 * A project on the disk, with the files that the tests need.
 *
 * The commands are stubbed: the tests of the plugin never run the commands
 * of a project, and they never touch the network.
 */
function projectWith(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), "flow-prepare-"))
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return directory
}

function packageJson(scripts: Record<string, string>, dependencies: Record<string, string> = {}): string {
  return JSON.stringify({ name: "my-app", scripts, dependencies }, null, 2)
}

const PLAYWRIGHT_WITH_ITS_OWN_SERVER = `import { defineConfig } from "@playwright/test"

export default defineConfig({
  use: {
    baseURL: "http://localhost:3000",
  },
  webServer: {
    command: "npm run start",
    port: 3000,
  },
})
`

const PLAYWRIGHT_WITH_THE_PREVIEW = `import { defineConfig } from "@playwright/test"

export default defineConfig({
  use: {
    baseURL: process.env.FLOW_DEV_URL,
  },
})
`

describe("the test landscape of a project", () => {
  it("finds the categories in the scripts of the project", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest", "test:e2e": "playwright test" }),
    })
    const landscape = detectTestLandscape(directory)
    expect(landscape.categories.map((category) => category.name)).toEqual(["unit", "e2e"])
    expect(landscape.categories[0]?.command).toBe("npm test")
    expect(landscape.categories[1]?.command).toBe("npm run test:e2e")
    expect(landscape.packageManager).toBe("npm")
  })

  it("finds the e2e category in a playwright configuration and in an e2e folder", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }, { "@playwright/test": "^1.0.0" }),
      "playwright.config.ts": PLAYWRIGHT_WITH_ITS_OWN_SERVER,
      "e2e/home.spec.ts": "test('the home page', async () => {})",
    })
    const landscape = detectTestLandscape(directory)
    const e2e = landscape.categories.find((category) => category.name === "e2e")
    expect(e2e).toBeTruthy()
    expect(e2e?.evidence).toContain("e2e/")
    expect(e2e?.command).toBe("npx playwright test")
    expect(landscape.frameworks).toContain("playwright")
    expect(landscape.testFolders).toContain("e2e")
  })

  it("reads the Dockerfile and the compose file of the project", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
      "Dockerfile": "FROM node:22",
      "docker-compose.yml": "services: {}",
    })
    const landscape = detectTestLandscape(directory)
    expect(landscape.hasDockerfile).toBe(true)
    expect(landscape.hasComposeFile).toBe(true)
  })

  it("names the categories that no script runs", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
      "integration/api.test.ts": "test('the api', async () => {})",
    })
    const landscape = detectTestLandscape(directory)
    const integration = landscape.categories.find((category) => category.name === "integration")
    expect(integration).toBeTruthy()
    expect(integration?.command).toBeUndefined()
  })

  it("takes the unit category from a generic folder only with a configuration file", () => {
    const directory = projectWith({
      "package.json": packageJson({}),
      "tests/app.test.ts": "test('the app', async () => {})",
    })
    const landscape = detectTestLandscape(directory)
    // A generic folder alone does not say that the project has unit tests.
    expect(landscape.categories.map((category) => category.name)).toEqual([])

    const withConfig = projectWith({
      "package.json": packageJson({}),
      "tests/app.test.ts": "test('the app', async () => {})",
      "vitest.config.ts": "export default { test: {} }\n",
    })
    const landscapeOfConfig = detectTestLandscape(withConfig)
    const unit = landscapeOfConfig.categories.find((category) => category.name === "unit")
    expect(unit).toBeTruthy()
    expect(unit?.evidence).toContain("vitest.config.ts")
  })

  it("takes the unit category from a folder that names it", () => {
    const directory = projectWith({
      "package.json": packageJson({}),
      "__tests__/app.test.ts": "test('the app', async () => {})",
    })
    const landscape = detectTestLandscape(directory)
    const unit = landscape.categories.find((category) => category.name === "unit")
    expect(unit).toBeTruthy()
    expect(unit?.evidence).toContain("__tests__/")
  })

  it("takes the e2e category from a configuration file of its own", () => {
    const directory = projectWith({
      "package.json": packageJson({}, { "@playwright/test": "^1.0.0" }),
      "playwright.config.ts": PLAYWRIGHT_WITH_ITS_OWN_SERVER,
      "tests/home.spec.ts": "test('the home page', async () => {})",
    })
    const landscape = detectTestLandscape(directory)
    const e2e = landscape.categories.find((category) => category.name === "e2e")
    expect(e2e).toBeTruthy()
    expect(e2e?.evidence).toContain("playwright.config.ts")
    expect(e2e?.command).toBe("npx playwright test")
  })
})

describe("the e2e suite of a project", () => {
  it("names the file and the line that bring their own server", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
      "playwright.config.ts": PLAYWRIGHT_WITH_ITS_OWN_SERVER,
    })
    const usage = detectE2ePreviewUsage(directory)
    expect(usage.usesPreview).toBe(false)
    expect(usage.startsOwnServer).toBe(true)
    expect(usage.file).toBe("playwright.config.ts")
    expect(usage.line).toBe(5)
    expect(usage.baseUrl).toBe("http://localhost:3000")
    expect(usage.change).toContain("FLOW_DEV_URL")
    expect(usage.change).toContain("webServer")
  })

  it("sees a suite that takes its base URL from the preview", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
      "playwright.config.ts": PLAYWRIGHT_WITH_THE_PREVIEW,
    })
    const usage = detectE2ePreviewUsage(directory)
    expect(usage.usesPreview).toBe(true)
    expect(usage.startsOwnServer).toBe(false)
  })

  it("says that a project without an e2e suite has nothing to decide", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
    })
    const report = prepareProject(directory)
    expect(report.e2e.file).toBeUndefined()
    expect(formatPrepareReport(report)).toContain("The project has no e2e suite")
  })

  it("reports the e2e suite of a project whose suite lives in a tests folder", () => {
    const directory = projectWith({
      "package.json": packageJson({}, { "@playwright/test": "^1.0.0" }),
      "playwright.config.ts": PLAYWRIGHT_WITH_ITS_OWN_SERVER,
      "tests/home.spec.ts": "test('the home page', async () => {})",
    })
    const report = prepareProject(directory)
    // The report is decided by the configuration file of the suite and not
    // only by the category.
    expect(report.e2e.file).toBe("playwright.config.ts")
    expect(report.e2e.line).toBe(5)
    expect(report.e2e.startsOwnServer).toBe(true)
    const text = formatPrepareReport(report)
    expect(text).toContain("playwright.config.ts:5")
    expect(text).toContain("What the implementer has to change")
    expect(text).not.toContain("The project has no e2e suite")
  })

  it("says that a suite of the preview runs against the preview", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest", "test:e2e": "playwright test" }),
      "playwright.config.ts": PLAYWRIGHT_WITH_THE_PREVIEW,
    })
    const report = prepareProject(directory)
    expect(report.e2e.usesPreview).toBe(true)
    expect(formatPrepareReport(report)).toContain("runs against the preview of the worktree")
  })

  it("names the change when the configuration file names no base URL", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
      "playwright.config.ts": 'export default { use: { browserName: "chromium" } }\n',
    })
    const report = prepareProject(directory)
    // The file is there, so the suite is reported: the base URL of a suite
    // that names none has to come from the preview.
    expect(report.e2e.file).toBe("playwright.config.ts")
    expect(report.e2e.usesPreview).toBe(false)
    expect(report.e2e.change).toContain("FLOW_DEV_URL")
  })
})

describe("the upgrade of an old configuration", () => {
  it("adds the categories and keeps every choice of the human", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest", "test:e2e": "playwright test" }),
      ".opencode/flow.json": JSON.stringify(
        {
          test: { command: "npm run test:unit", timeoutMs: 900000 },
          limits: { maxFixRounds: 8 },
          somethingOfTheHuman: { keep: true },
        },
        null,
        2,
      ),
    })
    const landscape = detectTestLandscape(directory)
    const upgrade = upgradeFlowConfig(
      JSON.parse(readFileSync(join(directory, FLOW_CONFIG_PATH), "utf8")),
      landscape,
    )
    const file = upgrade.file as {
      test: { command?: string; categories?: { name: string }[]; timeoutMs?: number }
      limits: { maxFixRounds?: number }
      somethingOfTheHuman?: { keep?: boolean }
    }
    // The categories come from the landscape of the project.
    expect(file.test.categories?.map((category) => category.name)).toEqual(["unit", "e2e"])
    // The choices of the human stay as they are.
    expect(file.test.command).toBe("npm run test:unit")
    expect(file.test.timeoutMs).toBe(900000)
    expect(file.limits.maxFixRounds).toBe(8)
    expect(file.somethingOfTheHuman?.keep).toBe(true)
    // The difference names what changed.
    expect(describeChanges(upgrade.changes)).toContain("test.categories")
    expect(upgrade.kept).toContain("test.command")
  })

  it("keeps the categories that the human has set", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest", "test:e2e": "playwright test" }),
    })
    const landscape = detectTestLandscape(directory)
    const upgrade = upgradeFlowConfig(
      { test: { categories: [{ name: "unit", command: "npm run mine" }] } },
      landscape,
    )
    const file = upgrade.file as { test: { categories?: { name: string; command: string }[] } }
    expect(file.test.categories).toEqual([{ name: "unit", command: "npm run mine" }])
    expect(upgrade.changes.find((change) => change.path === "test.categories")).toBeUndefined()
  })
})

describe("the migration of a project", () => {
  it("writes nothing without a confirmation", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
    })
    const report = prepareProject(directory)
    expect(report.written).toEqual([])
    expect(existsSync(join(directory, FLOW_CONFIG_PATH))).toBe(false)
    expect(existsSync(join(directory, PREVIEW_SKILL_PATH))).toBe(false)
  })

  it("writes the rules of the preview into a file of its own", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest", "test:e2e": "playwright test" }),
      "playwright.config.ts": PLAYWRIGHT_WITH_ITS_OWN_SERVER,
      "AGENTS.md": "# The instructions of the project\n",
    })
    prepareProject(directory, { write: true })
    const skill = readFileSync(join(directory, PREVIEW_SKILL_PATH), "utf8")
    expect(skill).toContain("FLOW_DEV_URL")
    expect(skill).toContain("`unit`")
    expect(skill).toContain("`e2e`")
    expect(skill).toContain("playwright.config.ts")
    // The files of the project are never touched.
    expect(readFileSync(join(directory, "AGENTS.md"), "utf8")).toBe("# The instructions of the project\n")
    expect(existsSync(join(directory, FLOW_CONFIG_PATH))).toBe(true)
  })

  it("reports what it did, what it kept and what it could not do", () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
    })
    const report = prepareProject(directory, { write: true })
    const text = formatPrepareReport(report)
    expect(text).toContain("The landscape of the tests of the project")
    expect(text).toContain("unit")
    expect(text).toContain("The changes:")
    expect(text).toContain("Written:")
    expect(text).not.toContain("Nothing was written")
  })
})

type Tool = {
  name: string
  execute: (input: unknown, context: unknown) => Promise<{ content: string }>
}

function toolOfThePlugin(name: string, ctx: unknown): Tool {
  const tools: Tool[] = []
  const editor = { add: (tool: Tool) => tools.push(tool) }
  addTools(ctx as never)(editor)
  const tool = tools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`the tool ${name} is not there`)
  return tool
}

function contextOf(directory: string): unknown {
  return {
    session: { get: async () => ({ location: { directory } }) },
    permission: { assert: async () => undefined },
    location: { directory },
  }
}

describe("the tool of the migration", () => {
  it("reports the plan and writes nothing without a confirmation", async () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
    })
    const tool = toolOfThePlugin("flow_prepare", contextOf(directory))
    const answer = await tool.execute({}, { sessionID: "s", agent: "orchestrator", messageID: "m", id: "i" })
    expect(answer.content).toContain("Nothing was written")
    expect(answer.content).toContain("confirm: true")
    expect(existsSync(join(directory, FLOW_CONFIG_PATH))).toBe(false)
  })

  it("writes the files when the human confirms", async () => {
    const directory = projectWith({
      "package.json": packageJson({ test: "vitest" }),
    })
    const tool = toolOfThePlugin("flow_prepare", contextOf(directory))
    const answer = await tool.execute(
      { confirm: true },
      { sessionID: "s", agent: "orchestrator", messageID: "m", id: "i" },
    )
    expect(answer.content).toContain("Written:")
    expect(existsSync(join(directory, FLOW_CONFIG_PATH))).toBe(true)
    expect(existsSync(join(directory, PREVIEW_SKILL_PATH))).toBe(true)
  })
})
