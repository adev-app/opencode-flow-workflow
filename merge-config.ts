import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { basename } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * The merge of the configuration of OpenCode.
 *
 * The installer of the plugin runs this file with the runtime that the
 * machine has: bun, node, deno or npx with tsx. The file is a program of
 * TypeScript of its own, without an import of the plugin, so that every one
 * of those runtimes can run it.
 *
 * The merge never replaces the configuration: the keys that are already there
 * stay, and the rules of the plugin come after them.
 */

/** A rule of the configuration of OpenCode. */
type PermissionRule = {
  action: string
  resource: string
  effect: string
}

/** The configuration that the plugin needs. */
type PluginConfiguration = {
  default_agent: string
  worktree: { directory: string }
  permissions: PermissionRule[]
}

/** The configuration of OpenCode, as the merge reads it. */
type ExistingConfiguration = {
  $schema?: unknown
  worktree?: unknown
  permissions?: unknown
  [key: string]: unknown
}

/** The rules that the plugin needs in the configuration of OpenCode. */
export const PLUGIN_CONFIGURATION: PluginConfiguration = {
  default_agent: "orchestrator",
  worktree: { directory: "../.opencode-worktrees" },
  permissions: [
    { action: "shell", resource: "git push *", effect: "deny" },
    { action: "shell", resource: "git push", effect: "deny" },
    { action: "shell", resource: "git reset --hard *", effect: "deny" },
    { action: "shell", resource: "git clean -*", effect: "deny" },
    { action: "shell", resource: "npm publish *", effect: "deny" },
    { action: "shell", resource: "pnpm publish *", effect: "deny" },
    { action: "shell", resource: "yarn publish *", effect: "deny" },
    { action: "shell", resource: "cargo publish *", effect: "deny" },
    { action: "shell", resource: "docker push *", effect: "deny" },
  ],
}

/** The address of the schema of the configuration of OpenCode. */
export const CONFIGURATION_SCHEMA = "https://opencode.ai/config.json"

/** What the merge did with the configuration of OpenCode. */
export type MergeResult = {
  /** True when the file holds the configuration of the plugin. */
  merged: boolean
  /** What the merge did, in plain language. */
  message: string
}

/** Is this value an object with keys? */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * The configuration of OpenCode, without its comments.
 *
 * The file is JSON with comments: the comments of a line, the comments of a
 * block and the commas that come before a closing bracket are removed, and
 * what is left has to be JSON. A file that is not JSON after that is left
 * alone by the merge: the human wrote it, and the human owns it.
 */
export function parseConfiguration(raw: string): unknown {
  return JSON.parse(stripJsonc(raw)) as unknown
}

/**
 * The JSONC of OpenCode without its comments and without its trailing
 * commas.
 *
 * A string can hold the characters of a comment, and an escaped quote ends
 * the string it is in: the file is read once, and the strings are kept as
 * they are.
 */
function stripJsonc(raw: string): string {
  let out = ""
  let index = 0
  while (index < raw.length) {
    const char = raw[index]!
    if (char === '"') {
      const end = endOfTheString(raw, index)
      out += raw.slice(index, end)
      index = end
      continue
    }
    if (char === "/" && raw[index + 1] === "/") {
      // A comment of the line: it ends with the line.
      const end = raw.indexOf("\n", index)
      index = end === -1 ? raw.length : end
      continue
    }
    if (char === "/" && raw[index + 1] === "*") {
      // A comment of a block: it ends with the star and the slash.
      const end = raw.indexOf("*/", index + 2)
      index = end === -1 ? raw.length : end + 2
      continue
    }
    out += char
    index += 1
  }
  return removeTrailingCommas(out)
}

/** The end of the string that starts at the index. */
function endOfTheString(raw: string, start: number): number {
  let index = start + 1
  while (index < raw.length) {
    const char = raw[index]
    if (char === "\\") {
      // The quote that follows the backslash is a part of the string.
      index += 2
      continue
    }
    if (char === '"') return index + 1
    index += 1
  }
  return raw.length
}

/** The commas that come before a closing bracket or a closing brace. */
function removeTrailingCommas(raw: string): string {
  let out = ""
  let index = 0
  while (index < raw.length) {
    const char = raw[index]!
    if (char === '"') {
      const end = endOfTheString(raw, index)
      out += raw.slice(index, end)
      index = end
      continue
    }
    if (char === ",") {
      let next = index + 1
      while (next < raw.length && /\s/.test(raw[next]!)) next += 1
      // A comma that comes before a closing bracket is not a part of a value.
      if (raw[next] === "}" || raw[next] === "]") {
        index += 1
        continue
      }
    }
    out += char
    index += 1
  }
  return out
}

/**
 * The key of a rule of the configuration.
 *
 * The rules are compared by their content, so that a second run does not
 * write the same rule twice.
 */
function keyOfRule(rule: unknown): string {
  const record = isRecord(rule) ? rule : {}
  return JSON.stringify([record.action, record.resource, record.effect])
}

/**
 * Merge the configuration of the plugin into the file of OpenCode.
 *
 * The file is merged and never replaced: the keys that are already there
 * stay, the rules of the plugin come first, and the rules that are already
 * there come after them. A rule that is there already is not written twice.
 * A file that cannot be parsed is left alone.
 */
export function mergeOpencodeConfig(path: string): MergeResult {
  const name = basename(path)
  let existing: ExistingConfiguration = {}
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf8")
    let parsed: unknown
    try {
      parsed = parseConfiguration(raw)
    } catch {
      return {
        merged: false,
        message: `  the existing ${name} could not be parsed, it was left alone and the plugin was not configured`,
      }
    }
    if (!isRecord(parsed)) {
      return {
        merged: false,
        message: `  the existing ${name} could not be parsed, it was left alone and the plugin was not configured`,
      }
    }
    existing = parsed
  }

  const ours = PLUGIN_CONFIGURATION
  const merged: Record<string, unknown> = {
    $schema: typeof existing.$schema === "string" ? existing.$schema : CONFIGURATION_SCHEMA,
    ...ours,
    ...existing,
    worktree: {
      ...ours.worktree,
      ...(isRecord(existing.worktree) ? existing.worktree : {}),
    },
  }

  const existingRules = Array.isArray(existing.permissions) ? existing.permissions : []
  const seen = new Set<string>()
  const permissions: unknown[] = []
  for (const rule of [...ours.permissions, ...existingRules]) {
    const key = keyOfRule(rule)
    if (seen.has(key)) continue
    seen.add(key)
    permissions.push(rule)
  }
  merged.permissions = permissions

  writeFileSync(path, JSON.stringify(merged, null, 2) + "\n")
  return { merged: true, message: `  merged  ${name}` }
}

/**
 * Is this file the program of the command line?
 *
 * The runtime resolves the main module to its real path, and the command
 * line keeps the path as it was given: the two paths are compared as they
 * are on the disk, so that a symbolic link does not hide the program.
 */
export function isTheProgramOfTheCommandLine(entry: string | undefined, moduleUrl: string): boolean {
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    // The path of the command line cannot be read: the runtime knows better.
    return false
  }
}

/**
 * Is this file the program that runs?
 *
 * Node, bun and tsx know the file of the command line, and deno knows the
 * main module of the program. The check of the main module comes last, so
 * that a runtime that loads the file as a library never merges anything.
 */
function runsAsTheProgram(): boolean {
  if (isTheProgramOfTheCommandLine(process.argv[1], import.meta.url)) return true
  const meta = import.meta as ImportMeta & { main?: boolean }
  return meta.main === true
}

/** The reason of a failure, in plain language. */
function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

if (runsAsTheProgram()) {
  const path = process.argv[2]
  if (!path) {
    console.log("  the merge needs the path of the configuration of OpenCode.")
    process.exitCode = 1
  } else {
    try {
      const result = mergeOpencodeConfig(path)
      console.log(result.message)
    } catch (error) {
      console.log(`  the configuration of OpenCode could not be written: ${reasonOf(error)}`)
      process.exitCode = 1
    }
  }
}
