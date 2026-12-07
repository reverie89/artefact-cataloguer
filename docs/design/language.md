# Design language

What the app should feel like and how it talks. It sits above [`system.md`](system.md) (tokens, primitives) and [`decisions.md`](decisions.md) (the decision log); when neither covers a question, this decides it.

## Principles

1. **Mainstream first.** Use the convention a user already knows (WCAG, WAI-ARIA, shadcn/Radix behaviour); diverge only as a declared decision.
2. **One answer per question.** One empty-state treatment, one confirm dialog, one status indicator. A second way is a bug ([`system.md`](system.md), "Rules").
3. **Real data or an honest state.** Absence is an explicit empty, loading or error state, never a placeholder.
4. **Reversible by default, confirmed when not.** Confirm only what cannot be undone (`ConfirmDialog`, `useConfirmDelete`).
5. **Never silent about work in flight.** A running or failing operation says so in words, not only motion (`StatusIndicator`, the pipeline shimmer).
6. **Works everywhere.** Both themes, keyboard, the narrowest supported window, reduced motion.

## Voice and copy

Applies to every user-facing string.

- **Plain, direct, second person.** Say what happened or what to do in everyday words.
- **Name the cause, then the way out.** An error states what failed, then the next step, each its own sentence. Never a bare "Error" or a raw exception message.
- **No dashes as connectors.** Join clauses with a full stop, comma or colon. A lone `—` stands for an empty value only.
- **Sentence case** for titles, buttons, menu items and column headers. Proper nouns keep their capitals.
- **Buttons are verbs; the confirm button repeats the dialog's verb.** "Delete field?" then Delete. Never "OK", "Yes" or "Submit".
- **Confirmations ask about the thing, then state the consequence,** and say "can't be undone" only when true.
- **Empty states say what is missing and how to fill it,** in one or two sentences ending in a full stop: "No artefacts yet. Upload a spreadsheet to start."
- **One name per thing.** The UI name is the name in code, docs and copy.
- **Contractions everywhere** ("can't", "couldn't"). No jargon, no blame: say what is needed, never "you entered an invalid value".

## Gaps to sweep

- **(gap) Dashes.** A dash character appears in strings across `src/components/` (many are comments); the copy needs a sweep before the rule is enforceable.
- **(gap) Button and empty-state wording** is unaudited against the rules above.
