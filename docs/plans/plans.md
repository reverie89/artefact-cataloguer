# Plans and shared-logic checks

Read before writing a plan, proposing a fix, or extracting shared code. `AGENTS.md` carries the short contract.

## Plan contract

Every plan, UI or not, opens its body with a **What changes, in plain
language** section under its own heading: 3-6 sentences a non-engineer can
follow, saying what differs for the user before and after, and why. No file
names, identifiers or jargon. A Context section or a file list does not
satisfy this; a plan without it is incomplete, so do not request approval
until it is present.

Plans are design-in-totality: a change to one screen is a change to the
shared visual language, so every plan accounts for tokens, primitives and
visual consistency across all affected surfaces.

**Every plan states a reuse assessment before approval is requested**: name
the existing components, hooks, helpers, and modules the work builds on, and
justify each new piece against them.

### Plans that change the UI

Applies to any plan that changes what a user sees or does: screens, states,
copy, flows, navigation, controls shown or hidden. Not only restyling. Beyond
the plain-language section, the plan body contains, each under its own heading
and in this order:

1. **ASCII mockup** of each changed screen and state, inside a fenced `text`
   block (box-drawing; unfenced, markdown collapses the spacing; no binary
   images or external links). Show the key states (empty, loading, error,
   selected, disabled with its reason) and the narrowest supported window
   where it differs.
2. **UX-convention audit**: every divergence from [`../design/`](../design/README.md) marked as a
   locked house decision (cite its `decisions.md` row) or an accidental gap the
   plan closes.

A link to a mockup elsewhere, or either section alone, does not satisfy this.
Pure refactors with no visible change and token-only tweaks are exempt;
copy-only tweaks still carry the plain-language section and skip the mockup.

### Plans that change the pipeline

Adding/removing/reordering a stage, flipping a step between optional and
required, changing a gate condition, renaming a settings key that appears in
the diagram, or altering what reaches the model: the plan includes the
corrected mermaid block from [`../architecture/pipeline.md`](../architecture/pipeline.md) as an explicit step, so the change is
reviewable in totality. Pure refactors with no pipeline-shape change
(renaming an internal function, adjusting an HTTP timeout, tightening error
messages) are exempt.

## Duplication and shared-logic checks

At planning time, before implementing, and again before declaring a task
done, look for logic that already exists in a form close enough to reuse.
Flag what you find; don't silently rewrite unrelated code as a side effect.

When the same logic appears twice with the same reason to change, propose
extracting a shared module rather than copying a variant. DRY, KISS, SOLID,
YAGNI, least privilege, type safety and source of truth are the standing
criteria — one implementation per rule, one reason to change per module, one
authority per answer. Avoid `unknown`, `any`, stringly typed field updates,
and casts unless a boundary requires them; validate untrusted JSON at
runtime.

**Two code paths computing the same answer differently is a correctness bug,
not a style issue — treat it as the highest priority.** The single owners
(pipeline shape, tokens and primitives, field defaults and statuses) are
listed in [`AGENTS.md`](../../AGENTS.md).

Extracting shared logic across features is a product decision — propose it
before doing it. Reusing an existing helper within a task's scope needs no
sign-off.

## Fix suggestions must be validated, not guessed

Any fix, root cause, or solution you propose must be grounded in evidence from
the actual code. Read before claiming; verify behavior, not just existence;
run (`npm run test`, `cargo test`) when feasible; flag assumptions as
unverified; no "should"-as-fact. The AI provider path can behave differently
from what the protocol implies — probe it against a live provider rather
than reasoning from the protocol.
