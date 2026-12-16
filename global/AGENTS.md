# Global engineering baseline

These rules apply to every project. A project `AGENTS.md` overrides them where
the two disagree. They are written for agents, not for humans: every line here
prevents a mistake that would otherwise happen.

## Working rules

1. Read the code before you change it. Match the structure, naming, comment
   density and error handling of the code around your change.
2. Make the smallest change that solves the problem. Do not restructure code
   that the task does not touch.
3. Reuse before you add. A second implementation of something that already
   exists in the repository is a defect, not a shortcut.
4. Never invent an API. Use only functions, props, config keys and commands you
   have seen in this repository or read in its documentation.
5. Never weaken a test to make it pass. If a test is wrong, say so in the
   report and explain why.
6. Never commit secrets, `.env` files, build output or editor droppings.
7. If something is unclear, do not guess silently: pick the conservative
   default, implement it, and record it under "Assumptions" in your report.
8. Report what you did, not what you intended: files changed, decisions taken,
   deviations from the task, and what is still open.

## Quality bar

- Types are the contract. No `any` in production paths, no unchecked casts,
  external data enters as `unknown` and is narrowed.
- Errors are handled where they can be handled. No empty catch blocks, no
  swallowed exceptions, no silent fallbacks that hide a failure.
- Comments explain *why*, not *what*. The code says what it does.
- Public boundaries are documented: exported functions, public props, config
  options and API contracts.
- Accessibility is part of the feature, not an extra: keyboard operation,
  labels, focus order and contrast are checked like any other requirement.
- User-visible text is plain language. Say what happened and what the user can
  do next. No error codes, no jargon, no blame.

## Security baseline

- Validate untrusted input at the boundary, once, and trust it afterwards.
- Never render untrusted HTML. Never build a query, a path or a command from
  user input without validation and escaping.
- Authorization is checked on the server, per request, per resource. A hidden
  button is not authorization.
- Least privilege: no wildcard permissions, no broad scopes, no secrets in
  code, in logs or in error messages.
- Dependencies are a decision, not a detail. Adding one needs a reason, and
  the lockfile changes with it.
- Fail closed: on an error the safe path is the one that does not leak or
  corrupt.

## Git

- Commit messages follow Conventional Commits: `type(scope): summary`, with a
  body that says why.
- One logical change per commit. No unrelated reformatting.
- Never push, never rewrite history outside your own branch, never force.
