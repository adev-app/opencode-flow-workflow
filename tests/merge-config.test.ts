import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  PLUGIN_CONFIGURATION,
  mergeOpencodeConfig,
  parseConfiguration,
} from "../merge-config.ts"

/**
 * The tests of the merge of the configuration of OpenCode.
 *
 * The merge is the part of the plugin that the installer runs with the
 * runtime of the machine. The tests call it directly, so that they need
 * neither a runtime nor a machine.
 */

/** The folders of the tests. They go away with the tests. */
const folders: string[] = []

afterEach(() => {
  while (folders.length > 0) {
    const folder = folders.pop()
    if (folder) rmSync(folder, { recursive: true, force: true })
  }
})

/** The configuration of OpenCode of a test, in a folder of its own. */
function configurationOf(content?: string): string {
  const folder = mkdtempSync(join(tmpdir(), "flow-merge-"))
  folders.push(folder)
  const path = join(folder, "opencode.jsonc")
  if (content !== undefined) writeFileSync(path, content)
  return path
}

/** The configuration of OpenCode, as it is on the disk. */
function read(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
}

describe("the merge of the configuration of OpenCode", () => {
  it("writes the configuration of the plugin when the file is not there", () => {
    const path = configurationOf()

    const result = mergeOpencodeConfig(path)

    expect(result.merged).toBe(true)
    expect(result.message).toContain("merged")
    const merged = read(path)
    expect(merged.default_agent).toBe("orchestrator")
    expect(merged.$schema).toBe("https://opencode.ai/config.json")
    expect(merged.worktree).toEqual({ directory: "../.opencode-worktrees" })
    expect(merged.permissions).toEqual(PLUGIN_CONFIGURATION.permissions)
  })

  it("keeps the keys that are already there", () => {
    const path = configurationOf(
      JSON.stringify({ theme: "dark", default_agent: "my-agent" }, null, 2),
    )

    mergeOpencodeConfig(path)

    const merged = read(path)
    // The file is merged and never replaced: the keys of the human stay.
    expect(merged.theme).toBe("dark")
    expect(merged.default_agent).toBe("my-agent")
    // And the rules of the plugin are there.
    expect(merged.permissions).toEqual(PLUGIN_CONFIGURATION.permissions)
  })

  it("keeps the keys of the worktree that are already there", () => {
    const path = configurationOf(
      JSON.stringify({ worktree: { baseBranch: "main" } }, null, 2),
    )

    mergeOpencodeConfig(path)

    expect(read(path).worktree).toEqual({
      directory: "../.opencode-worktrees",
      baseBranch: "main",
    })
  })

  it("writes a rule that is already there only once", () => {
    const path = configurationOf(
      JSON.stringify(
        {
          permissions: [
            { action: "shell", resource: "git push *", effect: "deny" },
            { action: "shell", resource: "rm -rf *", effect: "ask" },
          ],
        },
        null,
        2,
      ),
    )

    mergeOpencodeConfig(path)

    const permissions = read(path).permissions as { resource: string }[]
    const pushed = permissions.filter((rule) => rule.resource === "git push *")
    expect(pushed).toHaveLength(1)
    // The rule of the human stays.
    expect(permissions.filter((rule) => rule.resource === "rm -rf *")).toHaveLength(1)
  })

  it("changes nothing when it runs a second time", () => {
    const path = configurationOf(
      JSON.stringify({ theme: "dark", worktree: { baseBranch: "main" } }, null, 2),
    )

    mergeOpencodeConfig(path)
    const first = readFileSync(path, "utf8")
    const second = mergeOpencodeConfig(path)

    expect(second.merged).toBe(true)
    expect(readFileSync(path, "utf8")).toBe(first)
  })

  it("leaves a file that cannot be parsed alone", () => {
    const broken = '{ "theme": "dark",\n'
    const path = configurationOf(broken)

    const result = mergeOpencodeConfig(path)

    expect(result.merged).toBe(false)
    expect(result.message).toContain("left alone")
    // The file of the human is not touched.
    expect(readFileSync(path, "utf8")).toBe(broken)
  })

  it("reads a configuration with comments", () => {
    const parsed = parseConfiguration(
      '{\n  // the theme of the machine\n  "theme": "dark" // and the rest\n}\n',
    )

    expect(parsed).toEqual({ theme: "dark" })
  })
})
