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
3  preview         the worktree is built in a container and served
4  test            the categories of the tests of the project, against the preview
5  fix loop        a failure goes back to the same implementer session
6  checks          the checks of .opencode/flow.json, blocking
7  reviewer        a fresh session, the spec, the report, the results
8  fix loop        a finding goes back to the same implementer session
9  merge           into the base branch, then the worktree is removed
10 production      the base checkout is built and served
11 push            the merge goes to the remote of the project
```

Every round keeps the context of its session. A new task gets new sessions.

## The plugin is the norm

The plugin, its agents and the rules of the machine are the norm. The projects
are adapted to them, and not the other way round.

- When a rule of the machine is not met by a project, the project is adapted:
  its configuration, its code, its tests. A missing category of the tests, a
  suite that does not run against the preview and a build that does not fit
  the preview runtime are all work on the project.
- A change to the plugin is a task of its own. The human decides it, and the
  implementer names it in the report when a rule of the machine cannot be met
  by the project.

The three roles carry the rule in the words of the global agents:

| Agent | The rule |
| --- | --- |
| `orchestrator` | The rules of the machine are a part of the spec. The orchestrator does not weaken a rule of the machine for the sake of a project, and it knows that a test command in the spec overrides the categories of the project |
| `implementer` | The implementer adapts the project — its configuration, its code, its tests — when a rule of the machine is not met. A change to the plugin is not part of the task: it is a task of its own that the implementer names in the report |
| `reviewer` | A finding names the project and the place in the project where the rule of the machine is not met. The reviewer never asks for a change to the plugin for a rule that the machine sets |

The rule of the categories is the rule of the machine that the pipeline
enforces: the criterion of the categories goes into the spec of every task and
onto the checklist of the reviewer.

## The tools

| Tool | Who calls it | What it does |
| --- | --- | --- |
| `flow_init` | the orchestrator | Sets a project up: the configuration, the project conventions, the design gate, the project instructions |
| `flow_start` | the orchestrator | Starts a task: worktree, implementer, tests, checks, reviewer, merge |
| `flow_status` | the orchestrator | Shows the state of the flows, with the history |
| `flow_cancel` | the orchestrator | Stops a running flow, the worktree and the branch stay |
| `flow_setup` | the orchestrator | Sets the machine up: the domain, the DNS server, the folder of the projects, the certificate authority, the trust store, Docker, the web UI of OpenCode, the categories of the tests |
| `flow_preview` | the orchestrator | Shows the routes of the previews, registers a preview server, removes a route |
| `flow_github` | the orchestrator | Works with GitHub: the state of the token and of the remote, a clone, a new repository, a push, a sync |
| `flow_prepare` | the orchestrator | Brings a project that is not tailored to the plugin to its shape: the categories of the tests, the checks, the preview |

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

`flow_setup` takes the answers of the machine, and the answers of the web UI
of OpenCode with them:

```jsonc
{
  "domain": "local.test",
  "dnsIp": "10.10.10.11",
  "projectsRoot": "/srv/projects",
  "httpsPort": 443,
  "httpPort": 80,
  "proxyPassword": "the-password-of-the-proxy",
  "serveWebUi": true,
  "webUiHost": "opencode.local.test",
  "webUiUser": "opencode",
  "webUiPassword": "the-password-of-the-web-ui",
  "webUiAddress": "10.10.10.27",
  "webUiPort": 9999
}
```

`serveWebUi: false` takes the settings of the web UI away from the
configuration of the machine, and the route is gone.

`flow_setup` takes the levels of the installation with it:

```jsonc
{
  "installPackageDependencies": true,
  "installBrowsers": true,
  "installBrowserLibraries": true
}
```

## The installation

One command installs the machine completely:

```bash
curl -fsSL https://raw.githubusercontent.com/adev-app/opencode-flow-workflow/main/install.sh | bash
```

When the script runs from a pipe, it has no package around it: it downloads the
package into a temporary folder, runs the installation from there and removes
the folder afterwards.

The machine has git: the script clones the repository, and the clone is
shallow. It uses the token of the machine from `~/.config/gh/hosts.yml`. The
token never appears in a command line: git reads it through a helper that
reads it from a file that only the machine can read. When the machine has no
token and the repository cannot be cloned without one, the script asks for a
token with a hidden input.

The machine has no git: the script downloads the archive of the repository
over HTTPS, with `curl` or `wget`, and unpacks it with `tar`. The installer of
the package is one level deeper in the archive. The token of the machine, when
there is one, goes into a file of netrc that curl reads, and it never appears
in a command line.

When the package cannot be fetched at all, the script stops with a plain
message that names git and the command of the distribution:

```text
The package of the flow workflow could not be downloaded.
This machine has no git, and the package could not be fetched.
Install git with the package manager of your distribution, and run this command again:
  apt install git
```

### The runtime of the plugin

The plugin is a program of TypeScript, so the machine needs a runtime for it:
`bun`, Node 22.6 or newer, `deno`, or `npx` with `tsx`. The installer finds
the runtime before it needs one, and it uses it for the merge of the
`opencode.jsonc` and for the wizard. A machine with `bun` merges the
configuration with `bun` and starts the wizard with `bun`.

| Runtime | The command that runs a file of TypeScript |
| --- | --- |
| `bun` | `bun run <file>` |
| Node 22.6 or newer | `node --experimental-strip-types <file>`, and `node <file>` on the versions that understand TypeScript without the flag |
| `deno` | `deno run --allow-read --allow-write --allow-env --allow-run --allow-net --allow-sys <file>` |
| `npx` | `npx -y tsx <file>` — `tsx` comes from the network |

A machine without a runtime is asked whether it may install Node with the
official script of Node. The question comes from the terminal of the human,
like the question of the token of GitHub. The environment variable
`FLOW_INSTALL_NODE` gives the answer of the machine: `yes` or `no`. It wins
over the terminal, so a machine that nobody watches can install the package on
its own.

```text
This machine has no runtime for the TypeScript of the plugin:
bun, node 22.6 or newer, deno, or npx with tsx.
May Node be installed with the official script of Node? y
  the official script of Node is running, it takes a moment.
  Node was installed.
```

The official script of Node (`curl -fsSL https://nodejs.org/install.sh | bash
-s -- --lts`) installs into `/usr/local` and needs the root user. The
installer never calls `sudo`: a machine that is not the root user gets the
reason and the command of the human, and the installation stops. A no — and a
machine without a terminal to ask — stops with a plain message that says what
the machine cannot do without a runtime:

```text
The flow workflow needs a runtime for the TypeScript of the plugin.
Without one the configuration of OpenCode cannot be merged and the guided setup cannot run.
Install Node with the official script of Node, and run this command again:
  curl -fsSL https://nodejs.org/install.sh | bash -s -- --lts
```

The wizard keeps its own question about Node: it asks before the questions of
the setup when Node is missing or older than 22.6, and it installs it with the
official script of Node.

### The merge of the configuration

The merge of the `opencode.jsonc` lives in the plugin: `merge-config.ts` is a
program of TypeScript of its own, without an import of the plugin, so that
every runtime can run it. The installer runs it with the runtime of the
machine.

The merge never replaces the configuration:

- the keys that are already there stay,
- the rules of the plugin come first, and the rules that are already there
  come after them. A rule that is there already is not written twice,
- the file is JSON with comments: the comments of a line, the comments of a
  block and the commas that come before a closing bracket are read,
- a file that cannot be parsed is left alone, and the message says that the
  plugin was not configured,
- a second run changes nothing.

The repository is a constant of the script, and the environment variable
`FLOW_REPOSITORY_URL` changes it. The archive of the same repository comes
with it, and the environment variable `FLOW_ARCHIVE_URL` changes that one.

The setting of `safe.directory` for git comes at the end of the installation,
after the wizard: the wizard may have installed git, and the setting needs it.

The installation is idempotent: a second run keeps every file that is already
there and only does the steps that are new.

## What the scaffolding writes

| File | Content |
| --- | --- |
| `.opencode/flow.json` | The categories of the tests and the checks, built from the scripts of the project. It holds the stack of the preview when the project names a framework |
| `.opencode/skills/project-conventions/SKILL.md` | What is specific to this project |
| `scripts/check-design.mjs` | The design gate: tokens, palette, radius, `data-slot`, missing components, duplicates |
| `AGENTS.md` | The instructions of the project, built from the stack and the commands. Only when the project has none |

The conventions and the `AGENTS.md` name the variables of the preview
(`FLOW_DEV_URL`, `FLOW_DEV_HOST`, `FLOW_PROXY_CA`, `NODE_EXTRA_CA_CERTS`,
`SSL_CERT_FILE`, `CURL_CA_BUNDLE`), the categories of the tests of the
project, and say that the e2e tests of the project
run against `FLOW_DEV_URL`. They name the variables of the container of the
preview as well, the ones of `preview.env`.

## The markers

The pipeline counts a turn as finished only when the worker wrote its marker.
Without the marker the turn is repeated once, and the question names every
marker that the worker may end its answer with; when it still wrote none, the
flow escalates.

| Worker | Marker |
| --- | --- |
| implementer | `<!--FLOW:IMPLEMENTATION_REPORT-->` |
| reviewer, approved | `<!--FLOW:VERDICT:APPROVED-->` |
| reviewer, changes | `<!--FLOW:VERDICT:CHANGES_REQUESTED-->` |

The reviewer has two verdicts, and the pipeline reads both of them:

- `<!--FLOW:VERDICT:APPROVED-->` approves the change and the merge proceeds.
- `<!--FLOW:VERDICT:CHANGES_REQUESTED-->` requests changes: the findings of
  the reviewer, as they are, go back to the implementer as the prompt of a
  fix round, and the reviewer reviews the answer in the same session. The
  loop ends when the reviewer approves or when the limit of the review rounds
  is reached.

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
  "test": {
    "command": "npm test",
    "timeoutMs": 600000,
    "env": {},
    "categories": [
      { "name": "unit", "command": "npm run test:unit" },
      { "name": "e2e", "command": "npm run test:e2e" }
    ]
  },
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
  "preview": {
    "stack": "next",
    "buildCommand": "npm run build",
    "startCommand": "npm run start",
    "port": 3000,
    "readyPath": "/",
    "timeoutMs": 300000,
    "env": {
      "DATABASE_URL": "file:/app/prisma/dev.db",
      "SESSION_SECRET": "${SESSION_SECRET}"
    }
  },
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
    "webUiHost": "opencode.local.test",
    "webUiUser": "opencode",
    "webUiPassword": null,
    "webUiAddress": "10.10.10.27",
    "webUiPort": 9999,
    "dockerNetwork": "flow-preview",
    "githubAccount": "my-user",
    "githubOrganization": null,
    "requiredTestCategories": ["unit", "e2e", "integration", "system"]
  }
}
```

- `test.command` is optional. Without it the plugin detects the test command
  of the project (npm, pnpm, yarn, bun, pytest, go, cargo, composer, maven,
  gradle, rspec, mix, make). Without a command the flow escalates and the
  orchestrator asks the human.
- `test.categories` holds the named test commands of the project: the tests
  of a project run in their categories, `unit`, `e2e`, `integration` and
  `system`. Every category runs, in the order of the list, and every category
  blocks the flow. The categories win over `test.command`, and a project
  with only a `test.command` runs it as the category `unit`, so a
  configuration that was written before the categories keeps working. The
  scaffolding detects the scripts `test:unit`, `test:e2e`, `test:integration`
  and `test:system` and writes them into the configuration; a project
  without those scripts keeps its whole test command as the category `unit`.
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
- `preview` holds the settings of the preview runtime of the project. Every
  key is optional; the keys that are not there are detected from the
  project. See "The preview runtime" below.
- `setup` holds the settings of the machine. They belong to the machine file,
  never to the file of a project. The keys are described below.

## The policy of the categories of the tests

The categories of the tests are a rule of the machine and not a wish of a
project. The configuration of the machine holds them in
`setup.requiredTestCategories`:

```jsonc
// ~/.config/opencode/flow.json
"setup": {
  "requiredTestCategories": ["unit", "e2e", "integration", "system"]
}
```

- The four categories are the default. A machine that holds an empty list
  requires nothing, and the rule of the categories is off.
- The wizard asks for the categories, shows the ones that are there and lets
  the human change them. The tool `flow_setup` takes them as well.
- The names are checked before they are used: a name holds letters, digits
  and hyphens, and it appears once.
- The project file wins over the machine file, like every other key of the
  configuration.

### The criterion of the categories

A machine that requires at least one category appends the criterion of the
categories to the spec of the task:

```text
The tests of every category that the machine requires (unit, e2e, integration, system) exist, run against the preview of the worktree (the local domain of the machine, the URL in FLOW_DEV_URL) and are meaningful: they check the behaviour of the project, they are not empty, they are not skipped silently and they do not only check that the process starts. The categories that the project does not have yet (integration, system) are built.
```

- The criterion is built from the categories that the machine requires, not
  from the ones the project happens to have: a required category that the
  project does not have yet is named in the criterion and on the checklist of
  the reviewer, and the reviewer rejects the task when it is still missing.
- The criterion is appended once, and a task that comes back from the reviewer
  keeps it.
- It stands in the prompt of the implementer and on the checklist of the
  reviewer, because it is a part of the acceptance criteria of the spec.
- It blocks the merge: the reviewer names every category with its result, and
  a category that the reviewer rejects goes back to the implementer, even when
  the reviewer approves the change in the end.
- An empty list of required categories switches the rule off: no criterion,
  no verdict per category and no block.

The reviewer writes one line for every category:

```text
- `unit`: accepted
- `e2e`: rejected — the suite starts its own server instead of using the preview
```

The pipeline reads those lines. The summary of the flow names every category
with its result, the categories that the machine requires and that the project
does not have, and the ones that the reviewer accepted:

```text
Tests: unit: passed, e2e: passed
Test categories: unit, e2e
Required test categories: unit, e2e, integration, system
Required categories that are missing: integration, system
Categories the reviewer accepted: unit, e2e
```

### The rules of the agents

The three roles carry the rule of the categories, in the words of the global
agents. The rule itself is in "The plugin is the norm" above.

| Agent | The rule |
| --- | --- |
| `orchestrator` | The categories of the tests are a part of the spec. A change whose categories do not run against the preview is not accepted |
| `implementer` | The tests run against the preview of the worktree, the URL of the local domain in `FLOW_DEV_URL`, and not against a server that the project brings itself. A category that is missing is built, with a test that checks the behaviour of the project. When that is impossible, the report says so with the reason |
| `reviewer` | Every required category has to exist, has to run against the preview, and its test has to check the behaviour of the project: it is not empty, it is not skipped silently, and it does not only check that the process starts. Every category is named with its result |

## The migration of a project

A project that comes from outside has no `.opencode/flow.json`, and its tests
do not know the preview of the worktree. The tool `flow_prepare` brings it to
that shape in one guided step.

| Call | What it does |
| --- | --- |
| `flow_prepare` | reads the project and reports what it would do. Nothing is written |
| `flow_prepare` with `confirm: true` | writes the configuration of the project and the rules of the preview |

### What it reads

| What | Where it comes from |
| --- | --- |
| The package manager | the lockfile of the project |
| The scripts | `package.json` |
| The folders of the tests | `test`, `tests`, `spec`, `__tests__`, `e2e`, `integration`, `system` and their subfolders |
| The frameworks | the dependencies of the project: playwright, cypress, vitest, jest, mocha, ava, supertest, testcontainers, testing-library, pytest |
| The Dockerfile | `Dockerfile` of the project |
| The compose file | `docker-compose.yml`, `docker-compose.yaml`, `compose.yml` or `compose.yaml` |

### The test landscape

The categories come from the scripts of the project, from the folders of its
tests and from the configuration files of its frameworks:

| Category | How it is found |
| --- | --- |
| `unit` | the script `test:unit`, the script `test`, a folder that names it (`unit/`, `test/unit/`, `tests/unit/`, `__tests__/`, `src/__tests__/`), or a generic folder (`test/`, `tests/`, `spec/`) together with a configuration file of a unit framework (`vitest.config.*`, `jest.config.*`) |
| `e2e` | the script `test:e2e`, a folder of its own (`e2e/`, `test/e2e/`, `tests/e2e/`, `playwright/`, `cypress/e2e/`), or a configuration file of its own (`playwright.config.*`, `cypress.config.*`), even when the suite lives in `tests/` and the project names no script for it |
| `integration` | the script `test:integration`, or a folder `integration/` |
| `system` | the script `test:system`, or a folder `system/` |

A generic folder alone does not say that the project has unit tests: a
project with a `tests/` folder and a playwright configuration holds an e2e
suite, not unit tests, unless a unit configuration file names it as well. A
project with a playwright configuration and an `e2e` folder has the category
`e2e`, even when it names no script for it. The command of such a category
comes from its framework (`npx playwright test`), and a category without a
framework has no command: the tool says that the project needs a script for
it.

The e2e report of the migration is decided by the presence of a configuration
file of an e2e suite and not only by the category: a project whose suite
lives in `tests/` with a playwright configuration is reported with the file
and the line that decide it, and with what the implementer has to change.

### The upgrade of an old configuration

The tool writes the configuration of the flow field by field:

- a value that the human has set is never overwritten
- a key that the plugin does not know stays untouched
- every change is reported as a difference that can be read

```text
test.categories: (not there) → unit: "npm test", e2e: "npx playwright test"
test.timeoutMs: (not there) → 600000
preview.stack: (not there) → "next"
```

The values of the human are named too, so that the report says what stayed as
it is:

```text
The values that stay as they are:
  test.command
```

### The e2e suite and the preview

The tool reports whether the e2e suite of the project runs against the
preview of the worktree. A suite that brings its own server and its own base
URL is named with the file and the line that decide it, and with what the
implementer has to change:

```text
The e2e suite of the project does not run against the preview of the worktree.
  playwright.config.ts:5 decides it: baseURL: "http://localhost:3000"
  The suite starts a server of its own, so it never reaches the preview of the worktree.
  The suite has its own base URL: http://localhost:3000
  What the implementer has to change: the base URL of the suite has to be `process.env.FLOW_DEV_URL` and not `http://localhost:3000`, and the `webServer` block has to go, so that the suite runs against the preview of the worktree.
```

A suite that takes its base URL from `FLOW_DEV_URL` and that starts no server
of its own runs against the preview, and the tool says so.

### The rules of the preview

The rules of the preview go into `.opencode/skills/preview/SKILL.md`, a file
of their own. The `AGENTS.md` of the project and its conventions are never
touched.

The file names the categories of the project, the variables of the tests
(`FLOW_DEV_URL`, `FLOW_DEV_HOST`, `FLOW_PROXY_CA`, `NODE_EXTRA_CA_CERTS`,
`SSL_CERT_FILE`, `CURL_CA_BUNDLE`) and the place where the e2e suite of the
project decides to bring its own server.

## The setup of the machine

The machine needs three settings before a flow can run: the local domain,
the IP of the local DNS server and the folder that holds the projects.
`flow_init` and `flow_start` stop with a message that names the missing
settings and the command that fills them in:

```bash
bash ~/.config/opencode/plugins/flow/install.sh --wizard
```

Before the first question, the wizard checks what the machine needs. Every
missing thing is named in plain language with the command that installs it,
and every missing thing gets a question of its own. An OpenCode that is
there but older than the latest version gets the same question as a missing
one, because the wizard updates it with the same installer. A missing thing
is a question and not an error: the machine keeps working with what it has.

The wizard asks exactly for the domain, the DNS server and the folder of the
projects, and optionally for the HTTPS and HTTP ports and for the password of
the proxy. It asks for the categories of the tests that every project of the
machine has, and it shows the ones that are there so that the human can
change them. It asks for the token of GitHub with a hidden input and for the
organization of GitHub, which is optional. It asks about the web UI of
OpenCode only when there is one. Every answer is checked before it is used:
the domain has at least two parts of letters, digits and hyphens, the DNS
server is an IPv4 or an IPv6 address, the folder is an absolute path
that can be written to, and a category of the tests is a name of letters,
digits and hyphens. An answer that is not accepted is asked again with
the reason.

The wizard never changes a setting of the machine without a confirmation, and
it writes a backup of the file it changes (`flow.json.backup`).

### The requirements of the machine

The check comes before the questions of the setup, so that the human hears
about a missing tool before the answers of the setup.

| Requirement | What the machine needs it for | How it is checked |
| --- | --- | --- |
| `git` | the worktree, the commits and the merge of a flow | `git --version` |
| `openssl` | the certificate authority of the machine | `openssl version` |
| `curl` | the API of GitHub | `curl --version` |
| Docker | the previews, which run in containers | `docker --version` |
| a runtime that understands TypeScript | the wizard and the merge of the configuration, which are programs of TypeScript | `bun --version`, `node --version`, `deno --version`, `npx --version` |
| OpenCode | the plugin runs inside OpenCode, and the web UI of OpenCode serves it | `opencode --version`, or `~/.opencode/bin/opencode --version`, and the latest version of the npm package `opencode-ai` |
| the root user | the trust store of the machine and the ports 80 and 443 | the user id of the process |

Node 22.6 or newer understands TypeScript without a flag. Deno understands
it, and `npx` runs `tsx`, which understands it.

OpenCode is checked like the other tools: the wizard looks for the binary on
the PATH and at `~/.opencode/bin/opencode`, because the installer of OpenCode
puts the binary there and a non-interactive shell does not always have that
folder on its PATH. It asks the registry of npm for the latest version of the
package `opencode-ai`, and it compares the versions the way the vendor prints
them (`opencode v2.6.1`): as numbers, and tolerant of the "v". When the
registry does not answer, the wizard says that the latest version is unknown
and keeps the version that the machine has: an OpenCode without a known
latest version is not asked about.

Every missing thing gets a question of its own:

```text
The wizard checks what the machine needs before it asks anything:
  - Docker is missing. Without it the previews of the machine cannot be built. The wizard can install it with: curl -fsSL https://get.docker.com -o /tmp/get-docker.sh && sh /tmp/get-docker.sh.
May Docker be installed with the official installation of Docker? [y/N]: y
```

`git`, `openssl` and `curl` come with the package manager of the
distribution, and each of them gets a question of its own, in that order:

```text
May git be installed? [y/N]: y
May openssl be installed? [y/N]: y
May curl be installed? [y/N]: y
```

- A yes for `git`, `openssl` or `curl` runs the command of the package
  manager of the distribution, with the rights of the wizard. The wizard
  never calls `sudo`, and the machine never waits for a password. The flags
  of the family make the installation wait for no answer either.

  | Distribution | The command of the wizard |
  | --- | --- |
  | Debian, Ubuntu | `apt-get update && apt-get install -y git` |
  | Fedora, RHEL, CentOS, Rocky, AlmaLinux | `dnf install -y git` |
  | Alpine | `apk add --no-cache git` |
  | openSUSE | `zypper --non-interactive install git` |
  | Arch | `pacman -S --noconfirm git` |

  A machine whose distribution the wizard does not know has no package
  manager to run: the report names the command of the human instead
  (`sudo apt install git`).
- A yes for Docker, for the runtime of TypeScript or for OpenCode runs the
  installation of the vendor: the official installation of Docker, the
  official script of Node (`https://nodejs.org/install.sh`), and the official
  installer of OpenCode (`https://opencode.ai/install`). The installer of
  OpenCode puts the binary into `~/.opencode/bin`, so it needs no root user.
- The wizard reports the result of every installation: what was installed, or
  what failed and why. A package manager that is not there at all is a
  failure with its own reason.
- A no leaves the machine as it is, and the report says what the wizard
  cannot do without the thing, with the command of the human.
- The root user cannot be installed: it gets a question all the same, and the
  wizard says what it cannot do without it, and how to have it.
- The answers are remembered in `~/.local/state/opencode/flow/requirements.json`,
  outside of every repository. A second run of the wizard does not ask again.

The report of the wizard names every requirement: what was installed, what
was kept as it is and what could not be done.

### The levels of the installation

The installation of the plugin is not enough: the machine needs the npm
dependencies of the installed copy, the browsers of the e2e tests and the
system libraries of those browsers. Every level gets a question of its own,
and the answer of the human is remembered in
`~/.local/state/opencode/flow/levels.json`, outside of every repository. A
second run of the wizard asks nothing again.

| Level | What it does | The command |
| --- | --- | --- |
| `packageDependencies` | `npm ci` in the installed copy, so that it runs its own tests | `npm ci` |
| `browsers` | Chromium, the headless shell and ffmpeg, in the cache of the machine (`~/.cache/ms-playwright`), so that every project of the machine finds them | `npx playwright install chromium` |
| `browserLibraries` | the system libraries that the browser needs to start | `npx playwright install --with-deps chromium` |

The browsers are installed globally, in the cache of the machine, and not in a
folder of a project. The command of the vendor installs them with
`PLAYWRIGHT_BROWSERS_PATH`, so that the machine and every project of the
machine look in the same place.

The system libraries come with the command of the vendor: the wizard runs
that command for the level and never a package manager of the distribution
itself. The command needs the root user. When the wizard does not have it, the
report names the step and the command that installs it:

```text
What could not be done:
  - the system libraries of the browsers: The system libraries of the browsers need the root user. Run this step by hand: sudo npx playwright install --with-deps chromium
```

The tool `flow_setup` takes the three levels as well, with
`installPackageDependencies`, `installBrowsers` and
`installBrowserLibraries`.

### The folder of the projects

The wizard proposes `/srv/projects`, the folder of a machine that holds the
projects of several people, when that folder can be created. When it cannot
be created, it proposes `~/projects`. The proposal is a default: the answer
of the human wins.

### The local DNS

The wizard proposes the DNS server that it found in the resolver of the
machine, and it asks explicitly whether it is the right one:

```text
The wizard found the DNS server 10.10.10.11 in the resolver of the machine. Is it the right one? [y/N]: y
```

An empty answer changes nothing: the DNS server of the machine stays as it
is. Only a confirmation or another address is stored, and a value that the
human never confirmed is never written into the configuration of the machine.

The wizard then asks the DNS server of the machine whether the domain and a host
under it resolve to the IP of the machine. When they do not, the report names
the entry that is missing:

```text
The DNS server 10.10.10.11 does not point the previews at this machine:
srv-01.intra does not resolve at all. Add a wildcard entry *.srv-01.intra
that points to 10.10.10.20 in the local DNS, so that <project>.srv-01.intra
and <project>.dev.srv-01.intra reach the proxy of the machine.
```

The check is a warning, not a failure: the setup of the machine is done, and
the previews are only reachable by their hostname once the entry is there.

### An answer that changes

A key that the human has already set is never overwritten silently. When the
answer of the human is different from the answer that is there, the key is
written and the report says that it changed. A key that the human does not
touch stays as it is.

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
| `webUiHost` | The host of the web UI of OpenCode | `opencode.<domain>` |
| `webUiUser` | The user name that the proxy asks for on the host of the web UI | `opencode` |
| `webUiPassword` | The password that the proxy asks for on the host of the web UI. Without it the web UI is not served | none |
| `webUiAddress` | The address of the web server of the machine | `10.10.10.27` |
| `webUiPort` | The port of the web server of the machine | `9999` |
| `dockerNetwork` | The Docker network of the previews | `flow-preview` |
| `githubAccount` | The account of GitHub that the token of the machine belongs to | the login that the API of GitHub answers with |
| `githubOrganization` | The organization of GitHub that the token of the machine belongs to | none, the token belongs to the account of the person |
| `requiredTestCategories` | The categories of the tests that every project of the machine has | `unit`, `e2e`, `integration`, `system` |

### The rules of the merge

- The answers are merged into `~/.config/opencode/flow.json` under `setup`,
  field by field.
- A key that the human has already set is never overwritten, unless the
  human asks for it explicitly. The wizard says that it kept it.
- A key that the human asked to take away goes away. The wizard asks
  whether the web UI of OpenCode is served, and the settings of the web UI
  are taken away when the answer is no.
- A key that the plugin does not know stays untouched, and the file stays
  valid JSON.
- A file that holds a password keeps the mode 0600: the password of the
  proxy and the password of the web UI of OpenCode are secrets of the
  machine.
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
├── requirements.json  the answers of the human about the requirements
└── routes.json     the registry of the previews
```

The leaf certificate covers `*.<domain>`, `*.<devDomain>`, `ca.<domain>` and
`opencode.<domain>`. It is valid for 825 days and it is replaced when it
comes close to its expiry; the root certificate stays.

The private keys never leave the state directory and never appear in a log,
a report or a repository.

### The trust store

The root certificate goes into the trust store of the machine, so that the
browser of the machine trusts the previews:

| System | What the plugin does |
| --- | --- |
| Debian, Ubuntu | it copies the certificate to `/usr/local/share/ca-certificates/flow-local-ca.crt` and runs `update-ca-certificates` |
| Fedora, RHEL, CentOS, Rocky, AlmaLinux | it copies the certificate to `/etc/pki/ca-trust/source/anchors/flow-local-ca.crt` and runs `update-ca-trust extract` |
| Alpine, openSUSE | it copies the certificate to `/usr/share/ca-certificates/flow-local-ca.crt` and runs `update-ca-certificates` |
| macOS | it runs `security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain` |

The machine says which trust store it has: the wizard looks for
`update-ca-trust` first, and for `update-ca-certificates` after it. A machine
with neither of them has no trust store that the wizard can write: the
wizard prints the exact steps of the distribution instead, and the machine
keeps working.

Only the root user may change the trust store. When the plugin may not do
it, the wizard prints the exact steps:

```bash
sudo cp ~/.local/state/opencode/flow/ca/ca.crt /usr/local/share/ca-certificates/flow-local-ca.crt
sudo update-ca-certificates
```

The file of the system that the plugin replaces is kept as a backup.

### The page of the certificate

The host `ca.<domain>` shows the instructions that install the certificate
of the machine on every device and in every browser: the iPhone and the
iPad, Android, Linux, Windows, macOS, Chrome, Firefox, Safari and Edge.
Each of them has its steps and its link to the certificate. The instructions
are plain text, with the commands in code blocks, and nothing of the outside
is on the page: the page has one `h1`, a landmark, a language, a viewport
and a contrast that meets WCAG AA.

The certificate itself stays at a direct path, so that a browser can
download it before it trusts it:

```bash
curl -o flow-local-ca.crt http://ca.local.test/ca.crt
```

The page works over plain HTTP and over HTTPS, because a browser has to be
able to read it before it trusts the certificate.

The host `ca.<domain>` is the only host of the proxy that is open: it asks
for no password, and it serves nothing but the certificate and its
instructions. A browser that does not trust the certificate of the machine
yet cannot answer a password prompt, and it has to be able to download the
certificate before it trusts it. The page says so.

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

## The preview runtime

The plugin builds a project in a container and serves the build. The image
comes from the project: its own Dockerfile when it has one, a generated one
from the detected stack when it has none.

```text
docker build --tag flow-preview/my-app-production:1730000000000 --file <Dockerfile> <folder>
docker create --name flow-preview-my-app-production --publish 127.0.0.1:20345:3000 \
  --env PORT=3000 --env HOST=0.0.0.0 flow-preview/my-app-production:1730000000000
docker start flow-preview-my-app-production
```

- The dependencies are installed with the lockfile of the project:
  `npm ci` for npm, `pnpm install --frozen-lockfile` for pnpm, the same for
  yarn and bun.
- The build runs inside the image, with the command of the stack.
- The server of the container listens on the port of the stack. The proxy
  forwards the hostname of the project to a port of the machine, and the
  ports of the previews never belong to the proxy (80, 443, 8080, 8443).
- The production previews and the development previews live in two ranges of
  ports of their own, so that two previews of the same project never share
  one.
- A preview is registered only when it is ready: the plugin waits until the
  readiness path answers with a status from 200 to 399 and only then writes
  the route. A preview that answers with 404 or with an error is not ready,
  and the report names the status and the output of its container. A preview
  that does not become ready never blocks the flow.

### The images of the previews

Every build of a preview gets an image of its own, with a tag of its own:
`flow-preview/<project>-<kind>:<stamp>`. The images of the previews do not
stay behind on the machine.

- **The image of the previous preview goes with it.** When the runtime builds
  a new image for a project and a kind, it removes the image of the previous
  preview of that project and that kind. The image comes from the record of
  the preview, in `previews/<project>-<kind>.json` of the state directory,
  and not from a guess about its name. The container of the previous preview
  goes with it, in the same build.
- **The image of a preview goes with the preview.** When a preview goes away
  (the end of a flow, the replacement by a new one), its image goes with it.
  The image stays when another preview of the machine still uses it.
- **The images that no preview uses any more are removed with the next
  build.** A build that fails, a preview that never becomes ready and a
  preview that was replaced leave images behind. The images that no record
  names any more are removed when the next preview is built, so that the disk
  of the machine does not fill up over the weeks.

The images of the other things of the machine are never touched: only the
images of the folder `flow-preview/` are of interest here.

### The records of the previews

Every preview has a record in the state directory of the machine, in
`previews/<project>-<kind>.json`. The record holds the name of the container,
the name of the image, the port, the host and the moment of the build. The
records are the truth about the images of the previews: an image that no
record names is an image that no preview uses any more.

- **A record whose container does not exist any more goes away.** The
  container of a preview can be removed by an older flow, by a machine that
  was cleaned by hand or by Docker itself. The record of such a preview is
  the record of a preview that is not there: it is removed with the image
  that it names, so that nothing keeps the image of a preview that died long
  ago.
- **A record whose container is still there stays.** Its image stays with it,
  and it stays when another preview of the machine uses it too.
- **The sweep runs when the next preview is built and when the machine cleans
  up.** A preview that died without leaving a record does not keep its image
  for ever.
- **The sweep never removes a record it cannot check.** A machine that cannot
  be asked keeps every record it has, and a record whose container does not
  belong to the previews stays too.

The sweep of the records and the sweep of the images are one sweep: the image
of a record that was removed is not in use any more, and it goes with the
other images that no preview uses.

### The detection per build

The stack of a preview is detected when its image is built, from the folder
that is built: the development preview from the worktree of the task, the
production preview from the checkout of the machine. A project that starts
empty is therefore detected from the code that the implementer has written:
a project with a start script is a Node server, and not a static build.

### The project without a web app

A project without a build script, without a start script and without an
output folder has nothing to serve. It gets no preview: the plugin builds
neither an image nor a container for it, and the flow says so in words.

```text
This project has no web app: it has no build script, no start script and no output folder. It gets no preview.
```

The project may still say what it is in `preview` of `.opencode/flow.json`:
a build command or a start command makes it a web app.

The context of the build never carries a build output of the host. The
folders that a build writes into (`dist`, `build`, `out`) are created empty
in the image before the build runs, so a build that writes into a folder
that it does not create itself finds it, and a stale build of the host is
never served instead of the build of the image. A project without a build
keeps its folders.

The scaffolding writes the stack of the project into the configuration only
when the project names a framework (`next`, `vite`, `nuxt`, `astro`). A
guess would keep the preview of a project that starts empty on the wrong
stack for ever.

### The preview of the plugin

The plugin is a package that runs inside the server of OpenCode: it has no
web app of its own, and it needs a preview of its own for the tests of the
categories of the machine. `preview-server.ts` is that preview: it is the
start script of the package, and it serves the surface of the plugin.

| Path | What it serves |
| --- | --- |
| `/` | the page of the plugin and the tools it adds |
| `/tools` | the tools of the plugin, with their description and their input |
| `/health` | the state of the preview |
| `/tool` | the answer of a tool of the plugin, when it is asked with `POST` |
| `/handover` | the handover of the ports of the proxy, when it is asked with `POST` |

The preview answers with the code of the worktree: the container of the
preview is built from it. The tests of the categories run against it, and
they read its URL from `FLOW_DEV_URL`.

### The stacks

| Stack | How it is recognized | The build | The server |
| --- | --- | --- | --- |
| Next.js | `next.config.*` or the dependency `next` | `next build` | `next start` on port 3000 |
| Vite | `vite.config.*` or the dependency `vite` | `vite build` | `vite preview` on port 4173 |
| Nuxt | `nuxt.config.*` or the dependency `nuxt` | `nuxt build` | `.output/server/index.mjs` on port 3000 |
| Astro | `astro.config.*` or the dependency `astro` | `astro build` | the static server on port 4321 |
| A static build | a build script and no framework | the build script | the static server on port 8080 |
| A Node server | a start script | the build script, when there is one | the start script on port 3000 |

The static server is a small program without a dependency, in
`templates/preview/serve.mjs`. It serves the folder of the build and gives
the index file to a path that is not a file, so that an application with
routes of its own works the way it works in a browser.

### The keys of the preview

They live in the `preview` section of `.opencode/flow.json` of the project.
Every key is optional, and the project wins over the detection.

| Key | What it is | Default |
| --- | --- | --- |
| `stack` | The stack of the project | detected |
| `buildCommand` | The command that builds the project inside the container | detected |
| `startCommand` | The command that starts the server inside the container | detected |
| `port` | The port the server of the container listens on | detected |
| `readyPath` | The path that has to answer before the preview is registered | `/` |
| `timeoutMs` | The milliseconds the preview may take to become ready | 300000 |
| `env` | The variables of the preview. They reach the container | none |

### The environment of the preview

`preview.env` gives the container of the preview its environment. Every
project with a database, a secret or an address of its own needs it.

```jsonc
// .opencode/flow.json of the project
"preview": {
  "env": {
    "DATABASE_URL": "file:/app/prisma/dev.db",
    "SESSION_SECRET": "${SESSION_SECRET}"
  }
}
```

- A value is either a literal of the configuration of the project, or the name
  of a variable of the environment of the machine in the form `${NAME}`. The
  environment of the machine is the environment of the server of OpenCode: a
  secret of the machine belongs there and not in the repository.
- The variables are merged field by field: a variable that the project names
  wins over the one of the machine, and a variable that the project says
  nothing about stays as it is.
- The values reach the container of the preview and nowhere else. They go
  into a file of the state directory of the machine, with the mode 0600, and
  not into a command line, where every process of the machine could read
  them. The file goes away with the container that was made of it.
- A secret never enters a report, a log or a prompt. The names of the
  variables do: the prompt of the workers and the report of the flow name
  them, and the place their values come from.
- A variable of the machine that is not there does not reach the container,
  and the flow names it: the preview would run without it.
- A name that is not the name of a variable, and a value with a line break in
  it, are refused: they are named in the report of the flow.

The variables of a project are named in the conventions of the project, and
the scaffolding writes them there.

## The two hostnames

| Host | What it serves | When it lives |
| --- | --- | --- |
| `<project>.dev.<domain>` | the build of the worktree of the task | until the flow ends |
| `<project>.<domain>` | the build of the base checkout | until the next flow of the project |

Both are builds. The difference between them is the code behind them.

The development preview and its container are removed when the flow ends.
The production preview stays, and the next flow of the project replaces it:
the old container is removed and the new one takes its place.

### The environment of the tests

The categories of the tests of the project and the checks of
`.opencode/flow.json` run with the same environment:

| Variable | What it is |
| --- | --- |
| `FLOW_DEV_URL` | the URL of the development preview |
| `FLOW_DEV_HOST` | the hostname of the development preview |
| `FLOW_PROXY_CA` | the path of the certificate of the machine |
| `NODE_EXTRA_CA_CERTS` | the path of the certificate of the machine |
| `SSL_CERT_FILE` | the path of the certificate of the machine |
| `CURL_CA_BUNDLE` | the path of the certificate of the machine |

The e2e, unit, integration and system tests of the project run against the
preview of the worktree, with the code of the implementer: the preview is
built again after every round. The certificate of the machine is in the
environment three times, so that Node, OpenSSL and curl trust the preview
without a warning.

Every category of the tests runs, in the order of the configuration, and
every category blocks the flow. The report of the flow names every category
with its result, and the fix loop gets the output of the category that
failed. The criterion of the categories is in the spec of the task, and a
category that the reviewer rejects is not merged.

The implementer and the reviewer get the URL of the preview in their prompt,
so that the reviewer can look at the change in the browser.

After the merge, the pipeline builds the project of the base checkout,
starts the production preview and reports its URL. A failure of the
production preview is reported, but it never blocks the merge.

## The proxy

The proxy runs inside the server of OpenCode. It starts with the plugin,
when the machine is set up, and it listens on the HTTPS port and the HTTP
port of the machine.

| Host | What it serves |
| --- | --- |
| `<project>.<domain>` | the production preview of the project |
| `<project>.dev.<domain>` | the development preview of the project |
| `ca.<domain>` | the page that says how to install the certificate of the machine |
| `opencode.<domain>` | the web UI of OpenCode, when the machine serves it |

- When a privileged port cannot be bound, the proxy waits for it and takes it
  over. It only takes the fallback port when the port of the machine stays
  busy, and it says so, instead of staying silent.
- An unknown host gets a page that names the routes that are known. A
  preview that does not answer gets a page that says so. The proxy never
  waits without an answer.
- The request goes through unchanged: the method, the path, the query, the
  body, the headers, the WebSocket upgrades, the streaming answers and the
  compression. The proxy adds `X-Forwarded-For`, `X-Forwarded-Proto` and
  `X-Forwarded-Host`.
- TLS uses the leaf certificate of the certificate authority of the machine.

### The lifecycle of the proxy

The machine has one proxy, and it holds the ports of the machine.

- The setup of the plugin returns a cleanup. The API of OpenCode calls it
  when the plugin is unloaded, and it closes the proxy. A reload never
  leaves a second proxy behind.
- The close of the proxy ends the open connections instead of waiting for
  them. The listening socket is free the moment the proxy stops, so that the
  next copy of the plugin can take the ports of the machine.
- The registry of the proxy lives on the global object of the process. A
  copy of the plugin that is loaded again closes the proxy of the copy
  before it, even when the module is evaluated again.
- The proxy of the machine starts only once per process. Before it binds
  anything, it asks the ports of the machine whether the proxy already
  answers there: when it does, nothing is started and the report says that
  the proxy of the machine is already running. An installation that writes
  many files and loads the plugin again and again leaves one proxy on the
  ports of the machine, and no instance on the fallback ports.
- The copy of the plugin that runs now takes the proxy over, and it gets a
  new token. The cleanup of the copy before it does not close the proxy any
  more: the copy that owns the proxy closes it.
- A copy of the plugin that finds the port of the machine busy waits for it
  and takes it over: a reload of the plugin is not a failure of the machine.
  The notes of the status say that the port was taken over.
- The state of the proxy is written in `proxy.json`, in the state directory
  of the machine. A proxy of another process is adopted instead of a second
  one being started on the same ports. The state names the proxy that holds
  the ports of the machine: an instance that had to take the fallback ports
  does not overwrite it.
- The proxy starts as soon as the setup of the machine is complete: after a
  `flow_setup` and after the wizard, without a reload of the plugin. The
  wizard starts it in a process of its own, because the wizard is a program
  of its own.
- While the setup of the machine is incomplete, the proxy does not start and
  the reason is reported.
- The tool `flow_preview` reports the proxy that really runs, with the ports
  it really uses and the reason when a port could not be bound. The status
  asks the ports of the machine which one answers, so it never says that the
  proxy does not run while the proxy answers.

### The auth

When a password is configured, every host of the proxy asks for it with Basic
Auth. The password comes from `setup.proxyPassword` of the machine or from
the environment variable `FLOW_PROXY_PASSWORD`, never from a repository. The
auth is off when there is no password.

The host `ca.<domain>` is the one exception: it is open and asks for no
password, because a browser that does not trust the certificate of the
machine yet cannot answer a password prompt. The password of the proxy
protects the previews and the web UI of OpenCode, and not the certificate of
the machine. Every other host keeps its protection, and a wrong password
still gets the answer that a password is needed.

### The WebSocket upgrades

The proxy passes the WebSocket upgrades through to the preview server of the
route. An upgrade carries the origin of the page that opens the socket, and
the proxy compares that origin with the host of the route.

- An upgrade from another origin is refused with the status 403 and with an
  answer that says what happened. A page of another site must not be able to
  open a socket to a preview of the machine.
- An upgrade without an `Origin` header is allowed. A client that sends no
  origin is not a browser, and a browser always sends the origin of the page
  that opens the socket.

The password of the proxy cannot be enforced on a WebSocket handshake in a
browser, because the browser sends no `Authorization` header there. The
protection of a preview comes from the page and from the same origin policy.

The upgrade of the web UI of OpenCode keeps the credentials of the web UI:
the proxy asks for the user name and the password before it forwards it.

### The web UI of OpenCode

The web UI of OpenCode is a service of the machine and not a preview: there
is no container, no image and no build, and it is not in the registry of the
previews. The proxy serves it under `opencode.<domain>` and forwards it to
the web server of the machine, which listens on `10.10.10.27:9999` by
default. The address and the port are the settings `webUiAddress` and
`webUiPort` of the machine.

The wizard asks about the web UI only when there is one. When no web
server of the machine answers, it asks whether the web UI should be started
and on which port; when there is a web server, it does not ask that. Then it
asks whether the web UI should be served under `opencode.<domain>`, and for
the user name and the password when the answer is yes:

```text
The web UI of OpenCode does not answer on this machine. Should it be started? [y/N]: y
The port of the web server of the machine (for example 9999) [9999]:
The web UI of OpenCode should be served under opencode.local.test [y/N]: y
The user name of the web UI of OpenCode [opencode]:
The password of the web UI of OpenCode (an empty answer keeps the password that is there):
```

- A web UI that is not there and that the human does not want started changes
  nothing on the machine: no setting is written and no setting is taken away.
- The password is asked with a hidden input, and an empty answer keeps the
  password that is there.
- The hidden input shows one star per character of the secret. A backspace
  removes one star, a paste of many characters shows one star per character,
  and no control character of the terminal ever adds a star. The secret
  itself never appears in the output.
- The host, the user name and the password go into the `setup` section of
  the configuration of the machine. The file keeps the mode 0600 as soon as
  it holds a password.
- The answer is no: the settings of the web UI are taken away from the
  configuration of the machine and the route is gone.
- The proxy asks for the user name and the password with Basic Auth before
  it forwards anything, and it compares the answer in constant time, like
  the password of the proxy.
- The password of the web UI is a secret of its own. It is not the password
  of the proxy, and it is not the password of the web server of the machine.
  A machine with a password on the proxy and a password on the web UI asks
  twice: once for the proxy and once for the web UI.

The web server of the machine has a password of its own: the key
`OPENCODE_PASSWORD` of `/etc/opencode/web.env`, the file that the systemd
unit of the web server loads.

- The proxy replaces the `Authorization` header of the browser with the
  credentials of the web server when it can read that file, so that the
  browser is asked once and not twice.
- When the file cannot be read, the header of the browser goes through
  unchanged, and the web server asks the browser for its own login.
- The report of the wizard and the status of the machine say which of the
  two it is.

The certificate of the machine covers the host: the leaf certificate holds
`opencode.<domain>`, and the wildcard `*.<domain>` covers it as well. The
browser of the machine trusts it like every other host of the machine.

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

## GitHub

The machine can work with GitHub. The wizard asks for a token and for the
organization it belongs to, and it stores the token in the format of the
GitHub CLI, outside of every repository and outside of the projects.

### The token of the machine

```yaml
github.com:
    users:
        my-user:
            oauth_token: <token>
    organizations:
        my-org:
            oauth_token: <token>
```

- The token belongs to the organization when the wizard asks for one, and to
  the account of the person otherwise. The organization is optional.
- Without an account and without an organization in the settings of the
  machine, the plugin takes the first entry of the file.
- The file is `~/.config/gh/hosts.yml`. It keeps the mode 0600 and its
  folder keeps the mode 0700.
- The entries of other accounts stay untouched. The plugin parses the file
  line by line, writes only its own entry and never rewrites what it does
  not understand.
- An empty answer keeps the token that is there.
- The format of the token is not assumed: a classic token, a fine-grained
  token, a token of an app and a token of an organization are all accepted.

The token never appears in a command line, in a log, in a report or in a
prompt:

| Where the token goes | How |
| --- | --- |
| git | `GIT_ASKPASS`, with a helper that reads the secret file of the machine. Git never asks the terminal for it |
| the API of GitHub | `curl --netrc-file`, with a file that only the machine can read |

The wizard checks the token against the API of GitHub and reports the
account or the organization with its permissions, without the token itself.
A token that does not work is reported as such, and the machine keeps
working without it.

The token of GitHub and the password of the proxy are two secrets of their
own. Neither is part of the other, and neither comes into the configuration
of the machine: the token lives in the file of the GitHub CLI, the password
in `setup.proxyPassword`. The password of the web UI of OpenCode is a third
secret of its own, in `setup.webUiPassword`.

### The tool of GitHub

| Call | What it does |
| --- | --- |
| `flow_github` with `action: "status"` | whether there is a token, which account or organization it belongs to, what the remote of the project is and whether the local branch is behind the remote |
| `flow_github` with `action: "clone"`, `repository`, `name` | clones the repository into the folder of the projects, named after the repository unless another name is given |
| `flow_github` with `action: "create"`, `name`, `description`, `organization`, `public` | creates the repository on GitHub, creates the folder of the project, initializes git, writes the flow configuration, the project instructions and the conventions of the project, and makes the first commit |
| `flow_github` with `action: "push"`, `branch` | pushes the branch of the project to its remote |
| `flow_github` with `action: "sync"` | fetches the remote and fast-forwards the branch of the project, when the working tree is clean |

A new repository is private, unless the human asks for a public one.

### The push after the merge

The push of the merge is the only automatic action on a remote. It happens
only when the reviewer approved the change, the merge landed on the base
branch and the project has a remote. Every other case pushes nothing and
says why: a conflict, an escalation, a missing review, no remote, no token.

The push never rewrites the history: no force, no tags, and only the base
branch of the merge.

### The sync at the start of a session

Every new session of the orchestrator looks at the remote of the project and
fetches the commits that are newer, so that the work of the human and of the
other machines is local.

- The update is a fast-forward and nothing else: no merge, no rebase, no
  rewritten history.
- A working tree with changes is left alone, and the reason is reported.
- The sync runs once per session, never in a worktree of a task, and it
  never touches the branch of a running task.
- The sync stays away while a task runs in the project: the task holds the
  checkout. A task that starts begins on the branch that the remote has.
- The sync and the push report what they did in words: which commits came
  in, which branch was pushed, and why nothing happened.

## The requirements of the package

| Requirement | What it is for |
| --- | --- |
| OpenCode 2.5 or newer | the plugin uses the V2 plugin API |
| `git` | the worktree, the commits and the merge of a flow |
| `openssl` | the certificate authority of the machine |
| `curl` | the API of GitHub |
| Docker | the previews, which run in containers |
| a runtime that understands TypeScript | the merge of the `opencode.jsonc` and the wizard: `bun`, Node 22.6 or newer, `deno`, or `npx` with `tsx` |
| the root user | the trust store of the machine and the ports 80 and 443 |
| a distribution whose trust store the wizard writes | Debian and Ubuntu, Fedora, RHEL, CentOS, Rocky, AlmaLinux, Alpine, openSUSE and macOS |

The wizard checks the requirements of the machine before it asks anything,
and it asks whether it may install every missing thing. `git`, `openssl` and
`curl` come with the package manager of the distribution, and every other tool
comes with the installation of its vendor.

The plugin has no runtime dependency. The published `@opencode-ai/plugin`
package lags behind the runtime of the binary, so the plugin imports nothing
and types its context structurally.

## Why there is no import of the plugin SDK

The published `@opencode-ai/plugin` package lags behind the runtime of the
binary, so the plugin uses no import at all and types the context
structurally. Only documented V2 APIs are used: `ctx.session`,
`ctx.worktree`, `ctx.tool`, `ctx.storage`, `ctx.permission` and `ctx.model`.
