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
| `bash install.sh --wizard` | also set the machine up, with questions |

The install is idempotent: a second run keeps every file that is already
there.

## The machine

A machine needs three settings before a flow can run: the local domain, the
IP of the local DNS server and the folder that holds the projects. The
wizard asks for them and for the optional ones:

```bash
bash install.sh --wizard
```

```text
The local domain of the machine (for example local.test): local.test
The IP of the local DNS server that resolves the domain (for example 127.0.0.1): 127.0.0.1
The folder that holds the projects of the machine (for example /home/you/projects): /home/you/projects
The port of the HTTPS proxy (for example 443) [443]:
The port of the HTTP proxy (for example 80) [80]:
The password of the proxy (an empty answer means no password):
```

Every answer is checked before it is used, and an answer that is not
accepted is asked again with the reason. The answers go into
`~/.config/opencode/flow.json` under `setup`, merged field by field: a key
that is already there is never overwritten, and a setup that runs a second
time with the same answers changes nothing.

The wizard also creates the certificate authority of the machine, puts its
certificate into the trust store of the machine (when the root user may do
it), and makes sure that Docker is installed and running.

## The previews

The plugin runs a reverse proxy inside the server of OpenCode. Every project
of the machine gets its own hostname:

| Host | What it serves |
| --- | --- |
| `https://my-app.local.test` | the production preview of `my-app` |
| `https://my-app.dev.local.test` | the development preview of `my-app` |
| `https://ca.local.test` | the certificate of the machine, for the download |

The TLS comes from the certificate authority of the machine, so a browser of
the machine trusts the previews without a warning. The routes live in the
state directory of the machine, outside of every repository.

The tool `flow_preview` registers the preview server of a project:

```text
flow_preview: action "register", project "my-app", kind "development", port 3001
```

See [docs/plugin.md](docs/plugin.md) for every key, for the rules of the
trust store and for the details of the proxy.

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
├── setup.ts, ca.ts, wizard.ts, wizard-cli.ts
│   the setup of the machine: the wizard, the certificate authority, Docker
├── proxy.ts, routes.ts
│   the reverse proxy of the previews and the registry of the routes
├── templates/project/      the files a new project gets
├── global/                 the agents, the skills, the instructions, the defaults
├── install.sh              the installer
├── tests/                  the tests of the plugin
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

The `setup` section of the machine file holds the settings of the machine:
the domain, the DNS server, the folder of the projects, the ports of the
proxy and the password of the proxy. The wizard writes them, and it never
overwrites a key that is already there.

See [docs/plugin.md](docs/plugin.md) for every key.

## Requirements

- OpenCode 2.5 or newer. The plugin uses the V2 plugin API.
- `git`. The worktree, the commits and the merge are git.
- `openssl`. The certificate authority of the machine is made with it.
- Docker. The previews run in containers.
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
