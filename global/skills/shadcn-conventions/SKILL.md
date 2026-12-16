---
name: shadcn/ui Conventions
description: How to build with the shadcn/ui components - project config, composition rules, design tokens, reuse before markup, registry discipline. Load before changing anything in the interface of a shadcn project.
metadata:
  opencode/autoinvoke: true
---

# shadcn/ui Conventions

shadcn/ui is not a library you import; it is source code you own. The
components live in your repository, in `components/ui`, and the rules of the
design system are the rules of those files.

**The official `shadcn` skill** (installed globally) holds the CLI reference,
the registry rules and the component documentation. It injects the project
context with `shadcn info --json` — OpenCode does not run that command for
you, so run it yourself before you write a component. This skill holds the
strict rules of the design line that the reviewer checks.

**Verified against:** the shadcn/ui documentation (components, theming, CLI,
registry), the official shadcn skill, and the React component conventions
shipped with shadcn (review date October 2026).

## Load this skill when

- the change touches a component in `components/ui`, a screen, a form or a
  theme token
- the change adds a component, a variant or a token
- you review an interface of a shadcn project

## Before you write anything

1. **Read `components.json`.** It names the base library (`radix`, `base`,
   `aria`), the style, the aliases (`ui`, `components`, `lib`, `hooks`,
   `utils`), the icon library and the stylesheet that holds the tokens.
2. **Run `shadcn info --json`** with the package runner of the project
   (`npx shadcn@latest info --json`, `pnpm dlx shadcn@latest info --json`). It
   prints the resolved configuration and the list of installed components.
   Never import a component that was not added.
3. **Open the component file before you use it.** Its props, its parts and its
   variants are what that file says, including the local changes of this
   project.
4. **List the `ui` folder.** Do not add a component twice, and do not write a
   second version of a component that is already there.

## Composition rules

- A component is built from **parts, not from props**. `Card` with
  `CardHeader` (`CardTitle`, `CardDescription`, `CardAction`), `CardContent`
  and `CardFooter`, each exported separately.
- Put `data-slot="<name>"` on the root element of every part, and mirror the
  variants as `data-variant` and `data-size`. Style a part relative to its
  relatives with `data-slot` selectors and named groups (`group/card`).
- Define the variants with `cva` and **export them**, so that a link or
  another element can reuse the look (`buttonVariants`). Where the project uses
  `tailwind-variants`, use `tv` the same way.
- Merge the class name with `cn()` from `lib/utils` and merge it **last**, so
  that a caller can override.
- Take the props of the underlying element (`ComponentProps<"div">`) and
  accept `ref` as an ordinary prop. React 19 needs no `forwardRef`.
- With `"rsc": true` in `components.json`, an interactive component needs
  `"use client"` at the top of the file.

## Design tokens

- Use the semantic tokens, never raw values: `bg-background`, `text-foreground`,
  `bg-card`, `text-card-foreground`, `text-muted-foreground`, `bg-primary`,
  `text-primary-foreground`, `border-border`, `ring-ring`, `bg-accent`,
  `text-destructive`, `bg-secondary`, `text-popover-foreground`.
- Never write a hex value, an `rgb()` or a palette utility (`zinc-950`,
  `red-500`) in a class name. The palette is not part of the design system.
- The radius comes from the scale: `rounded-sm`, `rounded-md`, `rounded-lg`,
  `rounded-xl`, `rounded-2xl`, `rounded-3xl`, `rounded-4xl`. They are derived
  from `--radius`. Never `rounded-[7px]`.
- A new token is defined in `:root` **and** in `.dark`, and then exposed to
  Tailwind in `@theme inline` as `--color-<name>`.
- Dark mode works because the same token names are overridden. A component that
  hard-codes a colour breaks dark mode.

## Reuse before markup

Before you write any element, check whether a component already does this job:

| Instead of | Use |
| --- | --- |
| A div with a click handler | `Button` |
| A styled `<select>` | `Select`, `Native Select` |
| A hand-rolled input with a label | `Input`, `Textarea`, `Field`, `FieldGroup` |
| A plain input with add-ons | `InputGroup` |
| A `div` for a callout | `Alert` |
| An empty box | `Empty` |
| A loading spinner in place of content | `Skeleton`, `Spinner` |
| A label pill | `Badge` |
| A manual gap | `Separator` |
| `window.confirm` | `AlertDialog` |
| A page-level overlay | `Dialog`, `Sheet`, `Drawer` |
| A set of checkboxes or radios | `ToggleGroup`, `Checkbox`, `RadioGroup` |
| A keyboard shortcut hint | `Kbd` |
| A list row | `Item` |
| A menu | `DropdownMenu`, `ContextMenu`, `Command` |

## Adding and updating components

- Add with the CLI: `npx shadcn@latest add button card dialog`. Use the
  package manager of the project (`pnpm dlx`, `bunx`).
- Update an existing component with `add --dry-run` and `--diff` first, then
  merge by hand. **Never `--overwrite` without asking.**
- A component from another registry is namespaced (`@acme/button`). When the
  human did not name a registry, ask; never guess one.
- After adding a component from a third-party registry, read every new file:
  rewrite the imports to the project aliases, use the icon library of the
  project, and fix the missing parts.
- After adding or changing a component, the story or the test of it follows in
  the same change.

## Before you commit

- [ ] `components.json` was read, and `shadcn info --json` confirms the
      component exists.
- [ ] An existing component was extended, not copied.
- [ ] `data-slot` on every part, variants via `cva` and exported, `cn()` last.
- [ ] Only semantic tokens, only the radius scale, no hard-coded colour.
- [ ] The dark mode of the new element works.
- [ ] The component has the states the project uses: loading, empty, error.
- [ ] The icon library of the project is used.

## Sources

- shadcn/ui — https://ui.shadcn.com/docs
- Theming and tokens — https://ui.shadcn.com/docs/theming
- components.json — https://ui.shadcn.com/docs/components-json
- Registry — https://ui.shadcn.com/docs/registry
- Official skill — https://ui.shadcn.com/docs/skills
