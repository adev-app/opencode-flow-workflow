import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { scaffoldProject } from "../scaffold.ts"

function project(scripts?: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "flow-scaffold-"))
  const directory = join(root, "my-app")
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      dependencies: { next: "15.0.0", react: "19.0.0" },
      devDependencies: { typescript: "5.0.0" },
      scripts: scripts ?? { build: "next build", test: "vitest run" },
    }),
  )
  mkdirSync(join(directory, "src"), { recursive: true })
  return directory
}

describe("the scaffolding of a project", () => {
  it("names the variables of the preview in the conventions and in the AGENTS.md", () => {
    const directory = project()
    scaffoldProject(directory)

    const conventions = readFileSync(
      join(directory, ".opencode", "skills", "project-conventions", "SKILL.md"),
      "utf8",
    )
    expect(conventions).toContain("FLOW_DEV_URL")
    expect(conventions).toContain("FLOW_DEV_HOST")
    expect(conventions).toContain("FLOW_PROXY_CA")
    expect(conventions).toContain("e2e")

    const agents = readFileSync(join(directory, "AGENTS.md"), "utf8")
    expect(agents).toContain("FLOW_DEV_URL")
    expect(agents).toContain("FLOW_PROXY_CA")
  })

  it("writes the stack of the project in the flow configuration", () => {
    const directory = project()
    scaffoldProject(directory)
    const config = JSON.parse(readFileSync(join(directory, ".opencode", "flow.json"), "utf8")) as {
      preview: { stack?: string }
    }
    expect(config.preview.stack).toBe("next")
  })

  it("writes the categories of the tests of the project", () => {
    const directory = project({
      build: "next build",
      test: "vitest run",
      "test:unit": "vitest run unit",
      "test:e2e": "vitest run e2e",
      "test:integration": "vitest run integration",
      "test:system": "vitest run system",
    })
    scaffoldProject(directory)
    const config = JSON.parse(readFileSync(join(directory, ".opencode", "flow.json"), "utf8")) as {
      test: { command?: string; categories?: { name: string; command: string }[] }
    }
    expect(config.test.categories).toEqual([
      { name: "unit", command: "npm run test:unit" },
      { name: "e2e", command: "npm run test:e2e" },
      { name: "integration", command: "npm run test:integration" },
      { name: "system", command: "npm run test:system" },
    ])
  })

  it("keeps the whole test command as the category unit", () => {
    const directory = project()
    scaffoldProject(directory)
    const config = JSON.parse(readFileSync(join(directory, ".opencode", "flow.json"), "utf8")) as {
      test: { command?: string; categories?: { name: string; command: string }[] }
    }
    expect(config.test.command).toBe("npm test")
    expect(config.test.categories).toEqual([{ name: "unit", command: "npm test" }])
  })

  it("names the categories of the tests in the conventions of the project", () => {
    const directory = project({
      build: "next build",
      test: "vitest run",
      "test:unit": "vitest run unit",
      "test:e2e": "vitest run e2e",
    })
    scaffoldProject(directory)

    const conventions = readFileSync(
      join(directory, ".opencode", "skills", "project-conventions", "SKILL.md"),
      "utf8",
    )
    expect(conventions).toContain("categories")
    // The conventions name the categories, the preview and the variables of
    // the tests, in the words of the agents.
    expect(conventions).toContain("`unit` — `npm run test:unit`")
    expect(conventions).toContain("`e2e` — `npm run test:e2e`")
    expect(conventions).toContain("FLOW_DEV_URL")
    expect(conventions).toContain("A test that starts a server of its own does not test the preview")

    const agents = readFileSync(join(directory, "AGENTS.md"), "utf8")
    expect(agents).toContain("npm run test:unit")
    expect(agents).toContain("npm run test:e2e")
  })

  it("does not write a stack that the project only guesses", () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-scaffold-"))
    const projectDir = join(directory, "my-app")
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(
      join(projectDir, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" } }),
    )
    scaffoldProject(projectDir)
    const config = JSON.parse(readFileSync(join(projectDir, ".opencode", "flow.json"), "utf8")) as {
      preview: { stack?: string }
    }
    // The stack of a preview is detected when its image is built. A guess
    // would keep the preview of a project that starts empty on the wrong
    // stack.
    expect(config.preview.stack).toBeUndefined()
  })

  it("names the variables of the preview in the conventions of the project", () => {
    const directory = project()
    mkdirSync(join(directory, ".opencode"), { recursive: true })
    writeFileSync(
      join(directory, ".opencode", "flow.json"),
      JSON.stringify({
        preview: { env: { DATABASE_URL: "file:/app/prisma/dev.db", SESSION_SECRET: "${SESSION_SECRET}" } },
      }),
    )
    scaffoldProject(directory)

    const conventions = readFileSync(
      join(directory, ".opencode", "skills", "project-conventions", "SKILL.md"),
      "utf8",
    )
    expect(conventions).toContain("preview.env")
    expect(conventions).toContain("`DATABASE_URL`")
    expect(conventions).toContain("`SESSION_SECRET`")
    // The values of the variables never come into the conventions.
    expect(conventions).not.toContain("file:/app/prisma/dev.db")
  })
})
