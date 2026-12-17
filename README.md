# The flow workflow for OpenCode

A reusable multi agent workflow for OpenCode. The chat with the human is the
**orchestrator**: it sharpens the task with them, waits for the approval and
then starts a deterministic pipeline.

```text
User ──chat──► orchestrator ──flow_start──► plugin "flow"
                                              │
   worktree (flow/<slug>) ◄────────────────────┤
   implementer session   ◄────────────────────┤
   test command          ──fail──► the same implementer session
   project checks        ──fail──► the same implementer session
   reviewer session      ──changes──► the same implementer session
                        ──approved──► merge into the base branch
```

Everything that the pipeline needs lives in this repository. It does not
depend on any other project.

## Install

```bash
git clone <this repository> flow
bash flow/install.sh
```

The installer copies the agents, the skills and the global instructions into
the configuration of OpenCode, installs the plugin, merges the
`opencode.jsonc` without losing the keys that are already there, and installs
the official shadcn skill when it is missing.

| Option | What it does |
| --- | --- |
| `bash install.sh` | into `~/.config/opencode` |
| `bash install.sh /path/to/config` | into another configuration directory |
| `bash install.sh --force` | overwrite the files that are there |
| `bash install.sh --with-shadcn` | install the official shadcn skill again |
| `bash install.sh --without-shadcn` | skip the official shadcn skill |

The install is idempotent: a second run keeps every file that is already
there.

## Use

In a project:

```text
/task the login form does not show the error message
```

The orchestrator asks the questions that are still open, shows the task spec
and waits for the approval. Then the pipeline runs.

A new project needs no manual work: the first `flow_start` writes the flow
configuration, the project conventions, the design gate and the `AGENTS.md`
of the project from what the project already contains. The `flow_init` tool
does the same without starting a flow.

## What is in the package

```text
flow/
├── index.ts, flow.ts, config.ts, runner.ts, protocol.ts, scaffold.ts, types.ts
│   the plugin: the state machine of the pipeline
├── templates/project/      the files a new project gets
├── global/                 the agents, the skills, the instructions, the defaults
├── install.sh              the installer
└── docs/plugin.md          the reference of the plugin
```

## The roles

| Role | What it does |
| --- | --- |
| `orchestrator` | The chat with the human. It plans with them, starts the flow, relays the milestones and reports the result. It never writes code. |
| `implementer` | Plans and implements one task inside its worktree, loads the standards that apply, verifies the work and commits it. |
| `reviewer` | Reviews the change read-only against the task, the acceptance criteria and the standards. It can send the change back to the implementer. |

One session per role per task. The sessions keep their context over the rounds
of the task. A new task gets new sessions.

## The standards

The knowledge is in skills that are loaded on demand, so a task only pays for
what it touches.

| Skill | Load it when |
| --- | --- |
| `secure-coding` | server code, input, auth, dependencies, files, errors. OWASP Top 10:2025, ASVS 5.0 |
| `ux-heuristics` | anything a user sees, forms, messages, states. Nielsen's ten heuristics |
| `accessibility` | any interface, form, control, focus behaviour. WCAG 2.2 AA |
| `react-standards` | any TypeScript or React code |
| `shadcn-conventions` | any interface of a shadcn project |
| `code-review` | the reviewer, before it writes findings |
| `shadcn` | the official skill of shadcn/ui: the CLI, the registry, the project context |

The project adds `project-conventions` with what is specific to it.

## The gates

The checks of `.opencode/flow.json` are blocking. A failure goes back to the
implementer, exactly like a failing test, until the limit of the rounds is
reached. Then the flow escalates to the orchestrator and the human decides.

```jsonc
"checks": [
  { "name": "typecheck", "command": "npm run typecheck" },
  { "name": "lint", "command": "npm run lint -- --max-warnings=0" },
  { "name": "design", "command": "node scripts/check-design.mjs" },
  { "name": "deps", "command": "npm audit --audit-level=high" }
]
```

The design gate is the mechanical part of the design line: no palette
utility, no raw colour, no arbitrary radius, a `data-slot` on every part of a
component, no import of a component that does not exist, no component in two
places.

## The configuration

Three levels, merged field by field:

| Level | Where | Belongs to |
| --- | --- | --- |
| The defaults of the code | `plugins/flow/config.ts` | the package |
| The defaults of the machine | `~/.config/opencode/flow.json` | the machine, outside the repository, and the installer never overwrites it |
| The settings of the project | `<project>/.opencode/flow.json` | the project, committed with it |

See [docs/plugin.md](docs/plugin.md) for every key.

## Requirements

- OpenCode 2.5 or newer. The plugin uses the V2 plugin API.
- `git`. The worktree, the commits and the merge are git.
- Node.js, only for the installer and the design gate.
- No npm dependency of the plugin itself. The published `@opencode-ai/plugin`
  package lags behind the runtime of the binary, so the plugin imports
  nothing and types its context structurally.

## Publish

The package is a git repository, so it can go to GitHub as it is:

```bash
cd ~/.config/opencode/plugins/flow
git remote add origin git@github.com:<user>/flow-workflow.git
git push -u origin main
```

A clone of that repository installs the same way:

```bash
git clone git@github.com:<user>/flow-workflow.git
bash flow-workflow/install.sh
```

Two things to decide before the first push: a license, and whether the
`scaffold.ts` and the templates stay generic or get adapted to the projects of
the owner.
