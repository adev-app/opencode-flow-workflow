# The flow plugin

The mechanical part of the workflow: it runs the pipeline between the
orchestrator and the two worker roles. It decides nothing about the content of
the work, it only decides **when** something runs.

The package is self contained. It carries the global agents, the global skills
and the templates of the projects, so a new machine needs nothing but a copy of
this folder.

```bash
bash install.sh                     # into ~/.config/opencode
bash install.sh /path/to/config     # into another configuration directory
bash install.sh --force             # overwrite what is there
bash install.sh --with-shadcn       # also install the official shadcn skill
```

## The pipeline

```text
1  worktree        git worktree on the branch flow/<slug>
2  implementer     a fresh session in the worktree, fresh context
3  test            the test command of the project
4  fix loop        a failure goes back to the same implementer session
5  checks          the checks of .opencode/flow.json, blocking
6  reviewer        a fresh session, the spec, the report, the results
7  fix loop        a finding goes back to the same implementer session
8  merge           into the base branch, then the worktree is removed
```

Every round keeps the context of its session. A new task gets new sessions.

## The tools

| Tool | Who calls it | What it does |
| --- | --- | --- |
| `flow_init` | the orchestrator | Sets a project up: the configuration, the project conventions, the design gate, the project instructions |
| `flow_start` | the orchestrator | Starts a task: worktree, implementer, tests, checks, reviewer, merge |
| `flow_status` | the orchestrator | Shows the state of the flows, with the history |
| `flow_cancel` | the orchestrator | Stops a running flow, the worktree and the branch stay |

`flow_start` calls the scaffolding itself when the project has no
`.opencode/flow.json`, so a new project needs no manual work. The scaffolding
detects the package manager, the scripts and the stack of the project, and it
never overwrites a file that already exists.

## What the scaffolding writes

| File | Content |
| --- | --- |
| `.opencode/flow.json` | The test command and the checks, built from the scripts of the project |
| `.opencode/skills/project-conventions/SKILL.md` | What is specific to this project |
| `scripts/check-design.mjs` | The design gate: tokens, palette, radius, `data-slot`, missing components, duplicates |
| `AGENTS.md` | The instructions of the project, built from the stack and the commands. Only when the project has none |

## The markers

The pipeline counts a turn as finished only when the worker wrote its marker.
Without the marker the turn is repeated once, then the flow escalates.

| Worker | Marker |
| --- | --- |
| implementer | `<!--FLOW:IMPLEMENTATION_REPORT-->` |
| reviewer, approved | `<!--FLOW:VERDICT:APPROVED-->` |
| reviewer, changes | `<!--FLOW:VERDICT:CHANGES_REQUESTED-->` |

## The configuration

There are three levels, and they are merged field by field:

| Level | Where | What it is |
| --- | --- | --- |
| The defaults of the package | `plugins/flow/config.ts` | The built-in values, the code of the plugin |
| The defaults of the machine | `~/.config/opencode/flow.json` | The defaults of every project on this machine. It belongs to the machine, not to the repository, and the installer never overwrites it |
| The settings of the project | `<project>/.opencode/flow.json` | The settings of one project. It belongs in the repository of the project and is committed with it |

The project file wins over the machine file, and the machine file wins over
the defaults of the code.

```jsonc
{
  "test": { "command": "npm test", "timeoutMs": 600000, "env": {} },
  "checks": [
    { "name": "typecheck", "command": "npm run typecheck" },
    { "name": "lint", "command": "npm run lint -- --max-warnings=0" },
    { "name": "design", "command": "node scripts/check-design.mjs", "severity": "error" }
  ],
  "limits": { "maxFixRounds": 3, "maxReviewRounds": 2, "stepTimeoutMs": 1800000 },
  "worktree": { "branchPrefix": "flow/", "directory": null },
  "merge": { "enabled": true, "target": "current", "cleanupWorktree": true, "deleteBranch": true },
  "models": { "implementer": null, "reviewer": null },
  "sessions": { "archiveOnFinish": true },
  "progressUpdates": "milestones"
}
```

- `test.command` is optional. Without it the plugin detects the test command
  of the project (npm, pnpm, yarn, bun, pytest, go, cargo, composer, maven,
  gradle, rspec, mix, make). Without a command the flow escalates and the
  orchestrator asks the human.
- A check with `severity: "warn"` is reported but does not block.
- `models.implementer` and `models.reviewer` take a `provider/model#variant`.
  Without them the worker sessions inherit the model of the orchestrator
  session.
- `sessions.archiveOnFinish` archives the worker sessions when the flow ends.
  A worker that still runs is interrupted first. The content of an archived
  session stays readable; it only leaves the list of the sessions.
- The checks run with `FLOW_BASE_SHA` and `FLOW_WORKTREE` in the environment,
  so a check can look at the diff of the task.
- A check whose command does not exist in the project fails the flow with a
  clear message instead of a pointless fix round.

## The rules of the merge

- The base branch is the branch that was checked out when the task started.
- The merge is skipped when the checkout has uncommitted changes.
- A conflict aborts the merge, the branch keeps the work, and the flow
  reports it.
- The worktree is removed after a successful merge, the branch with it.

## Why there is no import of the plugin SDK

The published `@opencode-ai/plugin` package lags behind the runtime of the
binary, so the plugin uses no import at all and types the context
structurally. Only documented V2 APIs are used: `ctx.session`,
`ctx.worktree`, `ctx.tool`, `ctx.storage`, `ctx.permission` and `ctx.model`.
