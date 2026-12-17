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
bash install.sh --wizard            # also set the machine up, with questions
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
| `flow_setup` | the orchestrator | Sets the machine up: the domain, the DNS server, the folder of the projects, the certificate authority, the trust store, Docker |
| `flow_preview` | the orchestrator | Shows the routes of the previews, registers a preview server, removes a route |

`flow_start` calls the scaffolding itself when the project has no
`.opencode/flow.json`, so a new project needs no manual work. The scaffolding
detects the package manager, the scripts and the stack of the project, and it
never overwrites a file that already exists.

`flow_start` takes the limits of the task:

```jsonc
{ "limits": { "maxFixRounds": 2, "maxReviewRounds": 1, "stepTimeoutMs": 900000 } }
```

They win over the limits of the configuration and they apply to this task
only. A small task does not have to wait for the rounds of a big one.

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
  "progressUpdates": "milestones",
  "setup": {
    "domain": "local.test",
    "devDomain": "dev.local.test",
    "dnsIp": "127.0.0.1",
    "projectsRoot": "/home/you/projects",
    "httpsPort": 443,
    "httpPort": 80,
    "fallbackHttpsPort": 8443,
    "fallbackHttpPort": 8080,
    "proxyPassword": null,
    "dockerNetwork": "flow-preview"
  }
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
- `setup` holds the settings of the machine. They belong to the machine file,
  never to the file of a project. The keys are described below.

## The setup of the machine

The machine needs three settings before a flow can run: the local domain,
the IP of the local DNS server and the folder that holds the projects.
`flow_init` and `flow_start` stop with a message that names the missing
settings and the command that fills them in:

```bash
bash ~/.config/opencode/plugins/flow/install.sh --wizard
```

The wizard asks exactly for the domain, the DNS server and the folder of the
projects, and optionally for the HTTPS and HTTP ports and for the password of
the proxy. Every answer is checked before it is used: the domain has at
least two parts of letters, digits and hyphens, the DNS server is an IPv4 or
an IPv6 address, and the folder is an absolute path that can be written to.
An answer that is not accepted is asked again with the reason.

The wizard never changes a setting of the machine without a confirmation, and
it writes a backup of the file it changes (`flow.json.backup`).

### The keys of the machine

| Key | What it is | Default |
| --- | --- | --- |
| `domain` | The local domain of the machine, for example `local.test` | none, it is asked |
| `devDomain` | The domain of the development previews | `dev.<domain>` |
| `dnsIp` | The IP of the local DNS server that resolves the domain | none, it is asked |
| `projectsRoot` | The folder that holds the projects of the machine | none, it is asked |
| `httpsPort` | The port of the HTTPS proxy | 443 |
| `httpPort` | The port of the HTTP proxy | 80 |
| `fallbackHttpsPort` | The port the proxy takes when the HTTPS port cannot be bound | 8443 |
| `fallbackHttpPort` | The port the proxy takes when the HTTP port cannot be bound | 8080 |
| `proxyPassword` | The password of the proxy. Without it the proxy is open | none |
| `dockerNetwork` | The Docker network of the previews | `flow-preview` |

### The rules of the merge

- The answers are merged into `~/.config/opencode/flow.json` under `setup`,
  field by field.
- A key that the human has already set is never overwritten. The wizard says
  that it kept it.
- A key that the plugin does not know stays untouched, and the file stays
  valid JSON.
- A setup that runs a second time with the same answers rewrites nothing:
  no second certificate authority, no new keys, no duplicated keys. It
  reports the configuration that is already there.
- The file of the machine belongs to the human. The installer never
  overwrites it, not even with `--force`.

### The certificate authority

The plugin signs the certificates of the machine itself, so that a browser
trusts `https://<project>.<domain>` without a certificate of the internet.

Everything lives in the state directory of the machine, outside of every
repository:

```text
~/.local/state/opencode/flow/
├── ca/
│   ├── ca.key      the private key of the root certificate, mode 0600
│   ├── ca.crt      the root certificate, the one the human trusts
│   ├── leaf.key    the private key of the certificate of the proxy, mode 0600
│   ├── leaf.crt    the certificate of the proxy
│   └── leaf.cnf    the names of the certificate
└── routes.json     the registry of the previews
```

The leaf certificate covers `*.<domain>`, `*.<devDomain>` and `ca.<domain>`.
It is valid for 825 days and it is replaced when it comes close to its
expiry; the root certificate stays.

The private keys never leave the state directory and never appear in a log,
a report or a repository.

### The trust store

The root certificate goes into the trust store of the machine, so that the
browser of the machine trusts the previews:

| System | What the plugin does |
| --- | --- |
| Debian, Ubuntu | it copies the certificate to `/usr/local/share/ca-certificates/flow-local-ca.crt` and runs `update-ca-certificates` |
| macOS | it runs `security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain` |

Only the root user may change the trust store. When the plugin may not do
it, the wizard prints the exact steps:

```bash
sudo cp ~/.local/state/opencode/flow/ca/ca.crt /usr/local/share/ca-certificates/flow-local-ca.crt
sudo update-ca-certificates
```

The file of the system that the plugin replaces is kept as a backup.

The certificate is also served over HTTP and HTTPS under `ca.<domain>`, so
that a browser can download it before it trusts it:

```bash
curl -o flow-local-ca.crt http://ca.local.test/
```

### Docker

Docker is detected, it is never installed behind the back of the human.

- **Docker is missing.** The wizard offers the official installation of
  Docker and runs it only after a confirmation. The plugin itself never
  calls a package manager.
- **Docker is installed and its daemon does not answer.** The wizard starts
  the daemon with `systemctl enable --now docker`, falls back to
  `service docker start` and checks the result with `docker info`.
- **The folder of the projects.** The wizard creates it and reports a clear
  error when it cannot.
- **The network of the previews.** The wizard creates the Docker network
  `flow-preview` when it is missing.

## The proxy

The proxy runs inside the server of OpenCode. It starts with the plugin,
when the machine is set up, and it listens on the HTTPS port and the HTTP
port of the machine.

| Host | What it serves |
| --- | --- |
| `<project>.<domain>` | the production preview of the project |
| `<project>.dev.<domain>` | the development preview of the project |
| `ca.<domain>` | the certificate of the machine, for the download |

- When a privileged port cannot be bound, the proxy takes the fallback port
  and says so, instead of staying silent.
- An unknown host gets a page that names the routes that are known. A
  preview that does not answer gets a page that says so. The proxy never
  waits without an answer.
- The request goes through unchanged: the method, the path, the query, the
  body, the headers, the WebSocket upgrades, the streaming answers and the
  compression. The proxy adds `X-Forwarded-For`, `X-Forwarded-Proto` and
  `X-Forwarded-Host`.
- TLS uses the leaf certificate of the certificate authority of the machine.

### The auth

When a password is configured, every host of the proxy asks for it with Basic
Auth. The password comes from `setup.proxyPassword` of the machine or from
the environment variable `FLOW_PROXY_PASSWORD`, never from a repository. The
auth is off when there is no password.

### The routes

The routes live in `~/.local/state/opencode/flow/routes.json`, outside of
every repository, so that they survive a restart of the server. The file is
written in one step: a reader sees the old file or the new one, never half
of it.

```jsonc
{
  "routes": [
    { "project": "my-app", "kind": "production", "port": 3000, "updatedAt": 0 },
    { "project": "my-app", "kind": "development", "port": 3001, "updatedAt": 0 }
  ]
}
```

The tool `flow_preview` works with them:

| Call | What it does |
| --- | --- |
| `flow_preview` with nothing | shows the routes and the URL of every one of them |
| `flow_preview` with `action: "register"`, `project`, `kind`, `port` | registers the preview server of the project |
| `flow_preview` with `action: "remove"`, `project`, `kind` | removes the route |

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
