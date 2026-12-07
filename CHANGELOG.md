# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.5.0] - 2026-12-07

### Added

- Vocabulary files open as editable tables: each column takes a role from its header (Term, Label, Enrich or unused), rows and cells edit in place with writes straight back to the staged file, sync refuses while problem rows remain and lists them at the top of the editor, and a per-file **Enrich empty cells** pass fills only empty Enrichment cells; legacy `.xls` stays read-only.
- Custom embedding providers: the embedding list gets its own editor cards and a `custom` API family — the base URL is the full request URL, text and image requests are JSON body templates (`{{input}}`, `{{image}}`, `{{mime}}`), and the reply is auto-detected (OpenAI, Gemini, or a bare vector).
- Vocab validation always runs: the vision judge adjudicates every controlled-vocabulary field against the full candidate net — no toggle to skip it — and a field whose validation matched nothing stays empty with a note.
- The vocab term picker is a searchable combobox: candidates are searched server-side per source, AI matches rank first with kind-shaded similarity bars and per-kind swap alternates.
- The Logs Viewer gains a Pipeline tab: each record's run transcribed as numbered provider calls (method, endpoint, status, duration) with the request/response envelope a click away, next to the Events transcript.
- Default settings seed museum-ready catalogue fields (Physical Description, Obj./Work type, Place, Material, Technique, Shape) with per-field prompt instructions and counting definitions.
- The settings header shows the app version, and the About tab's how-to copy matches current behaviour.

### Changed

- Every row list — results, logs, vocabulary files, the settings card-lists and the key-value panels — renders through one striped table model with the same stripe rule, row expansion and drag-sortable shell.
- Dependencies: vitest restored to 4.1.12 via `npm audit fix`, clearing two moderate `@vitest/mocker` advisories. The moderate `uuid` advisory under exceljs is deliberately accepted — exceljs calls only no-argument `uuidv4()`, never the vulnerable v3/v5/v6-with-`buf` path, and the only npm-suggested fix is a breaking downgrade to exceljs 3.
- Dependencies: npm packages are fully current within their semver ranges, and the held-back Rust majors land — reqwest 0.13 (`rustls` feature; 0.13.5 dropped the separate `webpki-roots` feature), base64 0.23, calamine 0.40, and LanceDB 0.42 on Arrow 59; in-range lockfile drift (zstd/zerocopy stack, Windows tooling crates) refreshed. Vocabulary indexes built by an older release may need Flush + Sync to rebuild after the LanceDB upgrade.

### Removed

- Settings import/export buttons; copy `settings.json` between installs to move settings instead (keys always stay in `.env`).
- The legacy OS-keychain key migration: installs from a pre-`.env` release re-enter their provider keys once. The unused `thiserror` dependency is gone with it.

### Fixed

- Pending settings are flushed to disk when the window closes (a save still in flight no longer dies with the webview), and sync/connection claims stranded by a hard kill are reconciled against on-disk state at startup.

## [1.4.1] - 2026-10-29

### Added

- Custom provider format: address a gateway by its full request URL instead of a listed model — auth is Bearer or any user-typed header, and the body is a JSON or multipart message template seeded from Reference/OpenAI/Anthropic/Gemini baselines; {{input}} marks the prompt, {{image}}/{{mime}} carry the artefact image, and replies are auto-detected in whichever dialect the template speaks.

### Changed

- Dependencies: npm packages refreshed within their semver ranges — notably lucide-react 1.63, radix-ui 1.8, React 19.3.1 and the Tauri 2.12.4 API/CLI — plus transitive audit fixes (undici).
- Provider API keys live in a .env file beside settings.json rather than the OS keychain, whose Linux backend is session-scoped and loses keys across reboots; legacy keychain entries migrate automatically on first read.

### Fixed

- Vocab results no longer record unpicked alternates or stale AI picks as answers: a re-run replaces only selections the pipeline seeded (hand-made picks stay), and a field whose validation matched nothing records nothing instead of every alternate showing as selected.

## [1.4.0] - 2026-10-11

### Added

- Vocab suggestions follow same-kind discipline: components are defined per field kind, winners join the group with the highest cosine, and same-kind specializations merge below the near-duplicate gate; the review dropdown lists per-kind swap alternates with kind-shaded similarity bars.
- Start queues every ready row into an automatic FIFO queue drained in start order; rows can also be started or retried individually, and Stop returns queued rows to ready.
- Group headers show live processing progress and failure counts while a batch runs.
- Result rows show a per-row stage counter ("Processing · n/m") and the Logs Viewer groups stage entries under per-record headers.
- Source Record columns are resizable: drag handles resize the field-name column and image pane, persisted across restarts, with drags corrected for app zoom.
- Import-error cards are hosted inside the upload dropzone.

### Changed

- Dependencies: TypeScript upgraded to 7 and the ESLint toolchain removed.

### Fixed

- Persisted vocabulary-sync and provider-connection claims are re-verified against on-disk state, so stale "synced"/"connected" statuses no longer linger.
- Stopping processing asks for confirmation before exit, and retrying a failed row auto-restarts it.
- Saving a settings card persists the edited values; the save previously wrote the pre-edit bundle while the UI reported success.
- Discard/Save on unchanged cards disable in place instead of leaving an invisible dead-click zone.

## [1.3.0] - 2026-10-10

### Added

- Distinct components for vocab fields: a partition judge splits each record into its basic-level components (quota-free), retrieval runs per component, and validation allows at most one pick per component; the components cap trims to the best-validated picks and near-duplicates (≥ 0.90 similarity) are dropped.
- Artefact File columns can be identified by header text or by Excel column letter, chosen per field; files with duplicate header names are rejected.
- Browsing or dropping `.xlsx` files validates and parses each one on import into grouped, deletable records — there is no separate Parse step, and invalid files fail with a per-file reason card.
- Providers can be drag-reordered in Settings, with all settings card lists sharing one sortable row.
- The embedding-model picker only lists image-capable models when inputs include images, and switching models flags vocabulary sources as stale until re-synced.
- Results can requeue every failed row at once, and pending work can be stopped.
- Release builds attach a portable Windows exe alongside the installer.

### Changed

- AI requests send only the configured, AI-included columns.
- The "vision analysis" stage is now called "artefact analysis" across settings and prompts.
- Exported spreadsheets fit image rows to their height with a small bottom pad and size the image column more snugly.
- Dependencies refreshed (Tauri API/CLI, React, zod, ESLint, testing libraries).

### Fixed

- Embedding test connections are usable and provider saves no longer overwrite each other.
- Vocab syncs and search-scope changes are safe against concurrent writes.
- Resetting the system prompt restores the default prompt text.

## [1.2.1] - 2026-08-28

### Fixed

- Embedded images in exported `.xlsx` files render at a visible size again — anchored with explicit pixel extents (fitted to 200px, aspect preserved) instead of stretching to a cell-height sliver; their rows and the image column are sized to fit.
- Reading extracted image bytes from the app's scratch directory no longer fails the release build's filesystem scope ("forbidden path"), which could silently drop images from exports.
- Rows whose source sheet had no extracted image are reported in the Logs panel during export instead of leaving an unexplained blank cell.

### Changed

- Exported columns are sized to their content (clamped, with wrapped text) instead of Excel's default widths.

## [1.2.0] - 2026-08-27

### Added

- Per-provider "thinking effort" control for vision/chat model providers — low/medium/high reasoning budgets per provider entry.
- Linux AppImage packaging script for release builds.
- Linux AppImage and `.deb` packages (x64 and arm64) built by the tag-driven release workflow and attached to the GitHub release alongside the Windows installers.

### Changed

- GitHub releases now carry release notes extracted verbatim from the version's `CHANGELOG.md` section, instead of a static download line.

### Fixed

- Anthropic vision responses containing thinking blocks are parsed correctly instead of failing.
- Vocabulary-source edits (rename, field mapping, re-sync) now persist reliably via functional settings updates.
- Select dropdowns default to popper positioning so long option lists are no longer clipped inside settings panels.
- Embedded images appear in exported `.xlsx` files again (filesystem read permission was missing).

## [1.1.0] - 2026-07-19

### Added

- Column-scoped search over cataloguing results — reviewers pick which artefact-file and catalogue columns a search matches.
- Multi-value selection for controlled-vocabulary fields — pick more than one term, joined with ` | ` on display/export.
- Per-column toggles "Include for AI" and "Include in Export" (Artefact File tab), independent of display.
- Embedding Providers settings section with its own connection test, alongside the existing vision/chat providers.
- Shared Expand all / Collapse all and Unsaved badge across the Cataloguing Fields, Vocabulary Lists, and Artefact File tabs.
- Optional vocabulary-validation step (toggleable) that picks verbatim from the candidate net.

### Changed

- Cataloguing now uses an embedding-backed vocabulary pipeline: vision extraction → per-field embedding search against synced LanceDB tables (fused by max cosine similarity) → optional validation backstop. Vocabulary suggestions now carry a cosine-grounded similarity score instead of a model-reported confidence.
- Model Providers tab split into Vision and Embedding sub-tabs; "Fields" renamed to "Cataloguing Fields".
- Export switched from CSV to `.xlsx` (via ExcelJS), now also used for reading the artefact file.
- User-facing copy renames "Call 1" / "Call 3" to "vision analysis" / "validation" in the About tab and README; pipeline documented as a mermaid diagram.
- README gains a system-overview diagram showing the renderer → IPC → Rust trust boundary and outbound egress paths.

### Security

- Provider API keys are now stored in the OS keychain (Windows Credential Manager / macOS Keychain / Linux secret service) and scrubbed from `settings.json`. Plaintext keys found in an older or shared `settings.json` are migrated to the keychain automatically on first load.
- Exported cells are sanitized against spreadsheet formula injection (OWASP guidance).

### Fixed

- Embedded image-to-row mapping on artefact-file sheets that contain blank rows.
- Vocab-source picker appearing stuck after a source was removed (now remounts to its placeholder); vocab-type fields with no source now show a "No source added" badge.

## [1.0.0] - 2026-07-04

### Added

- Initial release.

[1.0.0]: https://github.com/reverie89/artefact-cataloguer/releases/tag/v1.0.0
[1.1.0]: https://github.com/reverie89/artefact-cataloguer/releases/tag/v1.1.0
[1.2.0]: https://github.com/reverie89/artefact-cataloguer/releases/tag/v1.2.0
[1.2.1]: https://github.com/reverie89/artefact-cataloguer/releases/tag/v1.2.1
[1.3.0]: https://github.com/reverie89/artefact-cataloguer/releases/tag/v1.3.0
[1.4.0]: https://github.com/reverie89/artefact-cataloguer/releases/tag/v1.4.0
[1.4.1]: https://github.com/reverie89/artefact-cataloguer/releases/tag/v1.4.1
[1.5.0]: https://github.com/reverie89/artefact-cataloguer/releases/tag/v1.5.0
