# Conventions

Code organisation, file naming and documentation style. Read `AGENTS.md` first; it carries the hard bans and points here.

## Module conventions

- Keep file boundaries; do not merge files. Size is a signal, not a quota:
  when a component or module passes roughly 300 lines, look for a logical
  seam — a second responsibility, a self-contained subsystem, a pure core
  separate from its shell — and split there if one exists; never split for
  the line count alone. A large file with one responsibility and no natural
  seam stays whole. Single-authority modules (`src/lib/store.ts`,
  `src/app/state.ts`) and test modules are exempt — one file by design.
- Components live in exactly one of four tiers by domain coupling (`ui/`,
  `common/`, `main/`, `settings/` — the deciding rules are the
  component-directory-taxonomy decision in [`../design/decisions.md`](../design/decisions.md)).
- `src/app/` is the state domain: the reducer (`state.ts`), actions, schema,
  drafts, defaults. Reducer actions are specific and typed — no generic
  `{ key: string; value: unknown }` mutations for domain data. Keep hooks
  focused: do not expand `useActions` or global state for unrelated concerns
  when a narrower hook, helper, or component is clearer.
- Keep async side effects at the edge; put pure transformations in plain
  functions with tests (in `src/lib/` or beside their module).
- Rust: keep provider protocol serialization, HTTP transport, debug logging,
  prompt construction, and response parsing separable (the `ai/` and
  `embeddings/` modules); one responsibility per module. Prefer explicit
  errors over silent fallback when AI responses, settings, or filesystem
  operations are invalid.

## Folder & file naming

```
src/app/                  the state domain: state, actions, schema, drafts, defaults (+ tests)
src/components/ui/        shadcn primitives — stock or cva-extended only
src/components/common/    domain-free composites (ConfirmDialog, ImageLightbox)
src/components/main/      main-screen features (UploadPanel, ResultsPanel, TopBar, LogsViewer)
src/components/settings/  settings-screen components + FormControls.tsx (the Field* wrappers)
src/hooks/                generic React hooks (useConfirmDelete, useDropZone, useImageZoom…)
src/lib/                  pure helpers: ai, imageMeta, images, logs, spreadsheet, store, vocab, utils
src/styles/               globals.css — the only token definitions
src-tauri/src/            Tauri commands and Rust domain: settings, secrets, paths, images, vocab_files, ai/, embeddings/
```

- **Components are PascalCase** (`UploadPanel.tsx`); hooks are camelCase
  (`useDropZone.ts`); utility modules are camelCase (`imageMeta.ts`).
- **Named exports only.** The one exception is `App.tsx`'s default export,
  which mounts the tree.
- A component goes in `components/ui/` only if it is a genuinely generic
  control; anything that knows about artefacts, providers or vocab belongs to
  its feature tier.
- Field defaults and statuses live once in `src/app/defaults.ts`. When a
  domain rule would exist in both TypeScript and Rust, one side owns it —
  never duplicate without a contract test or a clear owner.

## Documentation style

- Comments and docstrings state the rule, not the history. No anecdotes, no
  extraction archaeology. If why a rule exists matters, say it in one clause.
- One canonical home per explanation. Where a rationale already lives
  ([`../design/system.md`](../design/system.md) for tokens and primitives,
  [`../architecture/pipeline.md`](../architecture/pipeline.md) for the pipeline), reference it — never restate it in a second docstring.
- Module docstrings are a few lines; worked examples belong in tests, not
  prose. Document why non-obvious decisions exist, not what each line does.
- Keep README behavior claims aligned with code. Remove stale comments, demo
  references, unused helpers, and dead types when they are no longer justified.
- These rules apply to these docs too — `AGENTS.md` and everything under
  `docs/`: tighten instead of adding narrative, and cross-reference a section
  instead of restating it.
