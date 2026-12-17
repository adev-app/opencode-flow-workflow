# Project instructions

TypeScript. This package is the OpenCode plugin that runs the flow workflow.
It has no runtime dependency and no import of the OpenCode SDK: the plugin
context is typed structurally on purpose, because the published SDK lags
behind the runtime of the binary.

## Commands

```bash
npm install           # install the dev dependencies
npm test              # the unit tests (vitest)
npm run typecheck     # the type check (tsc --noEmit)
```

## Structure

```text
index.ts      the tools: flow_init, flow_start, flow_status, flow_cancel
flow.ts       the state machine of the pipeline
config.ts     the three levels of the configuration, the detection, the helpers
runner.ts     git and the commands
protocol.ts   the prompts of the workers and the markers
scaffold.ts   what a new project gets
types.ts      the shared types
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

## Security

- Never write a secret into a log, a report or the repository.
- The state of the machine lives outside the repository, in the state
  directory of OpenCode.
- A command that comes from a configuration file or from an input is never
  run without a check.

## What the flow does with this repository

The pipeline runs `npm test` and then the checks from `.opencode/flow.json`
(typecheck). Every failure goes back to the implementer until it is fixed or
the limit of the rounds is reached. The checks are blocking: a change that
does not pass them is not merged.
