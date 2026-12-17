import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { scaffoldProject } from "../scaffold.ts"

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "flow-scaffold-"))
  const directory = join(root, "my-app")
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      dependencies: { next: "15.0.0", react: "19.0.0" },
      devDependencies: { typescript: "5.0.0" },
      scripts: { build: "next build", test: "vitest run" },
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
})
