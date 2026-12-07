# AGENTS.md — artefact-cataloguer build rules for AI coding agents

This file is the entry point for any agent working in this repo. Read it
before planning or editing. Per-area rules live in `docs/` (index:
[`docs/README.md`](docs/README.md)) and are equally binding: **before touching
an area, read its guide.** This file keeps only what always applies.

## Area guides

| Guide | Read it before touching |
| ----- | ----------------------- |
| [`docs/design/`](docs/design/README.md) | Any UI: tokens, primitives, form fields, decision log, user-facing text |
| [`docs/conventions/`](docs/conventions/conventions.md) | Adding, moving or splitting files; naming; module boundaries; comments and docstrings |
| [`docs/security/`](docs/security/security.md) | Tauri commands, capabilities, CSP, secrets, logging |
| [`docs/plans/`](docs/plans/plans.md) | Writing a plan, proposing a fix, extracting shared code |
| [`docs/architecture/`](docs/architecture/architecture.md) | The trust model, state flow, module map, on-disk layout, the Tauri command contract ([`commands.md`](docs/architecture/commands.md)) |
| [`docs/manual/`](docs/manual/manual.md) | How the app is used day to day; keep it true when behaviour changes |
| [`docs/architecture/pipeline.md`](docs/architecture/pipeline.md) | The cataloguing pipeline: the normative shape and its notes |

## What this project is

**Artefact Cataloguer** is a single-user desktop app for AI-assisted museum
cataloguing: a museum spreadsheet (.xlsx) is parsed into artefact rows with
embedded images, each row is catalogued through the three-step pipeline, and
the results are exported back to .xlsx in the museum's layout. The pipeline's
shape is normative — see
[`docs/architecture/pipeline.md`](docs/architecture/pipeline.md).

The renderer is untrusted. The Rust side owns the filesystem, secrets, the
vector store and all provider HTTP; the frontend reaches them only through
Tauri commands and never touches the network itself.

## Commands

```bash
npm run tauri:dev      # the desktop app in dev (vite + Rust)
npm run dev            # frontend only, in the browser
npm run test           # vitest run
npm run build          # tsc -b && vite build
npm run build:win-all  # release bundles: Windows installers (arm64 + x64)
npm run build:linux    # release bundle: AppImage

cargo fmt    --manifest-path "src-tauri/Cargo.toml" --check
cargo clippy --manifest-path "src-tauri/Cargo.toml" --all-targets --all-features -- -D warnings
cargo test   --manifest-path "src-tauri/Cargo.toml"
```

The host needs Node ≥ 26 and a Rust toolchain. Generated output, dependencies
and build artifacts (`node_modules/`, `dist/`, `src-tauri/target/`, and
lockfile-generated diffs) are not source — ignore them unless the task
explicitly targets them.

## Tech stack (locked — do not change without asking)

| Layer       | Choice                                          | Notes                                                                              |
| ----------- | ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| Desktop     | **Tauri 2** (Rust 2021)                         | Renderer untrusted; capabilities and CSP kept narrow                               |
| Frontend    | **React 19 + TypeScript**                       | Function components + hooks; two screens (main, settings), no router               |
| Styling     | **Tailwind v4 + shadcn/ui**                     | New-york style, indigo base, no customization; tokens only in `src/styles/globals.css` |
| Icons       | **lucide-react**                                | Only icon source                                                                    |
| Drag & drop | **dnd-kit**                                     | Sortable card-list rows in settings                                                 |
| Tables      | **TanStack Table v9**                           | Every row list: `useRowTable` + the shadcn `table` parts, striped by `rowShade`   |
| Spreadsheets| **exceljs + fflate** (frontend) · **calamine** (Rust) | Import/export stay in the museum's .xlsx layout                               |
| Validation  | **zod**                                         | Untrusted JSON validated at runtime boundaries                                      |
| Vector store| **LanceDB**                                     | Local `vocab_db`; embeddings for vocab matching                                     |
| Secrets     | **.env file**                                   | Beside settings.json; keyring 3 kept only to migrate pre-.env keys                  |
| HTTP        | **reqwest** (rustls)                            | Rust-side only; provider egress is the app's only outbound path                     |
| Tests       | **vitest + testing-library** / **cargo test**   | Colocated `*.test.ts(x)` beside their modules                                       |

## Hard rules (enforce)

Breakable on any edit, so stated here; the detail lives in the guide linked.

- **No hardcoded colour.** Every colour is a token (`bg-primary`,
  `text-muted-foreground`…); no hex or `rgb()` in components. The lone
  exception is the `_ST` status-dot hex ([`decisions.md`](docs/design/decisions.md)).
- **Never branch on theme in JavaScript**; the `.dark` class on `<html>`
  switches the tokens.
- **No mock data.** Every value rendered is real or an explicit empty state.
- **Do not update React state during render.** Use controlled props or effects.
- **Every labeled form field is a `Field*` wrapper**
  (`components/settings/FormControls.tsx`), never inline `<label><input/></label>`.
- **Inline `style={{}}` only for the four runtime cases** in
  [`system.md`](docs/design/system.md#4-inline-styles--the-only-sanctioned-exceptions).
- **Named exports only** (`App.tsx` is the one default export); every
  component lives in one tier: `ui/`, `common/`, `main/`, `settings/`
  ([`conventions`](docs/conventions/conventions.md)).
- **The renderer is untrusted.** Validate every path, payload and ID a Tauri
  command receives; secrets live only in `.env`, are never committed, and never
  logged ([`security`](docs/security/security.md)).
- **Comments state the rule, not the history**; one canonical home per
  explanation.
- **Fix suggestions are validated, not guessed**: read the code, run the
  tests, flag assumptions ([`plans`](docs/plans/plans.md)).

## Single owners

Two code paths computing the same answer differently is a correctness bug, the
highest-priority case. The owners: **the pipeline's shape**
(`docs/architecture/pipeline.md`), **design tokens and primitives**
(`src/styles/globals.css`, `src/components/ui/`), **field defaults and
statuses** (`src/app/defaults.ts`). Check for reusable logic before planning,
before implementing and before declaring done; extracting shared logic across
features is a product decision, so propose it ([`plans`](docs/plans/plans.md)).

## Plans (enforce)

Every plan, UI or not, opens its body with **What changes, in plain
language**: 3-6 sentences a non-engineer can follow, no file names or jargon,
then a reuse assessment. A plan that changes what a user sees or does adds an
**ASCII mockup** (fenced `text` block) and a **UX-convention audit**, in that
order. A plan that changes the pipeline includes the corrected mermaid block.
A plan missing a required section is incomplete: do not request approval.
Full contract: [`docs/plans/plans.md`](docs/plans/plans.md).

## Verification loop (before declaring a task done)

Run the smallest relevant verification set for the change:

1. `npm run test` — vitest suite passes.
2. `npm run build` — `tsc -b && vite build` clean.
3. For Rust changes: `cargo fmt --manifest-path "src-tauri/Cargo.toml" --check`, `cargo clippy --manifest-path "src-tauri/Cargo.toml" --all-targets --all-features -- -D warnings`, and `cargo test --manifest-path "src-tauri/Cargo.toml"`.
4. Manual pass in `npm run tauri:dev` on the flow you touched — upload →
   catalogue → export on the main screen, or the settings tab — in both
   themes.
5. Self-review against DRY, SOLID, SSOT, KISS and YAGNI (see "Single owners"): confirm no mock data, no hardcoded colours, no
   hand-rolled form fields, no unwired controls.
6. Git: never commit on your own. After the loop passes, ask the user for
   permission to commit, and only commit when they approve. A commit message
   is `type(scope): subject` — Conventional Commits, subject-only, 50 chars
   max: lowercase, imperative, no trailing period. Scope is the localized
   area (`settings`, `export`, `providers`…), omitted when the change spans
   the app. Never add attribution trailers (e.g. `Co-Authored-By:`). If the
   user commits themselves, do not amend or rewrite their history unless
   asked.

If a command cannot run in the current environment, report the command and
the reason.
