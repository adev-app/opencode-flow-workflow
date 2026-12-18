---
name: Accessibility
description: WCAG 2.2 AA rules for interfaces - labels, keyboard, focus, semantics, contrast, motion. Load before changing any interface, form, control, modal or error message.
metadata:
  opencode/autoinvoke: true
---

# Accessibility

The target is WCAG 2.2 level AA. Automated tools catch roughly a third of the
criteria, so a clean axe run is a floor, not a proof: the judgement part stays
with the reviewer.

**Verified against:** WCAG 2.2 (W3C Recommendation), axe-core rule sets for
WCAG 2.1/2.2 AA, Storybook accessibility testing with the a11y addon.

## Load this skill when

- the change touches a form, a control, a modal, a menu, a table or a custom
  widget
- the change adds a focus behaviour, an animation or a colour
- you review an interface

## The rules that matter most in practice

### Structure and semantics

- Use the element that does the job: `button` for an action, `a` for a
  navigation, `input` for a value, `label` for a caption. Never a `div` with a
  click handler.
- One `h1` per page, a sensible heading order, and landmarks (`main`, `nav`,
  `header`, `footer`) so the content can be navigated.
- A control has an accessible name. An icon-only button needs an
  `aria-label`; a decorative icon needs `aria-hidden`.
- A table that carries data needs a header row and a caption or an accessible
  name.

### Forms

- Every input has a `<label>` bound to it. Placeholder text is not a label.
- Help text and error text are bound with `aria-describedby`.
- On error: `aria-invalid="true"`, the message next to the field, and the focus
  moves to the first invalid field.
- Required fields are marked with `required` and `aria-required`, and the
  marking is visible, not only in the markup.
- Group related inputs with `fieldset` and `legend`.

### Keyboard and focus

- Everything that works with the mouse works with the keyboard, in a sensible
  order.
- The focus is visible at all times, with a clear focus ring. Never
  `outline: none` without a replacement.
- A modal traps the focus while it is open, closes with `Escape`, and returns
  the focus to the element that opened it.
- A menu, a dropdown and a tab list implement the arrow-key behaviour their
  pattern expects.
- No keyboard trap outside a modal.

### Motion and contrast

- Respect `prefers-reduced-motion`. No content that flashes more than three
  times per second.
- Text and its background meet the contrast minimum: 4.5:1 for normal text,
  3:1 for large text and for the boundaries of meaningful graphics.
- Never encode information in colour alone. Add an icon, a label or a pattern.

### React specifics

- The accessible name comes from the component, not from the call site. If a
  component cannot work without a label, the label is a required prop.
- A `useEffect` that moves the focus must clean up and must not fight the user.
- Render the states of a control: disabled, loading, error, empty. A disabled
  button with no explanation is a dead end.

## What the automated tools do not cover

- Whether the alt text describes the image.
- Whether the error message is actually understandable.
- Whether the tab order makes sense on a complex page.
- Whether the heading structure reflects the content.
- Whether the flow works with a screen reader.

These are review duties. Say so in the review findings instead of trusting a
green run.

## Before you commit

- [ ] Every control has a name and a role that matches what it does.
- [ ] The whole flow is usable with the keyboard alone, with a visible focus.
- [ ] Every input has a label, and errors are announced and bound to the field.
- [ ] The new component has a loading, an empty and an error state.
- [ ] Contrast and reduced motion are respected.
- [ ] The automated check ran, and what it could not cover is named in the
      report.

## Sources

- WCAG 2.2 — https://www.w3.org/TR/WCAG22/
- axe-core rule sets — https://github.com/dequelabs/axe-core
- Storybook accessibility testing —
  https://storybook.js.org/docs/writing-tests/accessibility-testing
