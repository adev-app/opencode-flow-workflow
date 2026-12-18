---
name: UX Heuristics
description: Usability rules for interfaces - feedback, error handling, consistency, forms, empty and loading states. Load before changing anything a user sees: pages, forms, buttons, messages, empty states, loading or error states.
metadata:
  opencode/autoinvoke: true
---

# UX Heuristics

The ten usability heuristics of Jakob Nielsen. They have not changed since 1994;
the wording was refreshed in 2020 and the article was reviewed in January 2024.
Heuristics are general rules of thumb; the principles of a project are
organisation-specific and come from the project's own documentation.

**Verified against:** Nielsen Norman Group, "10 Usability Heuristics for User
Interface Design" (last reviewed 30 January 2024) and "Design Guidance:
Principles, Patterns, Heuristics, and Team Charters" (April 2025).

## Load this skill when

- the change touches what a user sees, reads, clicks or waits for
- the change adds a form, a validation, an error message, an empty state or a
  loading state
- the change creates a new component or a new screen
- you review an interface

## The ten heuristics, and what they mean here

### 1. Visibility of system status

Every action with a consequence gives immediate feedback: the button shows a
pending state, the list updates, the progress is visible. Long operations need
progress and an estimated time. No action may run without telling the user
what happens.

*Spot a violation:* a click with no visible result, a spinner without a label,
a form that submits and shows nothing.

### 2. Match between the system and the real world

Use the words of the domain, not the words of the database. Put things in the
order the user thinks in. Label a field "E-Mail-Adresse", not "email_address".

*Spot a violation:* "Entity", "record", "ID" in a button, "invalid payload".

### 3. User control and freedom

Every flow has a visible way out: cancel, close, back, undo. Destructive
actions are confirmed, and the confirmation names the object and the
consequence.

*Spot a violation:* a modal with no close, a multi-step form without "back",
an action that cannot be undone.

### 4. Consistency and standards — the design line

The same function looks the same and is built the same, everywhere. Words,
icons, order, spacing, the position of the primary action. This holds inside
the product (internal consistency) and against the conventions of the platform
(external consistency). "Jakob's law": people spend their time in other
products, and their expectations come from there.

*Spot a violation:* a second button style, a second way to show an error, a
form that looks different from the form next to it, the same action in two
places.

**In this project** the design line is the component library. If a component
for the function already exists, extend it. Do not write a second one.

### 5. Error prevention

Prefer making the mistake impossible over explaining it afterwards. Constrain
the input, provide sensible defaults, confirm before irreversible actions.
Match the friction to the cost of the error.

*Spot a violation:* a free-text field where a choice exists, a destructive
button without a confirmation, no default value.

### 6. Recognition rather than recall

Show the options instead of demanding that the user remembers them. Keep the
context visible. Help in place, not in a manual.

*Spot a violation:* an icon-only button without a tooltip, a hidden filter, a
"remembered" setting the user cannot see.

### 7. Flexibility and efficiency of use

Beginners and experts both succeed. Offer shortcuts, a command palette,
keyboard navigation, and let people customise what they use often.

*Spot a violation:* every expert path needs five clicks, a form that cannot be
filled with the keyboard.

### 8. Aesthetic and minimalist design

Only what supports the current task. Every extra element competes with the
relevant one. This is not flatness, it is focus.

*Spot a violation:* a dashboard that shows everything at once, a card inside a
card inside a card, a second navigation for the same data.

### 9. Help users recognise, diagnose and recover from errors

Plain language, no error codes, a precise cause, and a way forward. Put the
message where the problem is, not in a corner of the page. Mark the field, not
just the form.

*Spot a violation:* "Error 500", "invalid input" without naming the field, a
message that says what happened but not what to do.

### 10. Help and documentation

Searchable, task-oriented, concise, in the user's words. Prefer a tooltip or an
inline hint over a manual page.

*Spot a violation:* a help page for a task that happens on screen, a manual
that explains the architecture instead of the task.

## Error messages

```text
Wrong:   Error: validation failed
Wrong:   Something went wrong
Right:  The e-mail address must contain an "@".
Right:  This file is larger than 10 MB. Choose a smaller file.
```

Rules: name the problem, name the fix, keep the user's input, no jargon, no
blame, no technical identifiers. The correlation id goes into the log, not into
the message.

## States every view needs

| State | What the user must see |
| --- | --- |
| Loading | What is happening, and where the user is in the flow |
| Empty | Why it is empty and what to do next, with the action that fills it |
| Partial | What loaded and what did not |
| Error | What happened, what is lost, what to do now, whether a retry is safe |
| Success | The result, and where it went |

## Before you commit

- [ ] Every action with a consequence gives feedback.
- [ ] Every view has a loading, an empty and an error state.
- [ ] Error messages name the problem and the fix, in plain language.
- [ ] The same function looks and behaves the same everywhere.
- [ ] A component that already exists was reused or extended, not copied.
- [ ] Destructive actions are confirmed and reversible where possible.
- [ ] The new interface states are listed in the report.

## Sources

- Nielsen Norman Group, 10 Usability Heuristics —
  https://www.nngroup.com/articles/ten-usability-heuristics/
- NN/g, Design Guidance (heuristics vs. principles) —
  https://www.nngroup.com/articles/design-guidance/
