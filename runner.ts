import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import type { CommandResult } from "./types.ts"

const MAX_OUTPUT = 40_000
const HEAD = 24_000
const TAIL = 12_000

/**
 * A command that runs outside of the plugin: git, openssl, docker.
 *
 * The machine setup takes the runner as an argument, so that the tests can
 * replace it and never touch the machine they run on.
 */
export type CommandRunner = (
  command: string,
  options?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
) => Promise<CommandResult>

/** A value inside a shell command. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** The runner that runs the commands for real. */
export const runShell: CommandRunner = async (command, options) =>
  runCommand({
    command,
    cwd: options?.cwd ?? process.cwd(),
    timeoutMs: options?.timeoutMs,
    env: options?.env,
  })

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
  if (!existsSync(options.cwd)) {
    return {
      ok: false,
      exitCode: 1,
      output: `The working directory ${options.cwd} does not exist.`,
      timedOut: false,
    }
  }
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

/**
 * Tell git that it may work in a repository, whatever user owns it.
 *
 * The worktree of OpenCode is created by its own git strategy, which runs
 * git without this option. Without the entry it refuses the repository with
 * "detected dubious ownership" and the flow cannot start.
 */
export async function ensureSafeDirectory(dir: string): Promise<boolean> {
  const system = await runCommand({
    command: `git config --system --add safe.directory ${JSON.stringify(dir)}`,
    cwd: dir,
    timeoutMs: 30_000,
  })
  if (system.ok) return true
  const global = await runCommand({
    command: `git config --global --add safe.directory ${JSON.stringify(dir)}`,
    cwd: dir,
    timeoutMs: 30_000,
  })
  return global.ok
}

/** The first commit of a repository, or undefined when there is none. */
export async function gitHasCommit(dir: string): Promise<boolean> {
  const out = await git(dir, ["rev-parse", "--verify", "HEAD"])
  return Boolean(out) && !out.startsWith("fatal")
}

/** Commit everything that is there, when the repository has no commit yet. */
export async function gitInitialCommit(dir: string, message: string): Promise<string | undefined> {
  await git(dir, ["add", "-A"])
  const status = await git(dir, ["status", "--porcelain"])
  const empty = await runCommand({
    command: "git -c safe.directory=* commit --allow-empty -m " + JSON.stringify(message),
    cwd: dir,
    timeoutMs: 120_000,
  })
  if (!empty.ok) return undefined
  if (!status) return await gitHeadSha(dir)
  return await gitHeadSha(dir)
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

/**
 * Create a worktree with git itself, for the case that the strategy of
 * OpenCode refuses the repository.
 */
export async function gitWorktreeAdd(
  dir: string,
  worktreeDir: string,
  branch: string,
  baseSha: string,
): Promise<CommandResult> {
  return runCommand({
    command: `git -c safe.directory=* worktree add -b ${branch} ${JSON.stringify(worktreeDir)} ${baseSha}`,
    cwd: dir,
    timeoutMs: 180_000,
  })
}

/** Remove a worktree with git itself. */
export async function gitWorktreeRemove(dir: string, worktreeDir: string): Promise<void> {
  await runCommand({
    command: `git -c safe.directory=* worktree remove --force ${JSON.stringify(worktreeDir)}`,
    cwd: dir,
    timeoutMs: 120_000,
  })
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
