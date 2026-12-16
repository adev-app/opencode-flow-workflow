---
name: React and TypeScript Standards
description: TypeScript strictness, React 19 rules, module boundaries, error handling, documentation and commit conventions. Load before changing any TypeScript or React code.
metadata:
  opencode/autoinvoke: true
---

# React and TypeScript Standards

The conventions of the code an agent writes. They make the code reviewable,
the type checker useful and the boundary between the parts of the product
visible.

**Verified against:** TypeScript 5.x strict flags, ESLint flat config with
typescript-eslint type-aware rules, React 19.

## Load this skill when

- the change touches TypeScript or React code, the build configuration or a
  dependency
- the change adds a module, a component, a hook or a public function

## TypeScript

- `strict` is on, and it stays on. `strictNullChecks` and `noImplicitAny` are
  never switched off to make a build pass.
- `noUncheckedIndexedAccess` is on: `array[0]` can be `undefined`, so check it.
- `verbatimModuleSyntax` is on: type-only imports use `import type`.
- `noImplicitOverride` and `noFallthroughCasesInSwitch` are on.
- No `any` in production code. External data enters as `unknown` and is
  narrowed with a schema or a type guard.
- A cast is not a validation. `x as T` tells the compiler to stop looking.
- `unknown` for a value from the outside, a precise type inside.
- Types that describe a domain concept get a named type. An inline shape in
  three places is three types that will drift.

## React 19

- `ref` is an ordinary prop. No `forwardRef`.
- Function components only. No class components in new code.
- Hooks at the top level, unconditionally, in the same order every render.
- Effects are for synchronising with the outside world, not for deriving
  values. Derive during render.
- Every effect that subscribes, fetches or starts a timer cleans up.
- Abort in-flight work when the component unmounts or the input changes.
- No promise without `await`, and no `await` without handling the error.
- Keys in a list are stable ids, never the index.
- State that belongs in the URL belongs in the URL.

## Structure

```text
src/
  app/                 routes, layout, providers
  features/
    order/
      index.ts         the public API of the feature
      components/
      server/          data access and business rules
      schema.ts
  shared/
    ui/                design system components
    lib/               helpers without a domain
  generated/           generated types, never edited by hand
```

- A feature is reached only through its `index.ts`. Deep imports into another
  feature are forbidden and enforced by a lint rule.
- `shared` never imports from a feature.
- `server` code never ends up in a client bundle.
- Generated code is regenerated, not edited.
- The folder structure follows the domain, not the framework.

## Errors, logging and async

- A caught error is handled, rethrown with context, or turned into a typed
  result. An empty catch block is a defect.
- The user-facing message is not the exception message. Log the exception,
  show a plain sentence.
- Logs are structured and carry a correlation id. Never a secret, never a
  personal datum that is not needed.
- Long operations are cancellable. Every request has a timeout.
- No floating promise. Every promise is awaited, returned or explicitly
  handled.

## Documentation

- Public functions, exported types and public props carry a short doc comment
  that says what it does, what it expects and what it returns.
- A decision that is not obvious from the code (an architecture choice, a
  trade-off, a rejected alternative) goes into an ADR next to the code.
- Comments explain why. The code says what.
- Keep the docs next to the thing they describe, and update them in the same
  change.

## Commits

- Conventional Commits: `type(scope): summary`, body says why.
  `feat`, `fix`, `refactor`, `test`, `docs`, `build`, `chore`.
- One logical change per commit. No drive-by reformatting.
- The subject is imperative, under 72 characters, no trailing period.

## Before you commit

- [ ] The type checker passes with the strict flags on.
- [ ] No `any`, no unjustified cast, no empty catch.
- [ ] No `forwardRef`, hooks follow the rules, effects clean up.
- [ ] A new module is reachable through its public API, and the boundaries
      hold.
- [ ] Public functions and props are documented.
- [ ] The commit message follows Conventional Commits.

## Sources

- TypeScript compiler options —
  https://www.typescriptlang.org/tsconfig/
- ESLint flat configuration — https://eslint.org/docs/latest/use/configure/
- typescript-eslint type-aware rules —
  https://typescript-eslint.io/rules/
- React 19 — https://react.dev/blog/2024/12/05/react-19
