# Commands and events

The renderer↔Rust contract: every Tauri command registered in
`src-tauri/src/lib.rs` (`generate_handler!`) and every event Rust emits. When
the registry changes, update this page in the same commit — `lib.rs` is the
registry, this page is its reference. The module map and data flow are in
[`architecture.md`](architecture.md); what the cataloguing commands compute is
the normative diagram in [`pipeline.md`](pipeline.md).

All payloads cross the boundary in camelCase (serde renames on the Rust
structs). The renderer never calls `invoke` outside the wrappers in
`src/lib/{store,images,ai,vocab}.ts`.

## Contract

- **The renderer is untrusted.** Every command validates its inputs Rust-side
  before they touch the filesystem: path/id segments must be plain base names
  (`paths::validate_path_segment` — rejects `..`, separators, drive letters),
  catalogue image paths must resolve inside the image scratch dir
  (`images::validate_scratch_path`), and renderer-supplied limits are clamped
  (`search_vocab_terms` clamps to 1–200; `read_vocab_file` caps rows at the
  caller's limit).
- **API keys never persist in `settings.json`.** `save_state` moves every
  non-empty key into the `.env` file beside the binary and zeroes it in the
  JSON; `load_state` rehydrates them. A failed store write leaves the key in
  the JSON (usable beats lost) and logs it. Logs never carry raw keys —
  `ai/logging.rs` masks auth values and replaces image/base64 payloads with
  size markers before anything reaches the Logs Viewer.
- **Errors are strings.** Commands that can fail return `Result<T, String>`;
  a rejected promise carries that string (`load_state` is the exception: it
  never rejects, it boots into defaults). One sentinel exists: a cancelled
  `catalogue_artefact` rejects with `__ac_cancelled__` (mirrored as
  `CANCEL_ERROR` in `lib/ai.ts`). Callers must treat it as a cancellation,
  not a failure — the string is chosen to be unlikely to collide with a real
  provider error.
- **Sync commands run on the main thread; async commands on the async
  runtime.** Anything that parses a file or touches the network is async so
  the UI never freezes (`read_vocab_file`, `save_state`, all provider calls).

## Settings (`settings.rs`)

### `load_state() -> StateBundle`

Read `<exe_dir>/settings.json` and reattach API keys from `.env`. A missing
file is the normal first run: defaults. A present-but-corrupt file is backed
up beside the binary as `settings.json.corrupt-<epoch>` and the app boots into
defaults, so corruption is preserved for inspection, never silently erased.
Any other read failure also boots into defaults (and is logged).

`StateBundle` is the whole on-disk file: `ac_settings` (the raw settings JSON
— the frontend owns its schema, see `src/app/schema.ts`), `ac_darkMode`
(`"true"`/`"false"`), `ac_zoom`, `ac_sourceLabelW`, `ac_imagePaneW` (the last
two carry serde defaults so pre-width files still parse).

### `save_state(bundle: StateBundle) -> Result<(), String>`

Scrub keys into `.env` (atomically rewritten, owner-only on Unix; each entry
carries a `# <provider name>` comment kept in sync with the current name),
then write the bundle atomically: temp file, fsync, rename — a crash
mid-write cannot corrupt the file. Sync-idempotent: an unchanged secret is not
rewritten to the store.

## Images (`images.rs`)

### `extract_images(session_id, entries) -> Result<Vec<ExtractedImage>, String>`

Write one parse session's extracted image bytes to
`<exe_dir>/tmp/artefact-cataloguer/<session>/<safe filename>` and return each
file's id + absolute path (the webview turns them into asset-protocol URLs
with `convertFileSrc`). Filenames are reduced to base names. Re-invoking with
the same `session_id` overwrites that session's directory. The whole scratch
subtree is wiped on app start and on app quit. `entries` items are
`{ filename, bytes }`; results are `{ id, abs_path }`.

## Cataloguing (`ai.rs`)

### `catalogue_artefact(job_id, provider, fields, artefact, embedding_provider?, net_count?, shortlist_count?) -> Result<CatalogueResult, String>`

The full three-step pipeline for one artefact row — the shape is the
normative diagram in [`pipeline.md`](pipeline.md); here is the command-level
behaviour:

- `artefact.image_path` is validated to lie inside the scratch dir, read once,
  and shared by every call that re-sends the image. It is mandatory: a row
  arriving without one rejects with a named `no image on this row …` error
  (the import gate guarantees the column resolves; an empty photo cell is a
  data problem the user fixes and retries).
- The per-row run races one cancel channel as a single unit: Stop drops the
  in-flight `reqwest` future at any stage (a real socket close) and the call
  rejects with the `__ac_cancelled__` sentinel.
- Emits `ac-catalogue-progress` at each stage start (payload carries the
  run's stage plan, so the renderer's pipeline nodes mirror Rust's gates) and
  per-call `ac-logs` events for the Logs Viewer.
- `net_count` (default 50, minimum 1) and `shortlist_count` (default 3,
  clamped 1..net) come from the renderer's settings; the effective per-field
  overrides are applied Rust-side.
- The provider's base URL is validated before any call (`validated_base_url`,
  `ai/transport.rs`): http(s) only, no embedded credentials, plain `http`
  only for localhost/LAN hosts. An invalid URL rejects with
  `invalid base URL: …` and nothing is sent.
- Parse/validation warnings (fallback splits, same-kind collapse, cap cuts,
  near-duplicate merges, failed per-source searches, an open-field answer
  truncated at 20,000 characters) do not fail the row: they
  surface as one soft `ac-logs` entry. Hard failures — a row with no image
  path, a failed `embed_texts`,
  a failed `embed_image` (embedding providers must be multimodal), or a
  response with no XML tags at all (the signature of a wrong model) — reject
  the promise.

### `cancel_catalogue(job_id) -> Result<(), String>`

Fire the cancel channel for one in-flight run. Idempotent: an unknown or
already-finished job id is a no-op.

### `build_artefact_analysis_prompt_preview(columns, fields, artefact) -> String`

Assemble the exact unified prompt the real run would send as its first user
turn, with no network call. Backs the Artefact File tab's prompt preview;
built by the same Rust builder as the live call, so the two cannot drift.

### `build_partition_prompt_preview(fields, artefact) -> String`

Same for the partition judge's prompt. Only multi-component vocab fields may
be passed — that is all the judge ever receives.

### `test_connection(provider) -> Result<ConnectionTest, String>`

Validate a chat provider's URL + key with a cheap `GET` of its advertised
`/models` endpoint; returns `{ models }` to populate the model dropdown.
The base URL goes through the same `validated_base_url` gate as every
request — an invalid one rejects with `invalid base URL: …`.
Custom-format providers are refused up front: their base URL is the full
request URL and there is no listing.

## Embeddings (`embeddings.rs`)

### `test_embedding_connection(provider) -> Result<EmbeddingConnectionTest, String>`

List the embedding provider's advertised models and — when a model is
selected — prove it with one real embed call. Returns
`{ models, image_input: string[] | null, error? }`: `image_input` is the
advertised image-capable subset (`null` when the provider carries no
modality metadata, so capability is unknown rather than absent); a failed
model check rides along as `error` instead of discarding the model list.

### `sync_vocab_source(source_id, provider, fields, term_field?, expected_files, rebuild?) -> Result<SyncResult, String>`

Run or resume one source's incremental sync: stream-parse every staged file,
hash each row, embed only new/changed rows in batches, upsert into the
source's LanceDB table (`vocab_db/vocab_<sourceId>`), and delete rows whose
content is gone. Returns `{ rowsEmbedded, rowsReused, rowsDeleted, totalRows,
fileRowCounts }`.

- Emits `ac-vocab-sync` once per completed batch (see Events).
- `expected_files` is the source's settings-declared file list: any declared
  filename missing from the staging directory fails the sync outright, so a
  `settings.json` moved to a fresh install can't diff against zero rows and
  report success.
- The parse refuses the whole source while problem rows exist: records with
  content but no term value, or a repeated term. The editor's banner shows the
  same rule, computed by the same Rust tallies.
- `rebuild` (set when the embedding model changed) drops the table first so
  every row re-embeds in the new model's vector space.
- Cancellation (`cancel_vocab_sync`) is a flag checked between batches:
  committed batches stay, so a cancelled sync resumes from the diff next time.

### `vocab_missing_tables(source_ids) -> Result<Vec<String>, String>`

Which of the source ids have no LanceDB table. The startup reconciliation
probe: a `settings.json` carried over from another install can claim
`synced` for tables that live beside the old binary — the renderer lands
those sources as stale instead of trusting the claim.

### `cancel_vocab_sync(source_id) -> Result<(), String>`

Set the cancel flag for one in-flight sync. Idempotent; unknown ids are a
no-op.

### `flush_vocab_source(source_id) -> Result<(), String>`

Drop one source's LanceDB table, keeping its staged files and settings
metadata. No-op when the table doesn't exist.

### `flush_all_vocab() -> Result<(), String>`

Remove the whole `vocab_db/` directory — every source's embedded index.
Staged files are untouched.

### `search_vocab_terms(source_id, query, limit) -> Result<Vec<VocabTermRow>, String>`

Bounded case-insensitive "contains" search over one source's synced terms,
for the manual vocab picker. `limit` is clamped to 1–200 so a whole vocabulary
never ships into the renderer; an empty query returns the earliest stored rows
(the picker's initial window). An empty vec — not an error — when the source
has never been synced. Rows are `{ term, columnsJson }`.

### `enrich_vocab_file(enrich_key, provider, guidance, term_column, target_columns, headers, rows) -> Result<EnrichOutcome, String>`

LLM-fill the empty cells of one staged file's Enrichment columns: one chat
call per row that still has an empty target cell; fully-filled rows are never
sent, and non-empty cells are never overwritten (enforced in Rust, not just
prompted). Returns `{ rows, filledCells, skippedRows, warnings }` — all rows
in input order; the renderer writes them through to the staged file, so the
file itself is the store. Emits `ac-vocab-enrich` per chunk (see Events).

### `cancel_vocab_enrich(enrich_key) -> Result<(), String>`

Cancel one in-flight enrich run. Idempotent.

## Vocab files (`vocab_files.rs`)

Staging layout: `<exe_dir>/vocab_files/<sourceId>/<filename>` — persistent,
unlike the image scratch dir, because incremental sync re-diffs against the
same bytes later.

### `stage_vocab_file(source_id, filename, bytes) -> Result<StagedVocabFile, String>`

Persist one uploaded file and detect its header columns. Only `.csv`,
`.xlsx`, `.xls` are accepted. Fully-blank CSV records are dropped from the
staged bytes at upload (one-time hygiene). Returns
`{ id, filename, addedDate, sizeBytes, detectedFields, rowCount }` — the row
count comes from a full parse, so "rows ready for sync" is known before any
sync runs.

### `remove_vocab_file(source_id, filename) -> Result<(), String>`

Delete one staged file. A missing file is not an error.

### `read_vocab_file(source_id, filename, term_column?, limit?) -> Result<VocabFileContents, String>`

Parse one staged file for the editable table: the header row (when the
shared heuristic — first cell carries no digit — accepts it), up to `limit`
data rows, and counters that always describe every record on disk
(`totalRecords`, `usableRecords`, `skippedRecords`, `duplicateRecords`).
Problem rows compose first: duplicate terms (`loser` then the last
occurrence, `winner`), then `no-term` records — so a limited read still
surfaces them. Without a resolvable term column the read is permissive (the
editor still shows the file); it is sync's strict parse that refuses.

### `write_vocab_file_csv(source_id, filename, rows, term_column?) -> Result<VocabCounts, String>`

Overwrite one staged `.csv` atomically (temp + rename — a failed write can
never truncate the file). The returned `VocabCounts` re-applies the parse
rule to the exact payload written, computed here as the single authority, so
the renderer's banner tracks the bytes on disk.

### `write_vocab_file_xlsx(source_id, filename, bytes, rows, term_column?) -> Result<VocabCounts, String>`

Atomically store renderer-built ExcelJS bytes for one staged `.xlsx`. `rows`
is the same payload the bytes were built from, carried so the counts can be
computed without re-opening the workbook. Refuses an empty workbook.

### `delete_vocab_source(source_id) -> Result<(), String>`

Remove a source's whole file directory and drop its LanceDB table (a missing
table is not an error — deleting a never-synced source is normal).

## Events (Rust → renderer, consumed with `listen`)

| Event | Emitter | Payload | Consumer |
|---|---|---|---|
| `ac-logs` | `ai/logging.rs` (chat + embedding calls, pipeline warnings) | `PipelineStageEvent` | `App.tsx` → Logs Viewer |
| `ac-catalogue-progress` | `catalogue_artefact` at each stage start | `CatalogueProgressEvent` | `lib/ai.ts` `catalogueArtefact` |
| `ac-vocab-sync` | `sync_vocab_source` per batch | `VocabSyncEvent` | `lib/vocab.ts` `syncVocabSource` |
| `ac-vocab-enrich` | `enrich_vocab_file` per chunk | `VocabEnrichEvent` | `lib/vocab.ts` `enrichVocabFile` |

`PipelineStageEvent`: `{ stage, jobGroup, rowId?, label?, detail?,
elapsedMs?, status: "ok" | "busy" | "fail", verbose? }`. `jobGroup` ties one
call's stages together (the viewer resolves "busy" dots when the terminal
lands); `rowId` is the owning record's job id (`row-<uid>`) and keys the
viewer's per-record grouping. `verbose` is the redacted request/response
envelope (`LogVerbose` in `lib/logs.ts`): auth values masked to
`Bearer ••••wxyz`, image bytes and long base64 runs replaced with size
markers. Prompt text passes through verbatim.

`CatalogueProgressEvent`: `{ jobId, step, total, stage, stages }` — the
1-based walk through the run's node plan; `stages` is the run's full stage
plan, which is what the renderer names its pipeline nodes after.

`VocabSyncEvent`: `{ sourceId, rowsDone, rowsTotal, status: "syncing" |
"waiting" | "done" | "error", error?, retryInSecs?, fileProgress? }`. The
`waiting` status means paused for a rate-limit retry and carries
`retryInSecs` instead of fresh row counts; `fileProgress` breaks the totals
down per file and is absent for single-file sources.

`VocabEnrichEvent`: `{ enrichKey, rowsDone, rowsTotal, status: "enriching" |
"done" | "error", error? }`.
