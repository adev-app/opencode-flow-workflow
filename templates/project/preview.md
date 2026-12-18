---
name: Preview
description: The rules of the preview of this project - the URL of the preview of the worktree, the variables of the tests and the categories that run against it. Load it when a test of this project has to reach the application.
metadata:
  opencode/autoinvoke: true
---

# Preview

The pipeline builds this project in a container and serves it under its own
hostname of the local domain of the machine. The tests of the project run
against that preview of the worktree, and not against a server that the
project starts itself.

## The variables of the tests

The test command of the project runs with these variables in the environment:

- `FLOW_DEV_URL` — the URL of the preview of the worktree
- `FLOW_DEV_HOST` — the hostname of the preview
- `FLOW_PROXY_CA` — the certificate of the machine
- `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE` — the certificate of the machine

## The environment of the preview

The container of the preview runs with the variables of `preview.env` in
`.opencode/flow.json`. A value is a literal of the configuration of the
project, or `${NAME}` for a variable of the environment of the machine. The
values never enter a report, a log or a prompt: only their names do.

## The categories of the tests

{{CATEGORIES}}

## The rules

- A test that needs the application reads the URL of the preview from
  `FLOW_DEV_URL` and never builds a URL of its own.
- A test that starts a server of its own does not test the preview.
- A category that the machine requires and that the project does not have is
  built, with a test that checks the behaviour of the project.
- When that is not possible, the report of the implementer says so with the
  reason.

{{E2E}}
