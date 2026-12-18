# Project instructions

TypeScript. This package is the OpenCode plugin that runs the flow workflow.
It has no runtime dependency and no import of the OpenCode SDK: the plugin
context is typed structurally on purpose, because the published SDK lags
behind the runtime of the binary.

## Commands

```bash
npm install           # install the dev dependencies
npm test              # the unit tests (vitest)
npm run test:e2e      # the end to end tests, against the preview of the worktree
npm run test:integration
npm run test:system
npm run typecheck     # the type check (tsc --noEmit)
```

## Structure

```text
index.ts      the tools: flow_init, flow_start, flow_status, flow_cancel,
              flow_setup, flow_preview, flow_github, flow_prepare
flow.ts       the state machine of the pipeline
config.ts     the three levels of the configuration, the detection, the helpers
policy.ts     the policy of the categories of the tests
runner.ts     git and the commands
protocol.ts   the prompts of the workers and the markers
prepare.ts    the migration of a project that is not tailored to the plugin
scaffold.ts   what a new project gets
merge-config.ts the merge of the opencode.jsonc of the machine
setup.ts      the setup of the machine: the questions, the merge, Docker
ca.ts         the certificate authority of the machine and the trust store
dns.ts        the name resolution of the machine and the check of the DNS
github.ts     GitHub: the token, the API, the clone, the push, the sync
wizard.ts     the guided setup, with the questions
wizard-cli.ts the guided setup, from the command line
requirements.ts the requirements of a fresh machine and the questions of them
levels.ts     the levels of the installation: the dependencies, the browsers
distribution.ts the distribution of the machine: its packages and its trust store
hidden.ts     the hidden input of the secrets of the wizard
proxy.ts      the reverse proxy of the previews
proxy-daemon.ts the proxy of the machine, in a process of its own
preview.ts    the runtime of the previews: the stack, the image, the container
preview-server.ts the preview of the plugin: the tools and the lifecycle
routes.ts     the registry of the previews
webui.ts      the web UI of OpenCode: the route and the credentials
types.ts      the shared types
tests/        the tests of the plugin
templates/    the files that a new project gets
global/       the agents, the skills and the defaults of the machine
docs/         the reference of the plugin
install.sh    the installer
```

## Quality

- TypeScript strict, no `any` in production paths, every error is handled and
  reported. No empty catch.
- No runtime dependency. A new dependency needs a reason in the commit.
- Only documented V2 APIs of OpenCode are used.
- Public functions, the tool schemas and the configuration keys are documented.
  Comments explain why, not what.
- Commits follow Conventional Commits.

## The design line

- The plugin is the workflow: a change touches the pipeline, the tools, the
  configuration or the scaffolding, and nothing else.
- The tools are the public surface of the plugin. Their names, their
  descriptions and their input schemas are a contract.
- A new feature comes with its tests and with the documentation that the
  human reads.
- The previews of the machine are built in a container: the image comes
  from the project, the dependencies are installed with its lockfile and
  the build runs inside the image.

## Security

- Never write a secret into a log, a report or the repository.
- The state of the machine lives outside the repository, in the state
  directory of OpenCode.
- A command that comes from a configuration file or from an input is never
  run without a check.
- The private keys of the certificate authority stay in the state directory
  of the machine, with the mode 0600, and never appear in a log.
- The token of GitHub lives in the file of the GitHub CLI, outside of every
  repository. Git gets it through `GIT_ASKPASS`, the API of GitHub through
  `curl --netrc-file`, and it never appears in a command line.

## What the flow does with this repository

The pipeline runs `npm test` and then the checks from `.opencode/flow.json`
(typecheck). Every failure goes back to the implementer until it is fixed or
the limit of the rounds is reached. The checks are blocking: a change that
does not pass them is not merged.
