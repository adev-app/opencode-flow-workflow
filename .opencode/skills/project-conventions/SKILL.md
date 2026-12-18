---
name: Project Conventions
description: The specifics of this repository - the OpenCode plugin of the flow workflow. Load together with the global standards skills when you work in this project.
metadata:
  opencode/autoinvoke: true
---

# Project Conventions

What is specific to this repository. The global standards skills
(`secure-coding`, `ux-heuristics`, `accessibility`, `react-standards`,
`shadcn-conventions`) hold the general rules; this file holds the local truth.

## Where things live

```text
index.ts      the tools: flow_init, flow_start, flow_status, flow_cancel,
              flow_setup, flow_preview
flow.ts       the state machine of the pipeline
config.ts     the three levels of the configuration, the detection, the helpers
runner.ts     git and the commands
protocol.ts   the prompts of the workers and the markers
scaffold.ts   what a new project gets
setup.ts      the setup of the machine: the questions, the merge, Docker
ca.ts         the certificate authority of the machine and the trust store
wizard.ts     the guided setup, with the questions
wizard-cli.ts the guided setup, from the command line
requirements.ts the requirements of a fresh machine and the questions of them
levels.ts     the levels of the installation: the dependencies, the browsers
distribution.ts the distribution of the machine: its packages and its trust store
hidden.ts     the hidden input of the secrets of the wizard
proxy.ts      the reverse proxy of the previews
preview-server.ts the preview of the plugin: the tools and the lifecycle
routes.ts     the registry of the previews
types.ts      the shared types
tests/        the tests of the plugin
templates/    the files that a new project gets
global/       the agents, the skills and the defaults of the machine
docs/         the reference of the plugin
install.sh    the installer
```

- The plugin runs inside the OpenCode server. It imports nothing from
  `@opencode-ai/plugin` and types the context structurally in `types.ts`.
- A feature of the pipeline belongs in `flow.ts`; a tool surface belongs in
  `index.ts`; a prompt or a marker belongs in `protocol.ts`; a configuration
  key belongs in `config.ts` and `types.ts`.
- The setup of the machine belongs in `setup.ts`, its certificate in `ca.ts`,
  the levels of the installation in `levels.ts` and the proxy of the previews
  in `proxy.ts`.
- The package has no runtime dependency. The dev dependencies are the test
  runner and the type checker.

## The commands that verify a change

```bash
npm install           # install the dev dependencies
npm test              # the unit tests (vitest)
npm run test:e2e      # the end to end tests, against the preview of the worktree
npm run test:integration
npm run test:system
npm run typecheck     # the type check (tsc --noEmit)
```

The three categories that run against the preview read the URL of the preview
from `FLOW_DEV_URL` and they trust the certificate of the machine. A test
that starts a server of its own does not test the preview.

The flow runs `npm test` first and then the checks from `.opencode/flow.json`
(typecheck). All of them are blocking. A change that does not pass them is not
merged.

## The rules of this repository

- The public surface is a contract: the names of the tools, their
  descriptions and their input schemas change only with a reason.
- The configuration has three levels: the defaults of the code
  (`config.ts`), the defaults of the machine (`~/.config/opencode/flow.json`)
  and the settings of the project (`<project>/.opencode/flow.json`). The
  project wins over the machine, the machine wins over the code.
- The state of the machine lives outside the repository, in the state
  directory of OpenCode. Nothing machine specific is committed.
- The installer is idempotent: it never overwrites a file of the user, and a
  second run changes nothing.
- The prompts of the workers are part of the contract with the agents. A
  change there needs a test or a reason in the report.
