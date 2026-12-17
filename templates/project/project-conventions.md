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
{{STRUCTURE}}
```

{{BOUNDARIES}}

## The commands that verify a change

```bash
{{COMMANDS}}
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

{{DESIGN}}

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
