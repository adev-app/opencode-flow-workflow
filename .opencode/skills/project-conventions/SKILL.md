---
name: Project Conventions
description: The specifics of this repository - where things live, which commands verify a change, what the design line means here. Load together with the global standards skills when you work in this project.
metadata:
  opencode/autoinvoke: true
---

# Project Conventions

What is specific to this repository. The global standards skills
(`secure-coding`, `ux-heuristics`, `accessibility`, `react-standards`,
`shadcn-conventions`, `shadcn`) hold the general rules; this file holds the
local truth.

## Where things live

```text
The folders of this project:

```text
tests/
```
```

- A feature is reached only through `src/features/<feature>/index.ts`. Deep imports into another feature are a lint error, not a style question.
- `src/shared` never imports from `src/features`.
- Generated code is regenerated, never edited by hand.

## The commands that verify a change

```bash
npm run typecheck     # the type check
npm test               # the whole test command
npm run test:unit # the unit tests
npm run test:e2e # the e2e tests
npm run test:integration # the integration tests
npm run test:system # the system tests
node scripts/check-design.mjs # the design gate
```

The flow runs the tests of the project in their categories first and then the
checks from `.opencode/flow.json`. All of them are blocking. A change that
does not pass them is not merged.

## The preview of this project

The pipeline builds this project in a container and serves it under its own
hostname. The tests and the checks run with these variables in the
environment:

- `FLOW_DEV_URL` — the URL of the preview of the worktree
- `FLOW_DEV_HOST` — the hostname of the preview
- `FLOW_PROXY_CA` — the certificate of the machine
- `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE` — the certificate of the machine

The e2e, unit, integration and system tests of this project run against the
preview: they use `FLOW_DEV_URL` and they trust the certificate of the
machine. A test that needs the application reads the URL of the preview from
`FLOW_DEV_URL` and never builds a URL of its own.

A test that starts a server of its own does not test the preview.

## The environment of the preview

The container of the preview runs with the variables of `preview.env` in
`.opencode/flow.json`. A value is a literal of the configuration of the
project, or `${NAME}` for a variable of the environment of the machine.

This project has no variable for the preview yet. They live in `preview.env` of `.opencode/flow.json`.

A secret belongs in the environment of the machine and not in the repository.
The values never enter a report, a log or a prompt: only their names do.

## The categories of the tests

- `unit` — `npm run test:unit`
- `e2e` — `npm run test:e2e`
- `integration` — `npm run test:integration`
- `system` — `npm run test:system`

The machine requires the categories unit, e2e, integration and system. The categories that this project does not have are built by the implementer.

A category that the machine requires and that this project does not have is
built, with a test that checks the behaviour of the project. A test that is
empty, that is skipped silently or that only checks that the process starts
does not count. When a category cannot be built, the report of the implementer
says so with the reason.

A task of this project names no test command in its spec. The four categories
above then run against the preview of the worktree. A test command in the spec
replaces them with a single one, and the three categories that need the
preview do not run at all.

## The design line

- The components of this repository are the design system. If a component for the function exists, extend it. Never write a second one.
- Only the tokens of the project, never a raw colour and never a palette utility.
- Every view has a loading, an empty and an error state.
- Run `node scripts/check-design.mjs` before you commit. It is part of the gate of the flow.

## The gate that catches the rest

`scripts/check-design.mjs` is the mechanical part of the design line. It
reports:

- a Tailwind palette utility or a raw colour in a class name
- an arbitrary radius instead of the radius scale
- a component in the ui folder without `data-slot`
- a component with variants that does not export them
- an import of a component that does not exist
- the same component in two places

Inside a flow the gate only looks at the files that changed. The reviewer
covers what a script cannot: whether the existing component was extended
instead of duplicated, and whether the interface follows the heuristics.
