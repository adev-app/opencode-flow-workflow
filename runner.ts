import { spawn } from "node:child_process"
import type { CommandResult } from "./types.ts"

const MAX_OUTPUT = 40_000
const HEAD = 24_000
const TAIL = 12_000

/** Keep the head and the tail of a long output; the middle is noise. */
export function truncate(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text
  const head = text.slice(0, HEAD)
  const tail = text.slice(-TAIL)
  const dropped = text.length - HEAD - TAIL
  return `${head}\n\n... [${dropped} characters omitted] ...\n\n${tail}`
}

export async function runCommand(options: {
  command: string
  cwd: string
  timeoutMs?: number
  env?: Record<string, string>
}): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 600_000
  return new Promise((resolve) => {
    let output = ""
    let timedOut = false
    let settled = false
    const child = spawn(options.command, {
      cwd: options.cwd,
      shell: true,
      env: { ...process.env, ...(options.env ?? {}) },
    })
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGKILL")
      } catch {}
    }, timeoutMs)
    const collect = (chunk: Buffer | string) => {
      output += chunk.toString()
      if (output.length > MAX_OUTPUT * 4) output = output.slice(-MAX_OUTPUT * 2)
    }
    child.stdout?.on("data", collect)
    child.stderr?.on("data", collect)
    const finish = (exitCode: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        ok: exitCode === 0 && !timedOut,
        exitCode,
        output: truncate(output),
        timedOut,
      })
    }
    child.on("error", (err) => {
      output += `\n${String(err)}`
      finish(null)
    })
    child.on("close", (code) => finish(code))
  })
}

/** Run a git command in a directory and return its trimmed stdout. */
export async function git(dir: string, args: string[]): Promise<string> {
  // `safe.directory` keeps git from refusing a repository that belongs to
  // another user, which is the normal case when the server runs as root and
  // the project belongs to the user of the machine.
  const result = await runCommand({
    command: `git -c safe.directory=* ${args.join(" ")}`,
    cwd: dir,
    timeoutMs: 120_000,
  })
  return result.output.trim()
}

export async function gitBranch(dir: string): Promise<string | undefined> {
  const out = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (!out || out.startsWith("fatal")) return undefined
  return out
}

export async function gitHeadSha(dir: string): Promise<string | undefined> {
  const out = await git(dir, ["rev-parse", "HEAD"])
  if (!out || out.startsWith("fatal")) return undefined
  return out
}

/** True when the working tree has no changes. */
export async function gitIsClean(dir: string): Promise<boolean> {
  const out = await git(dir, ["status", "--porcelain"])
  return out.length === 0
}

/** Create or reset a branch at the current HEAD. */
export async function gitEnsureBranch(dir: string, branch: string): Promise<void> {
  await git(dir, ["checkout", "-B", branch])
}

export async function gitCommitAll(dir: string, message: string): Promise<string | undefined> {
  await git(dir, ["add", "-A"])
  const status = await git(dir, ["status", "--porcelain"])
  if (!status) return undefined
  await git(dir, ["commit", "-m", message])
  return gitHeadSha(dir)
}

export async function gitDeleteBranch(dir: string, branch: string): Promise<void> {
  await git(dir, ["branch", "-D", branch])
}

/** Merge a branch into the current branch of a checkout. Returns the output. */
export async function gitMerge(dir: string, branch: string, message: string): Promise<CommandResult> {
  return runCommand({
    command: `git merge --no-ff --no-edit -m ${JSON.stringify(message)} ${branch}`,
    cwd: dir,
    timeoutMs: 120_000,
  })
}

export async function gitMergeAbort(dir: string): Promise<void> {
  await git(dir, ["merge", "--abort"])
}

/** A short diff summary between the base commit and HEAD. */
export async function gitDiffStat(dir: string, baseSha: string): Promise<string> {
  return git(dir, ["diff", "--stat", `${baseSha}..HEAD`])
}
