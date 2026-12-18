# The flow workflow for OpenCode

A reusable multi agent workflow for OpenCode. The chat with the human is the
**orchestrator**: it sharpens the task with them, waits for the approval and
then starts a deterministic pipeline.

```text
User ──chat──► orchestrator ──flow_start──► plugin "flow"
                                              │
   worktree (flow/<slug>) ◄────────────────────┤
   implementer session   ◄────────────────────┤
   test categories       ──fail──► the same implementer session
   project checks        ──fail──► the same implementer session
   reviewer session      ──changes──► the same implementer session
                        ──approved──► merge into the base branch
```

Everything that the pipeline needs lives in this repository. It does not
depend on any other project.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/adev-app/opencode-flow-workflow/main/install.sh | bash
```

That one command installs the machine completely. It

- downloads the package itself when it runs from a pipe: it clones the
  repository into a temporary folder when the machine has git, and it
  downloads an archive over HTTPS when it has not. It installs the package
  from there and removes the folder afterwards,
- installs the plugin with its tests, merges the `opencode.jsonc` without
  losing the keys that are already there, and installs the official shadcn
  skill when it is missing,
- asks for the settings of the machine — the local domain, the DNS server,
  the folder of the projects, the ports of the proxy and the token of
  GitHub — and it remembers them,
- takes the dependencies with it: the npm dependencies of the installed
  copy, the browsers of the e2e tests in the cache of the machine
  (`~/.cache/ms-playwright`) and their system libraries.

It needs the **root user** for the trust store of the machine and for the
ports 80 and 443. Every step that needs the root user says so and names the
step.

The repository that the script downloads is a constant of the script. The
environment variable `FLOW_REPOSITORY_URL` changes it. The archive of the
same repository comes with it, and the environment variable
`FLOW_ARCHIVE_URL` changes that one.

A machine without git is a machine that installs: the package comes from the
archive, and the wizard asks for the tools that are missing — git, openssl and
curl — before it asks anything else. When the package cannot be fetched at
all, the installer stops with a plain message that names git and the command
of the distribution:

```text
The package of the flow workflow could not be downloaded.
This machine has no git, and the package could not be fetched.
Install git with the package manager of your distribution, and run this command again:
  apt install git
```

The plugin is a program of TypeScript, so the machine needs a runtime for it:
`bun`, Node 22.6 or newer, `deno`, or `npx` with `tsx`. The installer finds
that runtime before it needs one, and it runs the merge of the `opencode.jsonc`
and the wizard with it. A machine with `bun` merges the configuration with
`bun`, and a machine with `deno` merges it with `deno`.

A machine without a runtime is asked whether it may install Node with the
official script of Node. The question comes from the terminal, like the
question of the token of GitHub:

```text
This machine has no runtime for the TypeScript of the plugin:
bun, node 22.6 or newer, deno, or npx with tsx.
May Node be installed with the official script of Node? y
  the official script of Node is running, it takes a moment.
  Node was installed.
```

The official script of Node installs into `/usr/local`, so it needs the root
user. The installer never calls `sudo`: a machine that is not the root user
gets the reason and the command of the human. A no — and a machine without a
terminal to ask — stops the installation with a plain message:

```text
The flow workflow needs a runtime for the TypeScript of the plugin.
Without one the configuration of OpenCode cannot be merged and the guided setup cannot run.
Install Node with the official script of Node, and run this command again:
  curl -fsSL https://nodejs.org/install.sh | bash -s -- --lts
```

The environment variable `FLOW_INSTALL_NODE` gives the answer of the machine:
`yes` or `no`. It wins over the terminal, so a machine that nobody watches
can install the package on its own.

The installed plugin is a package of its own: it keeps its `package.json`
and its tests, so `npm install && npm test` runs the tests of the plugin in
`~/.config/opencode/plugins/flow`.

A checkout of the repository installs the package without the questions:

```bash
git clone <this repository> flow
bash flow/install.sh
bash flow/install.sh --wizard   # and set the machine up, with questions
```

| Option | What it does |
| --- | --- |
| `bash install.sh` | into `~/.config/opencode` |
| `bash install.sh /path/to/config` | into another configuration directory |
| `bash install.sh --force` | overwrite the files that are there |
| `bash install.sh --with-shadcn` | install the official shadcn skill again |
| `bash install.sh --without-shadcn` | skip the official shadcn skill |
| `bash install.sh --wizard` | also set the machine up, with questions |
| `bash install.sh --no-wizard` | install the package without the questions |

The install is idempotent: a second run keeps every file that is already
there.

## The machine

A machine needs three settings before a flow can run: the local domain, the
IP of the local DNS server and the folder that holds the projects. The
wizard asks for them and for the optional ones:

```bash
bash install.sh --wizard
```

Before the first question, the wizard checks what the machine needs: `git`,
`openssl`, `curl`, Docker, a runtime that understands TypeScript and the root
user. Every missing thing is named in plain language with the command that
installs it, and every missing thing gets a question of its own:

```text
The wizard checks what the machine needs before it asks anything:
  - Docker is missing. Without it the previews of the machine cannot be built. The wizard can install it with: curl -fsSL https://get.docker.com -o /tmp/get-docker.sh && sh /tmp/get-docker.sh.
May Docker be installed with the official installation of Docker? [y/N]: y
```

`git`, `openssl` and `curl` come with the package manager of the
distribution, and each of them gets a question of its own:

```text
May git be installed? [y/N]: y
May openssl be installed? [y/N]: y
May curl be installed? [y/N]: y
```

A yes runs the command of the package manager of the distribution, with the
rights of the wizard: it never calls `sudo`, and the machine never waits for a
password. The command of the family waits for no answer either, so that the
installation goes to the end:

| Distribution | The command of the wizard |
| --- | --- |
| Debian, Ubuntu | `apt-get update && apt-get install -y git` |
| Fedora, RHEL, CentOS, Rocky, AlmaLinux | `dnf install -y git` |
| Alpine | `apk add --no-cache git` |
| openSUSE | `zypper --non-interactive install git` |
| Arch | `pacman -S --noconfirm git` |

The wizard reports the result: what was installed, or what failed and why. A
machine whose distribution the wizard does not know has no package manager to
run, and the report names the command of the human instead.

Docker, Node and OpenCode keep the installation of their vendor: the official
installation of Docker, the official script of Node and the official installer
of OpenCode. A no leaves the machine as it is, and the wizard says what it
cannot do without the thing. The root user cannot be installed at all: it gets
a question all the same, and the wizard says what it cannot do without it. The
answers are remembered in the state directory of the machine, so a second run
does not ask again.

Then the wizard asks about the three levels of the installation. Every level
gets a question of its own, and every answer is remembered:

```text
May the npm dependencies of the plugin be installed? [y/N]: y
May the browsers of the e2e tests be installed? [y/N]: y
May the system libraries of the browsers be installed? [y/N]: y
```

| Level | What it does | The command |
| --- | --- | --- |
| the npm dependencies of the plugin | `npm ci` in the installed copy, so that it runs its own tests | `npm ci` |
| the browsers of the e2e tests | Chromium, the headless shell and ffmpeg, in the cache of the machine (`~/.cache/ms-playwright`), so that every project of the machine finds them | `npx playwright install chromium` |
| the system libraries of the browsers | the libraries that the browser needs to start | `npx playwright install --with-deps chromium` |

The browsers are installed globally, in the cache of the machine, and not in
a folder of a project. The system libraries come with the command of the
vendor: the wizard runs that command for the level and never a package
manager of the distribution itself. The command needs the root user, and the
wizard says so and names the step when the machine does not have it.

Then the wizard asks the questions of the setup:

```text
The local domain of the machine (for example local.test): local.test
The wizard found the DNS server 10.10.10.11 in the resolver of the machine. Is it the right one? [y/N]: y
The folder that holds the projects of the machine (for example /home/you/projects): /home/you/projects
The port of the HTTPS proxy (for example 443) [443]:
The port of the HTTP proxy (for example 80) [80]:
The password of the proxy (an empty answer means no password):
The web UI of OpenCode should be served under opencode.local.test [y/N]: y
The user name of the web UI of OpenCode [opencode]:
The password of the web UI of OpenCode (an empty answer keeps the password that is there):
```

Every answer is checked before it is used, and an answer that is not
accepted is asked again with the reason. The wizard proposes the DNS server
that it found in the resolver of the machine, but it never writes a value
that the human did not confirm: an empty answer changes nothing, and only a
confirmation or another address is stored.

The answers go into `~/.config/opencode/flow.json` under `setup`, merged
field by field: a key that is already there is never overwritten, and a setup
that runs a second time with the same answers changes nothing.

The wizard also creates the certificate authority of the machine, puts its
certificate into the trust store of the machine (when the root user may do
it), and makes sure that Docker is installed and running.

## GitHub

The machine can work with GitHub. The wizard asks for a token and for the
organization it belongs to:

```text
The GitHub token (an empty answer keeps the token that is there):
The GitHub organization that the token belongs to (an empty answer means the account of the person):
```

The token is asked with a hidden input, and it goes into the file of the
GitHub CLI, outside of every repository and outside of the projects:

```yaml
github.com:
    users:
        my-user:
            oauth_token: <token>
    organizations:
        my-org:
            oauth_token: <token>
```

The token belongs to the organization when the wizard asks for one, and to the
account of the person otherwise. The file keeps the mode 0600 and its folder
keeps the mode 0700. The entries of other accounts stay untouched: the
plugin writes its own entry and never rewrites what it does not understand.

The token never appears in a command line, in a log, in a report or in a
prompt. Git gets it through `GIT_ASKPASS`, with a helper that reads it from
the secret file of the machine. The API of GitHub gets it through
`curl --netrc-file`, with a file that only the machine can read.

The wizard checks the token against the API of GitHub and reports the account
or the organization with its permissions, without the token itself. A token
that does not work is reported as such, and the machine keeps working without
it. The format of the token is not assumed: a classic token, a fine-grained
token, a token of an app and a token of an organization are all accepted.

The token of GitHub and the password of the proxy are two secrets of their
own. Neither is part of the other. The password of the web UI of OpenCode
is a third one.

### The tool of GitHub

The tool `flow_github` works with GitHub from the chat:

| Action | What it does |
| --- | --- |
| `status` | whether there is a token, which account or organization it belongs to, what the remote of the project is and whether the local branch is behind the remote |
| `clone` | clones a repository into the folder of the projects, named after the repository unless another name is given |
| `create` | creates a repository on GitHub, creates the folder of the project, initializes git, writes the flow configuration, the project instructions and the conventions of the project, and makes the first commit |
| `push` | pushes the branch of the project to its remote |
| `sync` | fetches the remote and fast-forwards the branch of the project, when the working tree is clean |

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

The update is a fast-forward and nothing else: no merge, no rebase, no
rewritten history. A working tree with changes is left alone, and the reason
is reported. The sync runs once per session, never in a worktree of a task,
and it never touches the branch of a running task. It stays away while a
task runs in the project: the task holds the checkout.

## The previews

The plugin runs a reverse proxy inside the server of OpenCode. Every project
of the machine gets its own hostname:

| Host | What it serves |
| --- | --- |
| `https://my-app.local.test` | the production preview of `my-app` |
| `https://my-app.dev.local.test` | the development preview of `my-app` |
| `https://ca.local.test` | the page that says how to install the certificate of the machine |
| `https://opencode.local.test` | the web UI of OpenCode, when the machine serves it |

The TLS comes from the certificate authority of the machine, so a browser of
the machine trusts the previews without a warning. The routes live in the
state directory of the machine, outside of every repository.

### The page of the certificate

The host `ca.<domain>` shows how to install the certificate of the machine
on every device and in every browser: the iPhone and the iPad, Android,
Linux, Windows, macOS, Chrome, Firefox, Safari and Edge. The instructions
are plain text, with the commands in code blocks, and nothing of the
outside is on the page.

The certificate itself stays at the direct path `ca.<domain>/ca.crt`:

```bash
curl -o flow-local-ca.crt http://ca.local.test/ca.crt
```

The page works over plain HTTP and over HTTPS, because a browser has to be
able to read it before it trusts the certificate.

The host `ca.<domain>` is the only host of the proxy that is open: it asks
for no password. A browser that does not trust the certificate of the
machine yet cannot answer a password prompt, and it has to be able to
download the certificate before it trusts it. The host serves nothing but
the certificate and its instructions. The password of the proxy keeps
protecting the previews and the web UI of OpenCode.

### The preview runtime

The plugin builds a project in a container and serves the build:

- the image comes from the project: its own Dockerfile when it has one, a
  generated one from the detected stack when it has none
- the dependencies are installed with the lockfile of the project
- the build runs inside the image
- the server of the container listens on a port of the machine that the
  proxy forwards to

The stack is detected when the image is built, from the folder that is
built: the development preview from the worktree of the task, the production
preview from the checkout of the machine. A project that starts empty is
therefore detected from the code that the implementer has written: a project
with a start script is a Node server, and not a static build.

The stack is one of Next.js, Vite, Nuxt, Astro, a static build or a Node
server, and the project may say how it is built in `.opencode/flow.json`:

```jsonc
"preview": {
  "stack": "next",
  "buildCommand": "npm run build",
  "startCommand": "npm run start",
  "port": 3000,
  "readyPath": "/",
  "timeoutMs": 300000
}
```

The build context never carries a build output of the host: the folders a
build writes into (`dist`, `build`, `out`) are created empty in the image
before the build runs. A stale build of the host is never served instead of
the build of the image.

A preview is registered only when it is ready: the plugin waits until the
readiness path answers with a status from 200 to 399 and only then writes the
route. A preview that answers with 404 or with an error is not ready, and the
report names the status and the output of its container. A preview that does
not become ready never blocks the flow.

A project without a web app gets no preview: a project without a build
script, without a start script and without an output folder has nothing to
serve. The plugin builds neither an image nor a container for it, and it says
so in words.

Every build of a preview gets an image of its own, with a tag of its own.
The images of the previews do not stay behind:

- the image of the previous preview of a project goes with it, when the next
  preview of the same project and the same kind is built. The image comes
  from the record of the preview, and not from a guess about its name.
- the image of a preview goes with the preview, when the flow ends. It stays
  when another preview of the machine still uses it.
- the images of the previews that no preview uses any more are removed with
  the next build, so that the disk of the machine does not fill up over the
  weeks. The images of the other things of the machine are never touched.

Every preview has a record in the state directory of the machine: the name of
its container, the name of its image, its port and its host. A record whose
container does not exist any more is the record of a preview that is gone: it
goes with the image that it names, so that nothing keeps the image of a
preview that died long ago. A record whose container is still there stays, and
so does its image. The sweep runs when the next preview is built and when the
machine cleans up, so that a preview that died without leaving a record does
not keep its image for ever.

The development preview and its container go when the flow ends. The
production preview stays and is replaced by the next flow of the project,
with its old container removed.

### The WebSocket of a preview

The proxy passes the WebSocket upgrades through, and it checks the origin of
the request against the host of the route: an upgrade that comes from a page
of another site is refused with a clear answer, because a page of another
site must not be able to open a socket to a preview of the machine. An
upgrade without an `Origin` header is allowed: a client that sends none is
not a browser.

The password of the proxy cannot be enforced on a WebSocket handshake in a
browser, because the browser sends no `Authorization` header there. The
protection of a preview comes from the page and from the same origin policy.

### The web UI of OpenCode

The web UI of OpenCode is a service of the machine and not a preview: there
is no container, no image and no build, and it is not in the registry of the
previews. The proxy of the machine serves it under `opencode.<domain>` and
forwards it to the web server of the machine, which listens on
`10.10.10.27:9999` by default. The address and the port are settings of the
machine.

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

A web UI that is not there and that the human does not want started changes
nothing on the machine: no setting is written and no setting is taken away.

The password is asked with a hidden input, and it goes into the `setup`
section of the configuration of the machine, next to the password of the
proxy. The file of the machine keeps the mode 0600 as soon as it holds a
password.

The hidden input shows one star per character of the secret: a backspace
removes one star, a paste of many characters shows one star per character,
and no control character of the terminal ever adds a star. The secret itself
never appears in the output.

The proxy asks for the user name and the password with Basic Auth before it
forwards anything, and it compares the answer in constant time, like the
password of the proxy. The password of the web UI is a secret of its own: it
is not the password of the proxy and not the password of the web server of
the machine. A machine with a password on the proxy and a password on the
web UI asks twice: once for the proxy and once for the web UI.

The web server of the machine has a password of its own: the key
`OPENCODE_PASSWORD` of `/etc/opencode/web.env`. The proxy replaces the
`Authorization` header of the browser with the credentials of the web server
when it can read them, so that the browser is asked once and not twice. When
the file cannot be read, the header of the browser goes through unchanged and
the web server asks the browser for its own login. The report of the wizard
and the status of the machine say which of the two it is.

The certificate of the machine covers the host: the browser of the machine
trusts `opencode.<domain>` like every other host of the machine.

The answer is no when the human does not want the web UI there: the settings
of the web UI are taken away from the configuration of the machine, and the
route is gone.

### The tests of a project

The tests of a project run in their categories: unit, e2e, integration and
system. The configuration of the project holds the named test commands:

```jsonc
"test": {
  "command": "npm test",
  "categories": [
    { "name": "unit", "command": "npm run test:unit" },
    { "name": "e2e", "command": "npm run test:e2e" }
  ]
}
```

Every category runs, in the order of the configuration, and every category
blocks the flow. The report of the flow names every category with its result,
and the fix loop gets the output of the category that failed.

The scaffolding detects the scripts `test:unit`, `test:e2e`,
`test:integration` and `test:system` of the project and writes them into the
configuration. A project without those scripts keeps its whole test command
as the category `unit`, so a configuration that only has a `test.command`
keeps working.

The pipeline builds the worktree, starts the development preview and runs
the categories of the tests against it. The categories and the checks of
`.opencode/flow.json` run with these variables in the environment:

| Variable | What it is |
| --- | --- |
| `FLOW_DEV_URL` | the URL of the development preview |
| `FLOW_DEV_HOST` | the hostname of the development preview |
| `FLOW_PROXY_CA` | the certificate of the machine |
| `NODE_EXTRA_CA_CERTS` | the certificate of the machine |
| `SSL_CERT_FILE` | the certificate of the machine |
| `CURL_CA_BUNDLE` | the certificate of the machine |

The e2e, unit, integration and system tests of a project use `FLOW_DEV_URL`
and trust the certificate of the machine. The implementer and the reviewer
get the URL of the preview, so that the reviewer can look at the change in
the browser.

After the merge, the pipeline builds the project of the base checkout,
starts the production preview and reports its URL. A failure of the
production preview is reported, but it never blocks the merge.

## The review

The reviewer reads the report of the implementer, the diff, the test results
and the preview of the worktree, and ends its answer with one of two
verdicts:

- `<!--FLOW:VERDICT:APPROVED-->` — the change is approved and the merge
  proceeds.
- `<!--FLOW:VERDICT:CHANGES_REQUESTED-->` — the reviewer requests changes.
  The findings of the reviewer, as they are, go back to the implementer as
  the prompt of a fix round, and the reviewer reviews the answer in the same
  session.

The loop ends when the reviewer approves, or it escalates when the limit of
the review rounds is reached. An answer without a verdict marker is asked
again once, naming both markers; when the reviewer still writes no verdict,
the flow escalates.

## The rules of the tests

The categories of the tests are a **rule of the machine** and not a wish of a
project. The configuration of the machine holds the categories that every
project of the machine has:

```jsonc
// ~/.config/opencode/flow.json
"setup": {
  "requiredTestCategories": ["unit", "e2e", "integration", "system"]
}
```

The wizard shows them and lets the human change them. A machine that requires
nothing at all holds an empty list, and the rule of the categories is off:
no criterion, no verdict per category and no block.

A machine that requires at least one category appends the **criterion of the
categories** to the spec of the task:

> The tests of every category that the machine requires (unit, e2e, integration, system) exist, run against the preview of the worktree (the local domain of the machine, the URL in `FLOW_DEV_URL`) and are meaningful: they check the behaviour of the project, they are not empty, they are not skipped silently and they do not only check that the process starts. The categories that the project does not have yet (integration, system) are built.

The criterion is built from the categories that the machine requires, not
from the ones the project happens to have: a required category that the
project does not have yet is named in the criterion and on the checklist of
the reviewer, and the reviewer rejects the task when it is still missing.
The criterion stands in the prompt of the implementer and on the checklist of
the reviewer, and it **blocks the merge**: a category that the reviewer
rejects goes back to the implementer, even when the reviewer approves the
change in the end.

The summary of the flow names every category with its result, the categories
that are missing and the ones that the reviewer accepted:

```text
Tests: unit: passed, e2e: passed
Test categories: unit, e2e
Required test categories: unit, e2e, integration, system
Required categories that are missing: integration, system
Categories the reviewer accepted: unit, e2e
```

### The rules of the agents

The three roles carry the rule of the categories:

| Role | What it does with the categories |
| --- | --- |
| `orchestrator` | Puts the categories of the tests into the spec of the task. A change whose categories do not run against the preview is not accepted |
| `implementer` | Runs the tests against the preview of the worktree (`FLOW_DEV_URL`), and not against a server that the project brings itself. A category that is missing is built, with a test that checks the behaviour of the project. When that is impossible, the report says so with the reason |
| `reviewer` | Checks every required category: that it exists, that it runs against the preview, and that its test checks the behaviour of the project (it is not empty, it is not skipped silently, it does not only check that the process starts). It names every category with its result |

## The migration of a project

A project that comes from outside has no `.opencode/flow.json`, and its tests
do not know the preview of the worktree. The tool `flow_prepare` brings it to
that shape in one guided step:

```text
flow_prepare
```

It reads the project — its package manager, its scripts, the folders of its
tests, its frameworks, its Dockerfile and its compose file — and writes the
configuration of the flow into it:

- the **categories of the tests** from the test landscape of the project
- the **checks** from the scripts that the project has
- the **override of the preview** from the stack of the project

The landscape knows the categories from the scripts, from the folders of the
tests and from the configuration files of its frameworks. A project with a
playwright configuration and an `e2e` folder has the category `e2e`, even
when it names no script for it; a generic folder without a script or a
configuration file that names it is not taken for the unit category.

The report about the e2e suite is decided by the presence of a configuration
file of the suite and not only by the category: a project whose suite lives
in a `tests/` folder with a playwright configuration is reported, even when
it names no script for it, with the file and the line that decide it and
with what the implementer has to change.

The tool never overwrites a value that the human has set, it keeps the keys
that it does not know, and it reports every change as a difference that can be
read:

```text
test.categories: (not there) → unit: "npm test", e2e: "npx playwright test"
preview.stack: (not there) → "next"
```

It also reports whether the **e2e suite of the project runs against the
preview**. A suite that brings its own server and its own base URL is named
with the file and the line that decide it, and with what the implementer has
to change:

```text
The e2e suite of the project does not run against the preview of the worktree.
  playwright.config.ts:5 decides it: baseURL: "http://localhost:3000"
  The suite starts a server of its own, so it never reaches the preview of the worktree.
  The suite has its own base URL: http://localhost:3000
  What the implementer has to change: the base URL of the suite has to be `process.env.FLOW_DEV_URL` and not `http://localhost:3000`, and the `webServer` block has to go, so that the suite runs against the preview of the worktree.
```

The rules of the preview go into **`.opencode/skills/preview/SKILL.md`**, a
file of their own. The `AGENTS.md` of the project and its conventions are
never touched.

The tool writes nothing without a confirmation of the human: the first call
reports the plan, and the second one writes it.

```text
flow_prepare: confirm true
```

### The proxy

The proxy starts with the plugin, when the machine is set up, and it starts
again as soon as the setup of the machine is complete, without a reload of
the plugin. The plugin gives back a cleanup when it is unloaded, so that a
reload never leaves a second proxy behind: the machine always has one
proxy, and it holds the ports of the machine.

The proxy of the machine starts only once per process. Before it binds
anything, it asks the ports of the machine whether the proxy already
answers there: when it does, nothing is started and the report says that
the proxy of the machine is already running. An installation that writes
many files and loads the plugin again and again therefore leaves one proxy
on the ports of the machine, and no instance on the fallback ports.

The close of the proxy ends the open connections instead of waiting for them,
so that the port of the machine is free the moment the proxy stops. A copy of
the plugin that finds the port busy waits for it and takes it over: a reload
of the plugin is not a failure of the machine.

The tool `flow_preview` shows the routes and the state of the proxy that
really runs, with the ports it really uses and the reason when a port could
not be bound. The status asks the ports of the machine which one answers, so
it never says that the proxy does not run while the proxy answers.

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

A project that comes from outside needs one guided step: the `flow_prepare`
tool reads it, detects its test landscape and writes the configuration of the
flow into it — after the human has seen the differences.

## What is in the package

```text
flow/
├── index.ts, flow.ts, config.ts, runner.ts, protocol.ts, scaffold.ts, types.ts
│   the plugin: the state machine of the pipeline
├── policy.ts          the policy of the categories of the tests
├── prepare.ts         the migration of a project that is not tailored to the plugin
├── merge-config.ts    the merge of the opencode.jsonc of the machine
├── github.ts         GitHub: the token, the API, the clone, the push, the sync
├── setup.ts, ca.ts, dns.ts, wizard.ts, wizard-cli.ts
│   the setup of the machine: the wizard, the certificate authority, Docker
├── levels.ts         the levels of the installation: the dependencies, the browsers
├── requirements.ts, distribution.ts
│   the requirements of the machine and the distribution that it runs
├── hidden.ts         the hidden input of the secrets of the wizard
├── proxy.ts, proxy-daemon.ts, routes.ts
│   the reverse proxy of the previews and the registry of the routes
├── webui.ts          the web UI of OpenCode: the route and the credentials
├── preview.ts          the runtime of the previews: the image, the container
├── preview-server.ts   the preview of the plugin: the tools and the lifecycle
├── templates/project/  the files a new project gets
├── global/             the agents, the skills, the instructions, the defaults
├── install.sh          the installer
├── tests/              the tests of the plugin
└── docs/plugin.md      the reference of the plugin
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
proxy, the password of the proxy, the host, the user name and the password
of the web UI of OpenCode, the account or the organization of GitHub
that the token belongs to, and the categories of the tests that every project
of the machine has (`requiredTestCategories`). The wizard writes them, and it
never overwrites a key that is already there. The token itself never comes
into the configuration: it lives in the file of the GitHub CLI. A file that
holds a password keeps the mode 0600.

See [docs/plugin.md](docs/plugin.md) for every key.

## Requirements

- OpenCode 2.5 or newer. The plugin uses the V2 plugin API.
- `git`. The worktree, the commits and the merge are git.
- `openssl`. The certificate authority of the machine is made with it.
- `curl`. The API of GitHub is asked with it.

  The wizard installs `git`, `openssl` and `curl` with the package manager of
  the distribution, one question at a time, when they are missing.

- Docker. The previews run in containers.
- A runtime that understands TypeScript, for the merge of the `opencode.jsonc`
  and for the wizard: `bun`, Node 22.6 or newer, `deno`, or `npx` with `tsx`.
  The installer finds it before it needs it, and it asks whether it may
  install Node with the official script of Node when the machine has none.
- The root user, for the trust store of the machine and for the ports 80 and
  443.
- A distribution whose trust store the wizard writes: Debian and Ubuntu
  (`update-ca-certificates`), Fedora, RHEL, CentOS, Rocky and AlmaLinux
  (`update-ca-trust`), Alpine and openSUSE (`update-ca-certificates`), and
  macOS (the keychain of the system). On every other distribution the wizard
  prints the exact steps of the human.
- Node.js, only for the design gate and for the tests of the plugin.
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
