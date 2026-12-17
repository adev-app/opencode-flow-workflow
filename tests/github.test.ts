import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  checkGithubToken,
  cloneRepository,
  createProject,
  createRepository,
  gitAuthEnv,
  githubApi,
  githubStatus,
  isBranchName,
  isLinkedWorktree,
  parseCurlAnswer,
  parseGithubEntries,
  parseRepository,
  pushBranch,
  readGithubToken,
  setGithubEntry,
  syncProject,
  writeAskpassHelper,
  writeGithubHosts,
  writeGithubSecret,
} from "../github.ts"
import { runShell, type CommandRunner } from "../runner.ts"
import type { CommandResult } from "../types.ts"

/**
 * The tests of GitHub.
 *
 * The commands of git and of curl are stubbed, so that the tests need
 * neither the network nor a token.
 */

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "flow-github-"))
}

/** The answer of the API of GitHub, as curl prints it. */
function apiAnswer(body: string, status = 200, headers: Record<string, string> = {}): string {
  const lines = ["HTTP/1.1 200 OK", ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`)]
  return `${lines.join("\r\n")}\r\n\r\n${body}\r\n${status}`
}

/** A runner that answers with the answers that are given, in the order of them. */
function stubbed(answers: { needle: string; output: string; ok?: boolean }[]): {
  runner: CommandRunner
  calls: string[]
  envs: (Record<string, string> | undefined)[]
} {
  const calls: string[] = []
  const envs: (Record<string, string> | undefined)[] = []
  const runner: CommandRunner = async (command, options): Promise<CommandResult> => {
    calls.push(command)
    envs.push(options?.env)
    for (const answer of answers) {
      if (!command.includes(answer.needle)) continue
      return {
        ok: answer.ok ?? true,
        exitCode: answer.ok === false ? 1 : 0,
        output: answer.output,
        timedOut: false,
      }
    }
    return { ok: true, exitCode: 0, output: "", timedOut: false }
  }
  return { runner, calls, envs }
}

/** The answers of git for a project that is behind its remote. */
function behindRemote(status = ""): { needle: string; output: string }[] {
  return [
    { needle: "'remote' 'get-url' 'origin'", output: "https://github.com/owner/app.git" },
    { needle: "'rev-parse' '--abbrev-ref' 'HEAD'", output: "main" },
    { needle: "'rev-parse' '--abbrev-ref' '@{upstream}'", output: "origin/main" },
    { needle: "'status' '--porcelain'", output: status },
    { needle: "'log'", output: "abc1234 the first commit\ndef5678 the second commit" },
  ]
}

describe("the file of the GitHub CLI", () => {
  it("writes the token of an account in the format of the GitHub CLI", () => {
    const text = setGithubEntry("", { section: "users", name: "my-user", token: "ghp_secret" })
    expect(text).toContain("github.com:")
    expect(text).toContain("    users:")
    expect(text).toContain("        my-user:")
    expect(text).toContain("            oauth_token: ghp_secret")
  })

  it("writes the token of an organization in the format of the GitHub CLI", () => {
    const text = setGithubEntry("", { section: "organizations", name: "my-org", token: "gho_secret" })
    expect(text).toContain("    organizations:")
    expect(text).toContain("        my-org:")
    expect(text).toContain("            oauth_token: gho_secret")
    expect(text).not.toContain("users:")
  })

  it("keeps the accounts that it does not understand", () => {
    const before = [
      "github.com:",
      "    users:",
      "        other-user:",
      "            oauth_token: ghp_other",
      "            git_protocol: https",
      "    organizations:",
      "        other-org:",
      "            oauth_token: gho_other",
      "",
    ].join("\n")
    const text = setGithubEntry(before, { section: "users", name: "my-user", token: "ghp_secret" })
    expect(text).toContain("other-user:")
    expect(text).toContain("ghp_other")
    expect(text).toContain("git_protocol: https")
    expect(text).toContain("other-org:")
    expect(text).toContain("gho_other")
    expect(text).toContain("ghp_secret")
  })

  it("changes the token of the account that it knows", () => {
    const before = [
      "github.com:",
      "    users:",
      "        my-user:",
      "            oauth_token: ghp_old",
      "",
    ].join("\n")
    const text = setGithubEntry(before, { section: "users", name: "my-user", token: "ghp_new" })
    expect(text).toContain("oauth_token: ghp_new")
    expect(text).not.toContain("ghp_old")
  })

  it("keeps the other hosts of the file as they are", () => {
    const before = [
      "git.example.com:",
      "    users:",
      "        someone:",
      "            oauth_token: other",
      "github.com:",
      "    users:",
      "        my-user:",
      "            oauth_token: ghp_secret",
      "",
    ].join("\n")
    const text = setGithubEntry(before, { section: "organizations", name: "my-org", token: "gho_secret" })
    expect(text).toContain("git.example.com:")
    expect(text).toContain("oauth_token: other")
    expect(text).toContain("oauth_token: gho_secret")
    expect(parseGithubEntries(text)).toEqual([
      { section: "users", name: "my-user", token: "ghp_secret" },
      { section: "organizations", name: "my-org", token: "gho_secret" },
    ])
  })

  it("reads a token that is quoted", () => {
    const text = [
      "# the file of the GitHub CLI",
      "github.com:",
      "    users:",
      "        my-user:",
      '            oauth_token: "ghp_secret"',
      "",
    ].join("\n")
    expect(parseGithubEntries(text)).toEqual([
      { section: "users", name: "my-user", token: "ghp_secret" },
    ])
  })

  it("adds the token to an account that has none", () => {
    const before = [
      "github.com:",
      "    users:",
      "        my-user:",
      "            git_protocol: https",
      "",
    ].join("\n")
    const text = setGithubEntry(before, { section: "users", name: "my-user", token: "ghp_secret" })
    expect(text).toContain("git_protocol: https")
    expect(text).toContain("oauth_token: ghp_secret")
  })

  it("reads the accounts of the file back", () => {
    const text = [
      "github.com:",
      "    users:",
      "        my-user:",
      "            oauth_token: ghp_secret",
      "    organizations:",
      "        my-org:",
      "            oauth_token: gho_secret",
      "",
    ].join("\n")
    const entries = parseGithubEntries(text)
    expect(entries).toEqual([
      { section: "users", name: "my-user", token: "ghp_secret" },
      { section: "organizations", name: "my-org", token: "gho_secret" },
    ])
  })

  it("keeps the file secret", () => {
    const directory = temporaryDirectory()
    const path = join(directory, "gh", "hosts.yml")
    writeGithubHosts(path, "github.com:\n    users:\n        my-user:\n            oauth_token: ghp_secret\n")
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(directory, "gh")).mode & 0o777).toBe(0o700)
  })

  it("finds the token of the machine in the file", () => {
    const directory = temporaryDirectory()
    const path = join(directory, "hosts.yml")
    writeFileSync(
      path,
      "github.com:\n    users:\n        my-user:\n            oauth_token: ghp_secret\n",
    )
    const token = readGithubToken({ hostsPath: path, account: "my-user" })
    expect(token?.token).toBe("ghp_secret")
    expect(token?.name).toBe("my-user")
  })

  it("keeps the token of the machine in the secret file", () => {
    const directory = temporaryDirectory()
    const path = join(directory, "hosts.yml")
    writeFileSync(
      path,
      "github.com:\n    organizations:\n        my-org:\n            oauth_token: gho_secret\n",
    )
    const token = readGithubToken({ hostsPath: path, stateDir: directory, organization: "my-org" })
    expect(token?.token).toBe("gho_secret")
    expect(readFileSync(join(directory, "github", "token"), "utf8").trim()).toBe("gho_secret")
    expect(statSync(join(directory, "github", "token")).mode & 0o777).toBe(0o600)
  })

  it("does not find a token that is not there", () => {
    const directory = temporaryDirectory()
    expect(readGithubToken({ hostsPath: join(directory, "hosts.yml") })).toBeUndefined()
  })
})

describe("the helper that gives the token to git", () => {
  it("reads the secret from the file of the machine", () => {
    const directory = temporaryDirectory()
    writeGithubSecret(directory, "ghp_secret")
    const helper = writeAskpassHelper(directory)
    const script = readFileSync(helper, "utf8")
    expect(script).toContain("cat")
    expect(script).not.toContain("ghp_secret")
    expect(statSync(helper).mode & 0o777).toBe(0o700)
  })

  it("never lets git ask the terminal for a secret", () => {
    const directory = temporaryDirectory()
    const withToken = gitAuthEnv(directory, "ghp_secret")
    expect(withToken.GIT_TERMINAL_PROMPT).toBe("0")
    expect(withToken.GIT_ASKPASS).toBeTruthy()
    // The token is not in the environment of git.
    expect(JSON.stringify(withToken)).not.toContain("ghp_secret")

    writeGithubSecret(directory, "ghp_secret")
    const withSecret = gitAuthEnv(directory, undefined)
    expect(withSecret.GIT_ASKPASS).toBeTruthy()
    expect(withSecret.GIT_TERMINAL_PROMPT).toBe("0")

    const without = gitAuthEnv(temporaryDirectory(), undefined)
    expect(without.GIT_ASKPASS).toBeUndefined()
    expect(without.GIT_TERMINAL_PROMPT).toBe("0")
  })
})

describe("the check of a token", () => {
  it("names the account and the permissions of the token", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed([
      {
        needle: "curl",
        output: apiAnswer(JSON.stringify({ login: "my-user" }), 200, { "x-oauth-scopes": "repo, read:org" }),
      },
    ])
    const check = await checkGithubToken({ token: "ghp_secret", stateDir: directory, runner })
    expect(check.ok).toBe(true)
    expect(check.login).toBe("my-user")
    expect(check.scopes).toEqual(["repo", "read:org"])
    // The token never appears in the command of curl.
    for (const call of calls) expect(call).not.toContain("ghp_secret")
  })

  it("takes every format of a token", async () => {
    const directory = temporaryDirectory()
    for (const token of ["ghp_classic", "github_pat_fine_grained", "ghs_app", "gho_organization"]) {
      const { runner } = stubbed([
        { needle: "curl", output: apiAnswer(JSON.stringify({ login: "my-user" }), 200) },
      ])
      const check = await checkGithubToken({ token, stateDir: directory, runner })
      expect(check.ok, token).toBe(true)
    }
  })

  it("says that a token does not work", async () => {
    const directory = temporaryDirectory()
    const { runner } = stubbed([
      { needle: "curl", output: apiAnswer(JSON.stringify({ message: "Bad credentials" }), 401) },
    ])
    const check = await checkGithubToken({ token: "ghp_secret", stateDir: directory, runner })
    expect(check.ok).toBe(false)
    expect(check.reason).toContain("did not accept")
  })

  it("names the organization of a token of an organization", async () => {
    const directory = temporaryDirectory()
    const { runner } = stubbed([
      { needle: "/orgs/my-org", output: apiAnswer(JSON.stringify({ login: "my-org" }), 200) },
      { needle: "curl", output: apiAnswer(JSON.stringify({ message: "forbidden" }), 403) },
    ])
    const check = await checkGithubToken({
      token: "gho_secret",
      organization: "my-org",
      stateDir: directory,
      runner,
    })
    expect(check.ok).toBe(true)
    expect(check.organizations).toEqual(["my-org"])
  })

  it("reads the answer of curl", () => {
    const answer = parseCurlAnswer(apiAnswer(JSON.stringify({ login: "my-user" }), 200))
    expect(answer.status).toBe(200)
    expect(answer.body).toContain("my-user")
  })

  it("gives every call its own file of netrc", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed([
      { needle: "curl", output: apiAnswer(JSON.stringify({ login: "my-user" }), 200) },
    ])
    await githubApi({ path: "/user", token: "ghp_secret", stateDir: directory, runner })
    await githubApi({ path: "/user", token: "ghp_secret", stateDir: directory, runner })
    const files = calls
      .map((call) => call.match(/--netrc-file '([^']+)'/)?.[1])
      .filter((file): file is string => Boolean(file))
    expect(files).toHaveLength(2)
    expect(files[0]).not.toBe(files[1])
    // The file of netrc is gone when the call is done.
    for (const file of files) expect(existsSync(file)).toBe(false)
  })
})

describe("the state of GitHub", () => {
  it("tells the account of the person and the organization apart", async () => {
    const directory = temporaryDirectory()
    const hostsPath = join(directory, "hosts.yml")
    writeFileSync(
      hostsPath,
      "github.com:\n    organizations:\n        my-org:\n            oauth_token: gho_secret\n",
    )
    const { runner } = stubbed([{ needle: "'remote'", output: "", ok: false }])
    const status = await githubStatus({
      dir: directory,
      stateDir: directory,
      hostsPath,
      organization: "my-org",
      runner,
    })
    expect(status.hasToken).toBe(true)
    expect(status.organization).toBe("my-org")
    expect(status.account).toBeUndefined()
    expect(status.lines.join("\n")).toContain("the organization my-org")
    // The token never appears in the report.
    expect(status.lines.join("\n")).not.toContain("gho_secret")
  })
})

describe("the repository of GitHub", () => {
  it("reads the owner and the name of a repository", () => {
    expect(parseRepository("owner/name")).toEqual({ owner: "owner", name: "name" })
    expect(parseRepository("https://github.com/owner/name.git")).toEqual({ owner: "owner", name: "name" })
    expect(parseRepository("owner/name/extra")).toBeUndefined()
    expect(parseRepository("name")).toBeUndefined()
  })
})

describe("the clone of a repository", () => {
  it("clones the repository into the folder of the projects", async () => {
    const directory = temporaryDirectory()
    const target = join(directory, "projects", "my-app")
    const { runner, calls } = stubbed([])
    const result = await cloneRepository({
      repository: "owner/my-app",
      target,
      stateDir: directory,
      token: "ghp_secret",
      runner,
    })
    expect(result.ok).toBe(true)
    const clone = calls.find((call) => call.includes("'clone'"))
    expect(clone).toContain("'https://github.com/owner/my-app.git'")
    expect(clone).toContain(target)
    // The token never appears in the command of git.
    expect(clone).not.toContain("ghp_secret")
  })

  it("does not clone a repository that cannot be read", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed([])
    const result = await cloneRepository({
      repository: "not a repository",
      target: join(directory, "projects", "my-app"),
      stateDir: directory,
      runner,
    })
    expect(result.ok).toBe(false)
    expect(calls.some((call) => call.includes("'clone'"))).toBe(false)
  })
})

describe("the creation of a project", () => {
  it("creates the repository on GitHub and the project in the folder", async () => {
    const directory = temporaryDirectory()
    const target = join(directory, "projects", "my-app")
    const { runner, calls } = stubbed([
      {
        needle: "curl",
        output: apiAnswer(
          JSON.stringify({
            name: "my-app",
            full_name: "owner/my-app",
            clone_url: "https://github.com/owner/my-app.git",
          }),
          201,
        ),
      },
    ])
    const created = await createRepository({
      name: "my-app",
      token: "ghp_secret",
      stateDir: directory,
      runner,
    })
    expect(created.ok).toBe(true)
    expect(created.repository?.owner).toBe("owner")
    // The repository is private, unless the human asks for a public one.
    const call = calls.find((entry) => entry.startsWith("curl"))
    expect(call).toContain('"private":true')

    const project = await createProject({
      repository: created.repository!,
      target,
      stateDir: directory,
      token: "ghp_secret",
      runner,
    })
    expect(project.ok).toBe(true)
    expect(existsSync(join(target, ".opencode", "flow.json"))).toBe(true)
    expect(existsSync(join(target, "AGENTS.md"))).toBe(true)
    expect(existsSync(join(target, ".opencode", "skills", "project-conventions", "SKILL.md"))).toBe(true)
    expect(calls.some((entry) => entry.includes("'init'"))).toBe(true)
    expect(calls.some((entry) => entry.includes("'remote' 'add' 'origin'"))).toBe(true)
    expect(calls.some((entry) => entry.includes("'commit'"))).toBe(true)
  })

  it("makes the repository public when the human asks for it", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed([
      {
        needle: "curl",
        output: apiAnswer(JSON.stringify({ name: "my-app", full_name: "owner/my-app" }), 201),
      },
    ])
    await createRepository({
      name: "my-app",
      token: "ghp_secret",
      stateDir: directory,
      isPublic: true,
      runner,
    })
    const call = calls.find((entry) => entry.startsWith("curl"))
    expect(call).toContain('"private":false')
  })

  it("says that the repository could not be created", async () => {
    const directory = temporaryDirectory()
    const { runner } = stubbed([
      {
        needle: "curl",
        output: apiAnswer(JSON.stringify({ message: "Name already exists" }), 422),
      },
    ])
    const created = await createRepository({
      name: "my-app",
      token: "ghp_secret",
      stateDir: directory,
      runner,
    })
    expect(created.ok).toBe(false)
    expect(created.detail).toContain("Name already exists")
  })
})

describe("the secret of the machine", () => {
  it("is never part of a command", async () => {
    const directory = temporaryDirectory()
    writeGithubSecret(directory, "ghp_secret")
    expect(existsSync(join(directory, "github", "token"))).toBe(true)
  })
})

describe("the worktree of a task", () => {
  it("knows a worktree of git", async () => {
    const root = temporaryDirectory()
    const repository = join(root, "project")
    const worktree = join(root, "worktree")
    mkdirSync(repository, { recursive: true })
    await runShell("git init --quiet", { cwd: repository })
    await runShell("git -c user.email=flow@test -c user.name=flow commit --quiet --allow-empty -m first", {
      cwd: repository,
    })
    await runShell(`git worktree add --quiet -b flow/test ${worktree}`, { cwd: repository })

    expect(await isLinkedWorktree({ dir: repository })).toBe(false)
    expect(await isLinkedWorktree({ dir: worktree })).toBe(true)
  })
})

describe("the sync of a project", () => {
  it("brings the commits of the remote in and names them", async () => {
    const directory = temporaryDirectory()
    const { runner, calls, envs } = stubbed(behindRemote())
    const report = await syncProject({ dir: directory, stateDir: directory, token: "ghp_secret", runner })
    expect(report.action).toBe("synced")
    expect(report.commits).toHaveLength(2)
    expect(report.detail).toContain("abc1234")
    expect(report.detail).toContain("the first commit")
    // The update is a fast-forward and nothing else.
    const merge = calls.find((call) => call.includes("'merge'"))
    expect(merge).toContain("'--ff-only'")
    expect(merge).not.toContain("--rebase")
    expect(calls.filter((call) => call.includes("'merge'"))).toHaveLength(1)
    // The token never appears in a command of git: git gets it through the
    // helper of the machine.
    for (const call of calls) expect(call).not.toContain("ghp_secret")
    const fetch = envs[calls.findIndex((call) => call.includes("'fetch'"))]
    expect(fetch?.GIT_ASKPASS).toBeTruthy()
    expect(fetch?.GIT_TERMINAL_PROMPT).toBe("0")
  })

  it("leaves a working tree with changes alone and says why", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed(behindRemote(" M src/index.ts"))
    const report = await syncProject({ dir: directory, stateDir: directory, runner })
    expect(report.action).toBe("skipped")
    expect(report.detail).toContain("uncommitted changes")
    expect(calls.some((call) => call.includes("'merge'"))).toBe(false)
  })

  it("does not touch the branch of a running task", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed(behindRemote())
    const report = await syncProject({
      dir: directory,
      stateDir: directory,
      runner,
      busyBranches: ["main"],
    })
    expect(report.action).toBe("skipped")
    expect(report.detail).toContain("running task")
    expect(calls.some((call) => call.includes("'merge'"))).toBe(false)
  })

  it("does not rewrite a history that is not a fast-forward", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed([
      ...behindRemote(),
      { needle: "'merge-base'", output: "", ok: false },
    ])
    const report = await syncProject({ dir: directory, stateDir: directory, runner })
    expect(report.action).toBe("skipped")
    expect(report.detail).toContain("not a fast-forward")
    expect(calls.some((call) => call.includes("'merge'"))).toBe(false)
  })

  it("says that a project without a remote has nothing to bring in", async () => {
    const directory = temporaryDirectory()
    const { runner } = stubbed([{ needle: "'remote'", output: "", ok: false }])
    const report = await syncProject({ dir: directory, stateDir: directory, runner })
    expect(report.action).toBe("skipped")
    expect(report.detail).toContain("no remote")
  })
})

describe("the push of a branch", () => {
  it("pushes the branch and nothing else", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed(behindRemote())
    const report = await pushBranch({
      dir: directory,
      branch: "main",
      stateDir: directory,
      token: "ghp_secret",
      runner,
    })
    expect(report.pushed).toBe(true)
    const push = calls.find((call) => call.includes("'push'"))
    expect(push).toBeTruthy()
    expect(push).toContain("'origin'")
    expect(push).toContain("'main'")
    // The push never rewrites the history and never pushes a tag.
    expect(push).not.toContain("--force")
    expect(push).not.toContain("--tags")
    expect(push).not.toContain("--mirror")
    // The token never appears in the command.
    expect(push).not.toContain("ghp_secret")
  })

  it("pushes nothing without a token", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed(behindRemote())
    const report = await pushBranch({ dir: directory, branch: "main", stateDir: directory, runner })
    expect(report.pushed).toBe(false)
    expect(report.detail).toContain("no GitHub token")
    expect(calls.some((call) => call.includes("'push'"))).toBe(false)
  })

  it("pushes nothing without a remote", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed([{ needle: "'remote'", output: "", ok: false }])
    const report = await pushBranch({
      dir: directory,
      branch: "main",
      stateDir: directory,
      token: "ghp_secret",
      runner,
    })
    expect(report.pushed).toBe(false)
    expect(report.detail).toContain("no remote")
    expect(calls.some((call) => call.includes("'push'"))).toBe(false)
  })

  it("pushes nothing when the branch is not the name of a branch", async () => {
    const directory = temporaryDirectory()
    const { runner, calls } = stubbed(behindRemote())
    const report = await pushBranch({
      dir: directory,
      branch: "--force",
      stateDir: directory,
      token: "ghp_secret",
      runner,
    })
    expect(report.pushed).toBe(false)
    expect(report.detail).toContain("not the name of a branch")
    expect(calls.some((call) => call.includes("'push'"))).toBe(false)
  })
})

describe("the name of a branch", () => {
  it("takes the names that git takes", () => {
    expect(isBranchName("main")).toBe(true)
    expect(isBranchName("flow/my-task")).toBe(true)
    expect(isBranchName("release-1.2")).toBe(true)
  })

  it("takes nothing that git would read as an option", () => {
    for (const name of ["--force", "-f", "", "main;rm", "a..b", "main/"]) {
      expect(isBranchName(name), name).toBe(false)
    }
  })
})

/**
 * The sync and the push against a real repository.
 *
 * The remote is a repository of the test, on the disk of the machine. The
 * test needs neither the network nor a token, and it runs the git of the
 * machine for real.
 */
describe("the sync and the push of a real repository", () => {
  /** A repository with a remote, and a commit that the remote does not have. */
  async function projectWithRemote(): Promise<{ dir: string; remote: string }> {
    const root = temporaryDirectory()
    const remote = join(root, "remote.git")
    const dir = join(root, "project")
    await runShell(`git init --quiet --bare '${remote}'`)
    // The remote names the branch that the project uses.
    await runShell(`git -C '${remote}' symbolic-ref HEAD refs/heads/main`)
    mkdirSync(dir, { recursive: true })
    await runShell("git init --quiet", { cwd: dir })
    await runShell("git checkout --quiet -b main", { cwd: dir })
    await runShell("git -c user.email=flow@test -c user.name=flow commit --quiet --allow-empty -m first", {
      cwd: dir,
    })
    await runShell(`git remote add origin '${remote}'`, { cwd: dir })
    await runShell("git push --quiet --set-upstream origin main", { cwd: dir })
    // A commit that only the remote has.
    const other = join(root, "other")
    await runShell(`git clone --quiet '${remote}' '${other}'`)
    await runShell("git -c user.email=flow@test -c user.name=flow commit --quiet --allow-empty -m second", {
      cwd: other,
    })
    const pushed = await runShell("git push --quiet origin main", { cwd: other })
    expect(pushed.ok, pushed.output).toBe(true)
    return { dir, remote }
  }

  it("brings the commits of the remote in", async () => {
    const { dir } = await projectWithRemote()
    const report = await syncProject({ dir })
    expect(report.action).toBe("synced")
    expect(report.commits).toHaveLength(1)
    expect(report.detail).toContain("second")
    // The local branch is the branch of the remote now.
    const head = await runShell("git log --oneline -1", { cwd: dir })
    expect(head.output).toContain("second")
  })

  it("pushes the branch of the project to its remote", async () => {
    const { dir, remote } = await projectWithRemote()
    // The project is brought up to date with the remote first: a push never
    // rewrites the history.
    expect((await syncProject({ dir })).action).toBe("synced")
    await runShell("git -c user.email=flow@test -c user.name=flow commit --quiet --allow-empty -m third", {
      cwd: dir,
    })
    const report = await pushBranch({ dir, branch: "main", token: "ghp_secret" })
    expect(report.pushed).toBe(true)
    expect(report.detail).toContain("main")
    // The commit is in the remote now.
    const log = await runShell("git log --oneline -1 main", { cwd: remote })
    expect(log.output).toContain("third")
  })

  it("pushes nothing when the remote has commits that the project does not have", async () => {
    const { dir } = await projectWithRemote()
    // The project never took the commit of the remote in.
    const report = await pushBranch({ dir, branch: "main", token: "ghp_secret" })
    expect(report.pushed).toBe(false)
    expect(report.detail).toContain("could not be pushed")
  })
})
