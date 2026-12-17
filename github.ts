import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { scaffoldProject } from "./scaffold.ts"
import { runShell, shellQuote, type CommandRunner } from "./runner.ts"
import type { CommandResult } from "./types.ts"

/**
 * GitHub for the machine.
 *
 * The token of GitHub lives in the file of the GitHub CLI, outside of every
 * repository: `~/.config/gh/hosts.yml`. The plugin reads and writes that file
 * with a careful parser, and it never rewrites an entry that it does not
 * understand.
 *
 * The token never appears in a command line, in a log, in a report or in a
 * prompt. Git gets it through `GIT_ASKPASS`, with a helper that reads it
 * from the secret file of the machine. The API of GitHub gets it through
 * `curl --netrc-file`, with a file that only the machine can read.
 */

/** The host of the API of GitHub. */
export const GITHUB_API_HOST = "api.github.com"

/** The host of the repositories of GitHub. */
export const GITHUB_HOST = "github.com"

/** The file of the GitHub CLI. It belongs to the human, never to a repository. */
export function ghHostsPath(): string {
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config")
  return join(configHome, "gh", "hosts.yml")
}

/** The folder of the secret of the machine. */
export function githubSecretDir(stateDir: string): string {
  return join(stateDir, "github")
}

/** The file with the token of the machine. Only the machine can read it. */
export function githubSecretPath(stateDir: string): string {
  return join(githubSecretDir(stateDir), "token")
}

/** The helper that gives the token to git. */
export function askpassHelperPath(stateDir: string): string {
  return join(githubSecretDir(stateDir), "askpass.sh")
}

/** The file with the token in the format of netrc, for curl. */
export function githubNetrcPath(stateDir: string, name = "netrc"): string {
  return join(githubSecretDir(stateDir), name)
}

// ------------------------------------------------------------ the hosts file

/** One account of the file of the GitHub CLI, with its token. */
export type GithubEntry = {
  /** The section of the entry: the account of a person or an organization. */
  section: "users" | "organizations"
  /** The name of the account or of the organization. */
  name: string
  /** The token of the entry. */
  token: string
}

/** One line of the file of the GitHub CLI. */
type HostsLine = {
  /** The line as it is in the file. */
  raw: string
  /** The number of spaces in front of it. */
  indent: number
  /** The line without the spaces in front of it. */
  content: string
}

/** The lines of the file, with the indent and the content of every one of them. */
function parseLines(text: string): HostsLine[] {
  return text.split("\n").map((raw) => ({
    raw,
    indent: raw.length - raw.trimStart().length,
    content: raw.trim(),
  }))
}

/** The end of the block that follows a line: the lines that are more indented. */
function blockEnd(lines: HostsLine[], from: number): number {
  const indent = lines[from]?.indent ?? 0
  let end = from + 1
  while (end < lines.length) {
    const line = lines[end]!
    if (line.content.length === 0 || line.content.startsWith("#")) {
      end += 1
      continue
    }
    if (line.indent <= indent) break
    end += 1
  }
  return end
}

/** The line with this content inside the block that follows a line. */
function findChild(lines: HostsLine[], from: number, content: string): number {
  const end = blockEnd(lines, from)
  for (let index = from + 1; index < end; index += 1) {
    if (lines[index]!.content === content) return index
  }
  return -1
}

/** Does the line have a block of its own? */
function hasChildren(lines: HostsLine[], index: number): boolean {
  const indent = lines[index]!.indent
  const end = blockEnd(lines, index)
  for (let at = index + 1; at < end; at += 1) {
    const line = lines[at]!
    if (line.content.length === 0) continue
    return line.indent > indent
  }
  return false
}

/** The line of the host of the file, when there is one. */
function findHostLine(lines: HostsLine[]): number {
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.content === `${GITHUB_HOST}:`) return index
  }
  return -1
}

/** The line of an account inside a section, when it is there. */
function findAccountLine(lines: HostsLine[], sectionLine: number, name: string): number {
  const end = blockEnd(lines, sectionLine)
  for (let index = sectionLine + 1; index < end; index += 1) {
    const line = lines[index]!
    if (!line.content.endsWith(":")) continue
    if (line.content.slice(0, -1).trim() !== name) continue
    if (!hasChildren(lines, index)) continue
    return index
  }
  return -1
}

/** The line of the token inside an account, when it is there. */
function findTokenLine(lines: HostsLine[], accountLine: number): number {
  const end = blockEnd(lines, accountLine)
  for (let index = accountLine + 1; index < end; index += 1) {
    if (lines[index]!.content.startsWith("oauth_token:")) return index
  }
  return -1
}

/** The value of a YAML scalar, without its quotes. */
function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value
}

/** A value of YAML that never breaks the file. */
function yamlScalar(value: string): string {
  if (/^[A-Za-z0-9_.\-]+$/.test(value)) return value
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

/**
 * Every account of the file of the GitHub CLI, with its token.
 *
 * The parser reads the file of the GitHub CLI and nothing else: an entry
 * that it does not understand is never rewritten.
 */
export function parseGithubEntries(text: string): GithubEntry[] {
  const lines = parseLines(text)
  const host = findHostLine(lines)
  if (host === -1) return []
  const entries: GithubEntry[] = []
  for (const section of ["users", "organizations"] as const) {
    const sectionLine = findChild(lines, host, `${section}:`)
    if (sectionLine === -1) continue
    const end = blockEnd(lines, sectionLine)
    for (let index = sectionLine + 1; index < end; index += 1) {
      const line = lines[index]!
      if (!line.content.endsWith(":")) continue
      if (!hasChildren(lines, index)) continue
      const name = line.content.slice(0, -1).trim()
      if (!name) continue
      const tokenLine = findTokenLine(lines, index)
      if (tokenLine === -1) continue
      const token = unquote(lines[tokenLine]!.content.slice("oauth_token:".length).trim())
      if (!token) continue
      entries.push({ section, name, token })
    }
  }
  return entries
}

/** The index where a block of lines goes at the end of a block. */
function insertIndex(lines: HostsLine[], end: number): number {
  let index = end
  while (index > 0 && lines[index - 1]!.content.length === 0) index -= 1
  return index
}

/** The file with a block of lines in it. */
function withLines(lines: HostsLine[], at: number, block: string[]): string {
  const added = block.map((raw) => ({
    raw,
    indent: raw.length - raw.trimStart().length,
    content: raw.trim(),
  }))
  const next = [...lines.slice(0, at), ...added, ...lines.slice(at)]
  return next.map((line) => line.raw).join("\n")
}

/** The file with a block of lines at the end of it. */
function withBlock(text: string, block: string[]): string {
  const base = text.length === 0 ? "" : text.endsWith("\n") ? text : `${text}\n`
  return `${base}${block.join("\n")}\n`
}

/**
 * The file of the GitHub CLI with the entry of the plugin in it.
 *
 * The file is edited line by line: only the line of the token of the entry
 * changes, and every other account stays as it is. An entry that is not
 * there yet is added at the end of its section.
 */
export function setGithubEntry(text: string, entry: GithubEntry): string {
  const lines = parseLines(text)
  const token = `oauth_token: ${yamlScalar(entry.token)}`
  const host = findHostLine(lines)
  if (host === -1) {
    return withBlock(text, [
      `${GITHUB_HOST}:`,
      `    ${entry.section}:`,
      `        ${entry.name}:`,
      `            ${token}`,
    ])
  }
  const sectionLine = findChild(lines, host, `${entry.section}:`)
  if (sectionLine === -1) {
    return withLines(lines, insertIndex(lines, blockEnd(lines, host)), [
      `    ${entry.section}:`,
      `        ${entry.name}:`,
      `            ${token}`,
    ])
  }
  const accountLine = findAccountLine(lines, sectionLine, entry.name)
  if (accountLine === -1) {
    return withLines(lines, insertIndex(lines, blockEnd(lines, sectionLine)), [
      `        ${entry.name}:`,
      `            ${token}`,
    ])
  }
  const tokenLine = findTokenLine(lines, accountLine)
  if (tokenLine === -1) {
    return withLines(lines, insertIndex(lines, blockEnd(lines, accountLine)), [`            ${token}`])
  }
  const indent = " ".repeat(lines[tokenLine]!.indent)
  lines[tokenLine] = {
    raw: `${indent}${token}`,
    indent: lines[tokenLine]!.indent,
    content: token,
  }
  return lines.map((line) => line.raw).join("\n")
}

/**
 * Write the file of the GitHub CLI.
 *
 * The file keeps the mode 0600 and its folder keeps the mode 0700: the token
 * of the machine belongs to the machine alone.
 */
export function writeGithubHosts(path: string, text: string): void {
  const folder = dirname(path)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  try {
    chmodSync(folder, 0o700)
  } catch {
    // The folder belongs to another user. The file still keeps its mode.
  }
  const temporary = `${path}.tmp-${process.pid}`
  writeFileSync(temporary, text, { mode: 0o600 })
  renameSync(temporary, path)
  chmodSync(path, 0o600)
}

/** The token of the machine, with the account it belongs to. */
export type GithubToken = {
  /** The token itself. It never leaves the machine. */
  token: string
  /** The section the entry is in. */
  section: "users" | "organizations"
  /** The name of the account or of the organization, when it is known. */
  name: string
}

/**
 * The token of the machine.
 *
 * The file of the GitHub CLI is the place where the token lives. The entry
 * of the plugin is the one that the machine knows, or the first one that is
 * there. The secret file of the machine follows: it holds the token of the
 * file of the GitHub CLI, and it is the fallback when that file is not
 * there.
 */
export function readGithubToken(options: {
  /** The file of the GitHub CLI. */
  hostsPath?: string
  /** The state directory of the machine. */
  stateDir?: string
  /** The account of the plugin, when the machine knows it. */
  account?: string
  /** The organization of the plugin, when the machine knows it. */
  organization?: string
}): GithubToken | undefined {
  const hostsPath = options.hostsPath ?? ghHostsPath()
  let text = ""
  try {
    text = readFileSync(hostsPath, "utf8")
  } catch {
    // The file of the GitHub CLI is not there. The secret of the machine is
    // the fallback.
  }
  const entries = parseGithubEntries(text)
  const wanted = entries.find((entry) => {
    if (options.organization) {
      return entry.section === "organizations" && entry.name === options.organization
    }
    if (options.account) return entry.section === "users" && entry.name === options.account
    return true
  })
  if (wanted) {
    if (options.stateDir) writeGithubSecret(options.stateDir, wanted.token)
    return { token: wanted.token, section: wanted.section, name: wanted.name }
  }
  if (options.stateDir) {
    const secret = readGithubSecret(options.stateDir)
    if (secret) {
      return {
        token: secret,
        section: options.organization ? "organizations" : "users",
        name: options.organization ?? options.account ?? "",
      }
    }
  }
  return undefined
}

// ------------------------------------------------------------ the secret file

/** Write the secret of the machine. Only the machine can read it. */
export function writeGithubSecret(stateDir: string, token: string): void {
  const folder = githubSecretDir(stateDir)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const path = githubSecretPath(stateDir)
  writeFileSync(path, `${token}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
}

/** The secret of the machine, when it is there. */
export function readGithubSecret(stateDir: string): string | undefined {
  try {
    const raw = readFileSync(githubSecretPath(stateDir), "utf8").trim()
    return raw.length > 0 ? raw : undefined
  } catch {
    return undefined
  }
}

/**
 * The helper that gives the token to git.
 *
 * Git asks for a name and for a secret. The helper answers the name of the
 * machine and reads the secret from the file of the machine, so that the
 * token never appears in a command line, in a log or in a report.
 */
export function writeAskpassHelper(stateDir: string): string {
  const folder = githubSecretDir(stateDir)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const path = askpassHelperPath(stateDir)
  writeFileSync(path, askpassScript(githubSecretPath(stateDir)), { mode: 0o700 })
  chmodSync(path, 0o700)
  return path
}

function askpassScript(secret: string): string {
  return [
    "#!/bin/sh",
    "# The askpass helper of the flow plugin.",
    "#",
    "# Git asks for a name and for a secret. The secret is read from the file",
    "# of the machine, so that the token never appears in a command line, in a",
    "# log or in a report.",
    `secret=${shellQuote(secret)}`,
    'case "$1" in',
    "  *sername*) printf '%s\\n' 'x-access-token' ;;",
    '  *) cat "$secret" ;;',
    "esac",
    "",
  ].join("\n")
}

/**
 * The environment that gives the token to git.
 *
 * The token goes into the secret file of the machine, and the helper of the
 * machine reads it from there. Git never asks the terminal for it.
 */
export function prepareGithubAuth(stateDir: string, token: string): Record<string, string> {
  writeGithubSecret(stateDir, token)
  const helper = writeAskpassHelper(stateDir)
  return { GIT_ASKPASS: helper, GIT_TERMINAL_PROMPT: "0" }
}

/**
 * The environment of git for the machine.
 *
 * Git never asks the terminal for a secret: it either gets the token
 * through the helper of the machine, or it fails without asking. The secret
 * of the machine is used when the caller has no token of its own.
 */
export function gitAuthEnv(
  stateDir: string | undefined,
  token: string | undefined,
): Record<string, string> {
  if (!stateDir) return { GIT_TERMINAL_PROMPT: "0" }
  if (token) return prepareGithubAuth(stateDir, token)
  if (readGithubSecret(stateDir)) {
    return { GIT_ASKPASS: writeAskpassHelper(stateDir), GIT_TERMINAL_PROMPT: "0" }
  }
  return { GIT_TERMINAL_PROMPT: "0" }
}

// ------------------------------------------------------------------ the API

/** The answer of the API of GitHub. */
export type GithubApiAnswer = {
  /** The status of the answer. */
  status: number
  /** The body of the answer. */
  body: string
  /** The headers of the answer, with their names in small letters. */
  headers: Record<string, string>
}

/** The answer of curl, with the headers and the status of the request. */
export function parseCurlAnswer(output: string): GithubApiAnswer {
  const text = output.trimEnd()
  const lastLine = text.lastIndexOf("\n")
  const status = Number((lastLine === -1 ? text : text.slice(lastLine + 1)).trim())
  const rest = lastLine === -1 ? "" : text.slice(0, lastLine)
  const headers: Record<string, string> = {}
  let body = rest
  const separator = rest.indexOf("\r\n\r\n")
  const width = 4
  if (separator !== -1) {
    for (const line of rest.slice(0, separator).split(/\r?\n/)) {
      const at = line.indexOf(":")
      if (at === -1) continue
      headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim()
    }
    body = rest.slice(separator + width)
  }
  return { status: Number.isFinite(status) ? status : 0, body, headers }
}

/** The file of netrc for the API of GitHub. Only the machine can read it. */
export function writeGithubNetrc(stateDir: string, token: string, name = "netrc"): string {
  const folder = githubSecretDir(stateDir)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const path = githubNetrcPath(stateDir, name)
  writeFileSync(path, `machine ${GITHUB_API_HOST} login x-access-token password ${token}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  return path
}

/** The file of netrc goes away as soon as the call is done. */
export function removeGithubNetrc(stateDir: string, name = "netrc"): void {
  try {
    rmSync(githubNetrcPath(stateDir, name), { force: true })
  } catch {
    // The file is gone or was never there.
  }
}

/** The number of the calls of the API. Every call gets its own file. */
let netrcCalls = 0

/**
 * A call to the API of GitHub.
 *
 * The token goes through a file of netrc that only the machine can read, and
 * never through the command line.
 */
export async function githubApi(options: {
  /** The path of the API, for example `/user`. */
  path: string
  method?: "GET" | "POST"
  /** The body of the call, when there is one. */
  body?: unknown
  token: string
  stateDir: string
  runner?: CommandRunner
}): Promise<GithubApiAnswer> {
  const runner = options.runner ?? runShell
  // Every call gets its own file of netrc: two calls that run at the same
  // time never fight over the same file.
  netrcCalls += 1
  const name = `netrc-${process.pid}-${netrcCalls}`
  const netrc = writeGithubNetrc(options.stateDir, options.token, name)
  try {
    const args = [
      "curl",
      "--netrc-file",
      shellQuote(netrc),
      "--silent",
      "--show-error",
      "--include",
      "--write-out",
      shellQuote("\n%{http_code}"),
      "--header",
      shellQuote("Accept: application/vnd.github+json"),
      "--header",
      shellQuote("X-GitHub-Api-Version: 2022-11-28"),
    ]
    if (options.method === "POST") {
      args.push("--request", "POST", "--header", shellQuote("Content-Type: application/json"))
    }
    if (options.body !== undefined) {
      args.push("--data", shellQuote(JSON.stringify(options.body)))
    }
    args.push(shellQuote(`https://${GITHUB_API_HOST}${options.path}`))
    const result = await runner(args.join(" "), { timeoutMs: 60_000 })
    if (!result.ok && result.output.trim().length === 0) {
      return { status: 0, body: "", headers: {} }
    }
    return parseCurlAnswer(result.output)
  } finally {
    removeGithubNetrc(options.stateDir, name)
  }
}

/** A value of the body of the API, when it is a string. */
function jsonString(body: string, key: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== "object" || parsed === null) return undefined
    const value = (parsed as Record<string, unknown>)[key]
    return typeof value === "string" && value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/** The scopes of a classic token, when GitHub names them. */
function parseScopes(header: string | undefined): string[] | undefined {
  if (!header) return undefined
  const scopes = header
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0)
  return scopes.length > 0 ? scopes : undefined
}

/** What the API of GitHub says about a token. */
export type GithubCheck = {
  /** True when GitHub accepted the token. */
  ok: boolean
  /** The login of the account of the person, when the token reaches one. */
  login?: string
  /** The organizations the token can reach. */
  organizations?: string[]
  /** The scopes of the token, when GitHub names them. */
  scopes?: string[]
  /** Why the token does not work, when it does not. */
  reason?: string
}

/**
 * Check a token against the API of GitHub.
 *
 * The format of the token is not assumed: a classic token, a fine-grained
 * token, a token of an app and a token of an organization are all accepted.
 * The check reports the account or the organization that the token reaches,
 * and the permissions that GitHub names.
 */
export async function checkGithubToken(options: {
  token: string
  /** The organization the token should belong to. */
  organization?: string
  stateDir: string
  runner?: CommandRunner
}): Promise<GithubCheck> {
  const runner = options.runner ?? runShell
  const user = await githubApi({
    path: "/user",
    token: options.token,
    stateDir: options.stateDir,
    runner,
  })
  const scopes = parseScopes(user.headers["x-oauth-scopes"])

  if (user.status === 200) {
    const login = jsonString(user.body, "login")
    const check: GithubCheck = {
      ok: true,
      ...(login ? { login } : {}),
      ...(scopes ? { scopes } : {}),
    }
    if (!options.organization) return check
    const organization = await githubApi({
      path: `/orgs/${encodeURIComponent(options.organization)}`,
      token: options.token,
      stateDir: options.stateDir,
      runner,
    })
    if (organization.status !== 200) {
      return {
        ok: false,
        ...(login ? { login } : {}),
        reason: `The token does not reach the organization ${options.organization}.`,
      }
    }
    return { ...check, organizations: [options.organization] }
  }

  if (user.status === 0) {
    return {
      ok: false,
      reason: "The API of GitHub could not be reached. The machine keeps working without the token.",
    }
  }

  if (user.status === 401 || user.status === 403) {
    // A token of an organization or of an app cannot read the account of a
    // person. The organization is then the one that is checked.
    if (options.organization) {
      const organization = await githubApi({
        path: `/orgs/${encodeURIComponent(options.organization)}`,
        token: options.token,
        stateDir: options.stateDir,
        runner,
      })
      if (organization.status === 200) {
        return {
          ok: true,
          organizations: [options.organization],
          ...(scopes ? { scopes } : {}),
        }
      }
      return {
        ok: false,
        reason: `GitHub did not accept the token for the organization ${options.organization}.`,
      }
    }
    return {
      ok: false,
      reason:
        "GitHub did not accept the token. It may be expired, or it may belong to an organization or to an app.",
    }
  }

  return {
    ok: false,
    reason: `The API of GitHub answered with the status ${user.status}.`,
  }
}

// ------------------------------------------------------------------- the git

/** One commit of the history, in words for the human. */
export type GitCommit = {
  /** The short name of the commit. */
  sha: string
  /** The subject of the commit. */
  subject: string
}

/** A git command in a folder of the machine. */
async function gitRun(options: {
  dir: string
  args: string[]
  runner: CommandRunner
  env?: Record<string, string>
}): Promise<CommandResult> {
  const args = options.args.map((argument) => shellQuote(argument)).join(" ")
  return options.runner(`git -c safe.directory=* ${args}`, {
    cwd: options.dir,
    timeoutMs: 120_000,
    ...(options.env ? { env: options.env } : {}),
  })
}

/** The remote of the project, when it has one. */
export async function gitRemoteUrl(options: {
  dir: string
  runner?: CommandRunner
}): Promise<string | undefined> {
  const result = await gitRun({
    dir: options.dir,
    args: ["remote", "get-url", "origin"],
    runner: options.runner ?? runShell,
  })
  const url = result.output.trim()
  return result.ok && url.length > 0 ? url : undefined
}

/** The branch that is checked out, when there is one. */
export async function gitCurrentBranch(options: {
  dir: string
  runner?: CommandRunner
}): Promise<string | undefined> {
  const result = await gitRun({
    dir: options.dir,
    args: ["rev-parse", "--abbrev-ref", "HEAD"],
    runner: options.runner ?? runShell,
  })
  const branch = result.output.trim()
  if (!result.ok || !branch || branch === "HEAD") return undefined
  return branch
}

/**
 * Is the folder a worktree of git?
 *
 * A worktree has its own git directory and shares the rest with the
 * repository it belongs to. The sync never runs in one.
 */
export async function isLinkedWorktree(options: {
  dir: string
  runner?: CommandRunner
}): Promise<boolean> {
  const runner = options.runner ?? runShell
  const own = await gitRun({ dir: options.dir, args: ["rev-parse", "--git-dir"], runner })
  const common = await gitRun({ dir: options.dir, args: ["rev-parse", "--git-common-dir"], runner })
  if (!own.ok || !common.ok) return false
  const ownPath = own.output.trim()
  const commonPath = common.output.trim()
  if (!ownPath || !commonPath) return false
  return ownPath !== commonPath
}

/** The commits of the output of `git log --oneline`. */
function parseCommits(output: string): GitCommit[] {
  const commits: GitCommit[] = []
  for (const line of output.split("\n")) {
    const text = line.trim()
    if (!text) continue
    const at = text.indexOf(" ")
    if (at === -1) {
      commits.push({ sha: text, subject: "" })
      continue
    }
    commits.push({ sha: text.slice(0, at), subject: text.slice(at + 1).trim() })
  }
  return commits
}

/** The commits between two points of the history. */
export async function gitCommitsBetween(options: {
  dir: string
  from: string
  to: string
  runner?: CommandRunner
}): Promise<GitCommit[]> {
  const result = await gitRun({
    dir: options.dir,
    args: ["log", "--oneline", "--no-decorate", `${options.from}..${options.to}`],
    runner: options.runner ?? runShell,
  })
  if (!result.ok) return []
  return parseCommits(result.output)
}

/** The commits of a branch, the newest one first. */
export async function gitRecentCommits(options: {
  dir: string
  branch: string
  runner?: CommandRunner
}): Promise<GitCommit[]> {
  const result = await gitRun({
    dir: options.dir,
    args: ["log", "--oneline", "--no-decorate", options.branch],
    runner: options.runner ?? runShell,
  })
  if (!result.ok) return []
  return parseCommits(result.output)
}

/** The remote branch that the local branch follows, when there is one. */
async function gitUpstream(options: {
  dir: string
  branch: string
  runner: CommandRunner
}): Promise<string | undefined> {
  const tracked = await gitRun({
    dir: options.dir,
    args: ["rev-parse", "--abbrev-ref", "@{upstream}"],
    runner: options.runner,
  })
  const name = tracked.output.trim()
  if (tracked.ok && name.length > 0 && name !== "@{upstream}") return name
  const remote = await gitRun({
    dir: options.dir,
    args: ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${options.branch}`],
    runner: options.runner,
  })
  if (remote.ok && remote.output.trim().length > 0) return `origin/${options.branch}`
  return undefined
}

/** What the sync of a project did. */
export type SyncReport = {
  /** What happened. */
  action: "synced" | "up-to-date" | "skipped" | "failed"
  /** The commits that came in. */
  commits: GitCommit[]
  /** True when the human should know about it. */
  notice: boolean
  /** The report, in words for the human. */
  detail: string
}

/**
 * Bring the commits of the remote into the project.
 *
 * The update is a fast-forward and nothing else: no merge, no rebase, no
 * rewritten history. A working tree with changes is left alone, and the
 * reason is reported. The branch of a running task is never touched.
 */
export async function syncProject(options: {
  /** The checkout of the project. */
  dir: string
  /** The state directory of the machine. */
  stateDir?: string
  /** The token of the machine, when it has one. */
  token?: string
  runner?: CommandRunner
  /** The branches that a running task uses. They are never touched. */
  busyBranches?: string[]
}): Promise<SyncReport> {
  const runner = options.runner ?? runShell
  const remote = await gitRemoteUrl({ dir: options.dir, runner })
  if (!remote) {
    return {
      action: "skipped",
      commits: [],
      notice: false,
      detail: "The project has no remote, so there was nothing to bring in.",
    }
  }
  const branch = await gitCurrentBranch({ dir: options.dir, runner })
  if (!branch) {
    return {
      action: "skipped",
      commits: [],
      notice: false,
      detail: "The project has no branch that is checked out, so there was nothing to bring in.",
    }
  }
  if (options.busyBranches?.includes(branch)) {
    return {
      action: "skipped",
      commits: [],
      notice: false,
      detail: `The branch ${branch} belongs to a running task, so it was left alone.`,
    }
  }
  const status = await gitRun({ dir: options.dir, args: ["status", "--porcelain"], runner })
  if (status.output.trim().length > 0) {
    return {
      action: "skipped",
      commits: [],
      notice: true,
      detail: "The project has uncommitted changes, so the remote was left alone.",
    }
  }
  const env = gitAuthEnv(options.stateDir, options.token)
  const fetch = await gitRun({ dir: options.dir, args: ["fetch", "origin"], runner, env })
  if (!fetch.ok) {
    return {
      action: "failed",
      commits: [],
      notice: true,
      detail: `The remote ${remote} could not be reached: ${fetch.output.trim()}`,
    }
  }
  const upstream = await gitUpstream({ dir: options.dir, branch, runner })
  if (!upstream) {
    return {
      action: "up-to-date",
      commits: [],
      notice: false,
      detail: `The remote ${remote} has no branch ${branch} yet, so there was nothing to bring in.`,
    }
  }
  const commits = await gitCommitsBetween({ dir: options.dir, from: "HEAD", to: upstream, runner })
  if (commits.length === 0) {
    return {
      action: "up-to-date",
      commits: [],
      notice: false,
      detail: "The project is already up to date with the remote.",
    }
  }
  const ancestor = await gitRun({
    dir: options.dir,
    args: ["merge-base", "--is-ancestor", "HEAD", upstream],
    runner,
  })
  if (!ancestor.ok) {
    return {
      action: "skipped",
      commits,
      notice: true,
      detail: `The remote has ${commits.length} commits that are not a fast-forward. The history is never rewritten, so nothing was changed.`,
    }
  }
  const merge = await gitRun({ dir: options.dir, args: ["merge", "--ff-only", upstream], runner })
  if (!merge.ok) {
    return {
      action: "failed",
      commits,
      notice: true,
      detail: `The commits of the remote could not be brought in: ${merge.output.trim()}`,
    }
  }
  return {
    action: "synced",
    commits,
    notice: true,
    detail: `${commits.length} ${commits.length === 1 ? "commit" : "commits"} came in from the remote:\n${describeCommitList(commits)}`,
  }
}

/** The commits of a report, one per line. */
export function describeCommitList(commits: GitCommit[], limit = 10): string {
  if (commits.length === 0) return ""
  const lines = commits.slice(0, limit).map((commit) => `  ${commit.sha} ${commit.subject}`.trimEnd())
  const rest = commits.length - lines.length
  if (rest > 0) lines.push(`  and ${rest} more`)
  return lines.join("\n")
}

/** What the push of a branch did. */
export type PushReport = {
  /** True when the branch was pushed. */
  pushed: boolean
  /** The commits that were pushed. */
  commits: GitCommit[]
  /** The report, in words for the human. */
  detail: string
}

/** Is this the name of a branch of git? */
export function isBranchName(value: string): boolean {
  if (value.length === 0 || value.length > 255) return false
  // A branch never starts with a hyphen: git would read it as an option.
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) return false
  if (value.includes("..")) return false
  if (value.endsWith("/") || value.endsWith(".lock")) return false
  return true
}

/**
 * Push a branch to the remote of the project.
 *
 * The push never rewrites the history: no force, no tags, and only the
 * branch that is named. Without a token of the machine nothing is pushed.
 */
export async function pushBranch(options: {
  /** The checkout of the project. */
  dir: string
  /** The branch to push. The branch that is checked out by default. */
  branch?: string
  /** The state directory of the machine. */
  stateDir?: string
  /** The token of the machine. Without it nothing is pushed. */
  token?: string
  runner?: CommandRunner
}): Promise<PushReport> {
  const runner = options.runner ?? runShell
  if (!options.token) {
    return {
      pushed: false,
      commits: [],
      detail: "There is no GitHub token on the machine, so nothing was pushed.",
    }
  }
  const remote = await gitRemoteUrl({ dir: options.dir, runner })
  if (!remote) {
    return {
      pushed: false,
      commits: [],
      detail: "The project has no remote, so nothing was pushed.",
    }
  }
  const branch = options.branch ?? (await gitCurrentBranch({ dir: options.dir, runner }))
  if (!branch) {
    return {
      pushed: false,
      commits: [],
      detail: "The project has no branch that is checked out, so nothing was pushed.",
    }
  }
  // The name of the branch comes from the outside. It is checked before it
  // reaches git, so that it can never be read as an option.
  if (!isBranchName(branch)) {
    return {
      pushed: false,
      commits: [],
      detail: `"${branch}" is not the name of a branch, so nothing was pushed.`,
    }
  }
  const env = gitAuthEnv(options.stateDir, options.token)
  const upstream = await gitUpstream({ dir: options.dir, branch, runner })
  // The commits that the remote does not have yet. A branch without an
  // upstream has all of its commits.
  const commits = upstream
    ? await gitCommitsBetween({ dir: options.dir, from: upstream, to: branch, runner })
    : await gitRecentCommits({ dir: options.dir, branch, runner })
  const push = await gitRun({ dir: options.dir, args: ["push", "origin", branch], runner, env })
  if (!push.ok) {
    return {
      pushed: false,
      commits,
      detail: `The branch ${branch} could not be pushed to ${remote}: ${push.output.trim()}`,
    }
  }
  return {
    pushed: true,
    commits,
    detail:
      commits.length > 0
        ? `The branch ${branch} was pushed to ${remote} with ${commits.length} ${commits.length === 1 ? "commit" : "commits"}:\n${describeCommitList(commits)}`
        : `The branch ${branch} was pushed to ${remote}. It had nothing new.`,
  }
}

// ------------------------------------------------------------- the projects

/** Is this the name of a repository of GitHub? */
export function isRepositoryName(value: string): boolean {
  if (value.length === 0 || value.length > 100) return false
  if (!/^[A-Za-z0-9._-]+$/.test(value)) return false
  return !value.startsWith(".") && !value.endsWith(".")
}

/**
 * The owner and the name of a repository.
 *
 * The human writes `owner/name` or the URL of the repository.
 */
export function parseRepository(value: string): { owner: string; name: string } | undefined {
  const text = value.trim().replace(/\.git$/, "")
  // The URL of a repository of GitHub, in its two forms.
  const path = text.replace(/^(https?:\/\/|ssh:\/\/|git@)github\.com[:/]/, "")
  const parts = path.split("/").filter((part) => part.length > 0)
  if (parts.length !== 2) return undefined
  const [owner, name] = parts
  if (!owner || !name) return undefined
  if (!/^[A-Za-z0-9._-]+$/.test(owner)) return undefined
  if (!isRepositoryName(name)) return undefined
  return { owner, name }
}

/** The URL of a repository of GitHub. */
export function repositoryUrl(owner: string, name: string): string {
  return `https://${GITHUB_HOST}/${owner}/${name}.git`
}

/** The result of one action of the tool. */
export type GithubActionResult = {
  /** True when the action did what it was asked to do. */
  ok: boolean
  /** The report, one point per line. */
  lines: string[]
}

/**
 * Clone a repository of GitHub into the folder of the projects.
 *
 * The clone comes with its remote, and the folder is named after the
 * repository unless the human names another one.
 */
export async function cloneRepository(options: {
  /** The repository to clone, for example `owner/name`. */
  repository: string
  /** The folder of the clone. */
  target: string
  /** The state directory of the machine. */
  stateDir?: string
  /** The token of the machine. */
  token?: string
  runner?: CommandRunner
}): Promise<GithubActionResult> {
  const repository = parseRepository(options.repository)
  if (!repository) {
    return {
      ok: false,
      lines: [
        `The repository "${options.repository}" cannot be read. Write it like this: owner/name, for example flow/flow-workflow.`,
      ],
    }
  }
  if (existsSync(options.target)) {
    return {
      ok: false,
      lines: [`The folder ${options.target} is already there. The repository was not cloned.`],
    }
  }
  const runner = options.runner ?? runShell
  const url = repositoryUrl(repository.owner, repository.name)
  const env = gitAuthEnv(options.stateDir, options.token)
  mkdirSync(dirname(options.target), { recursive: true })
  const clone = await gitRun({
    dir: dirname(options.target),
    args: ["clone", url, options.target],
    runner,
    env,
  })
  if (!clone.ok) {
    return {
      ok: false,
      lines: [`The repository ${repository.owner}/${repository.name} could not be cloned: ${clone.output.trim()}`],
    }
  }
  return {
    ok: true,
    lines: [
      `The repository ${repository.owner}/${repository.name} was cloned into ${options.target}.`,
      `Its remote is ${url}.`,
    ],
  }
}

/** The answer of the API when a repository is created. */
export type CreatedRepository = {
  /** The name of the repository. */
  name: string
  /** The owner of the repository: a person or an organization. */
  owner: string
  /** The URL of the repository, for git. */
  url: string
  /** True when the repository is public. */
  isPublic: boolean
}

/**
 * Create a repository on GitHub.
 *
 * The repository is private, unless the human asks for a public one.
 */
export async function createRepository(options: {
  name: string
  description?: string
  /** The organization that owns the repository. */
  organization?: string
  /** True when the repository is public. It is private by default. */
  isPublic?: boolean
  token: string
  stateDir: string
  runner?: CommandRunner
}): Promise<{ ok: boolean; repository?: CreatedRepository; detail: string }> {
  const runner = options.runner ?? runShell
  const isPublic = options.isPublic === true
  const body = {
    name: options.name,
    private: !isPublic,
    ...(options.description ? { description: options.description } : {}),
  }
  const path = options.organization
    ? `/orgs/${encodeURIComponent(options.organization)}/repos`
    : "/user/repos"
  const answer = await githubApi({
    path,
    method: "POST",
    body,
    token: options.token,
    stateDir: options.stateDir,
    runner,
  })
  if (answer.status !== 201 && answer.status !== 200) {
    const message = jsonString(answer.body, "message") ?? `the status ${answer.status}`
    return {
      ok: false,
      detail: `The repository could not be created on GitHub: ${message}.`,
    }
  }
  const name = jsonString(answer.body, "name") ?? options.name
  const owner =
    jsonString(answer.body, "full_name")?.split("/")[0] ??
    options.organization ??
    jsonString(answer.body, "owner")
  const url = jsonString(answer.body, "clone_url") ?? repositoryUrl(owner ?? "", name)
  return {
    ok: true,
    repository: {
      name,
      owner: owner ?? "",
      url,
      isPublic,
    },
    detail: `The repository ${owner ? `${owner}/` : ""}${name} was created on GitHub. It is ${isPublic ? "public" : "private"}.`,
  }
}

/**
 * Create a project of the machine from a repository of GitHub.
 *
 * The folder of the project gets its own repository, its flow configuration,
 * its conventions and its instructions, and its first commit.
 */
export async function createProject(options: {
  /** The repository of GitHub. */
  repository: CreatedRepository
  /** The folder of the project. */
  target: string
  stateDir?: string
  token?: string
  runner?: CommandRunner
}): Promise<GithubActionResult> {
  const runner = options.runner ?? runShell
  if (existsSync(options.target)) {
    return {
      ok: false,
      lines: [`The folder ${options.target} is already there. The project was not created.`],
    }
  }
  const lines: string[] = []
  mkdirSync(options.target, { recursive: true })
  const init = await gitRun({ dir: options.target, args: ["init"], runner })
  if (!init.ok) {
    return {
      ok: false,
      lines: [`The folder ${options.target} could not become a git repository: ${init.output.trim()}`],
    }
  }
  const remote = await gitRun({
    dir: options.target,
    args: ["remote", "add", "origin", options.repository.url],
    runner,
  })
  if (!remote.ok) {
    return {
      ok: false,
      lines: [`The remote of the project could not be set: ${remote.output.trim()}`],
    }
  }
  const scaffold = scaffoldProject(options.target)
  lines.push(
    `The project ${options.target} is ready for the flow: ${scaffold.created.join(", ") || "nothing to write"}.`,
  )
  await gitRun({ dir: options.target, args: ["add", "-A"], runner })
  const commit = await gitRun({
    dir: options.target,
    args: ["commit", "-m", "chore: initial commit"],
    runner,
  })
  if (!commit.ok) {
    return {
      ok: false,
      lines: [...lines, `The first commit could not be made: ${commit.output.trim()}`],
    }
  }
  lines.push("The first commit is made.")
  const branch = await gitCurrentBranch({ dir: options.target, runner })
  if (branch && options.token && options.stateDir && isBranchName(branch)) {
    const env = prepareGithubAuth(options.stateDir, options.token)
    const push = await gitRun({
      dir: options.target,
      args: ["push", "--set-upstream", "origin", branch],
      runner,
      env,
    })
    if (push.ok) {
      lines.push(`The branch ${branch} was pushed to ${options.repository.url}.`)
    } else {
      lines.push(`The branch ${branch} could not be pushed: ${push.output.trim()}`)
    }
  }
  return { ok: true, lines }
}

/** The state of GitHub for a project, without the token. */
export type GithubStatus = {
  /** True when the machine has a token. */
  hasToken: boolean
  /** The account of the person, when the token belongs to one. */
  account?: string
  /** The organization, when the token belongs to one. */
  organization?: string
  /** The remote of the project. */
  remote?: string
  /** The branch that is checked out. */
  branch?: string
  /** The commits of the remote that the local branch does not have. */
  behind: number
  /** The report, one point per line. */
  lines: string[]
}

/**
 * The state of GitHub for a project.
 *
 * The report never holds the token: it says whether there is one, which
 * account or organization it belongs to, what the remote of the project is
 * and whether the local branch is behind the remote.
 */
export async function githubStatus(options: {
  /** The checkout of the project. */
  dir: string
  /** The state directory of the machine. */
  stateDir: string
  /** The file of the GitHub CLI. The tests give them one of their own. */
  hostsPath?: string
  /** The account of the plugin, when the machine knows it. */
  account?: string
  /** The organization of the plugin, when the machine knows it. */
  organization?: string
  runner?: CommandRunner
}): Promise<GithubStatus> {
  const runner = options.runner ?? runShell
  const token = readGithubToken({
    hostsPath: options.hostsPath ?? ghHostsPath(),
    stateDir: options.stateDir,
    ...(options.account ? { account: options.account } : {}),
    ...(options.organization ? { organization: options.organization } : {}),
  })
  const lines: string[] = []
  // The account of the person and the organization are two different things:
  // the report names the one that the token belongs to.
  const account = token?.section === "users" ? token.name : undefined
  const organization = token?.section === "organizations" ? token.name : options.organization
  if (token) {
    const owner = token.name || options.organization || options.account
    lines.push(
      owner
        ? `There is a GitHub token on the machine. It belongs to ${token.section === "organizations" ? "the organization" : "the account"} ${owner}.`
        : "There is a GitHub token on the machine.",
    )
  } else {
    lines.push("There is no GitHub token on the machine. The wizard asks for one.")
  }
  const remote = await gitRemoteUrl({ dir: options.dir, runner })
  lines.push(remote ? `The remote of the project is ${remote}.` : "The project has no remote.")
  const branch = await gitCurrentBranch({ dir: options.dir, runner })
  lines.push(branch ? `The branch that is checked out is ${branch}.` : "There is no branch that is checked out.")
  let behind = 0
  if (remote && branch) {
    const upstream = await gitUpstream({ dir: options.dir, branch, runner })
    if (upstream) {
      const commits = await gitCommitsBetween({ dir: options.dir, from: "HEAD", to: upstream, runner })
      behind = commits.length
    }
  }
  lines.push(
    behind > 0
      ? `The local branch is ${behind} ${behind === 1 ? "commit" : "commits"} behind the remote.`
      : "The local branch is not behind the remote.",
  )
  return {
    hasToken: Boolean(token),
    ...(account ? { account } : {}),
    ...(organization ? { organization } : {}),
    ...(remote ? { remote } : {}),
    ...(branch ? { branch } : {}),
    behind,
    lines,
  }
}
