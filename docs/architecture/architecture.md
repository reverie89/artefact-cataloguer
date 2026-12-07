# Architecture

How the app is built: the trust model, the frontend state flow, the module
map on both sides of the IPC boundary, where data lives on disk, and which
module implements each pipeline stage. Read [`AGENTS.md`](../../AGENTS.md) first
— it owns the conventions this structure exists to serve. What the app does
is `README.md`; the pipeline's normative shape is
[`pipeline.md`](pipeline.md); the command-level contract is
[`commands.md`](commands.md); the visual language is
[`design/README.md`](../design/README.md).

## Trust model

The renderer is untrusted. It never touches the filesystem, secrets, the
vector store, or the network: all of those live Rust-side and are reached
only through the commands registered in `src-tauri/src/lib.rs`
([`commands.md`](commands.md)). Supporting rules:

- Every renderer-supplied path/id segment is validated to a plain base name
  (`src-tauri/src/paths.rs`) before it joins a path; catalogue image reads
  are additionally canonicalized and prefix-checked against the scratch dir.
- Provider base URLs are validated Rust-side before every request
  (`ai/transport.rs` `validated_base_url`): http(s) only, no embedded
  credentials, plain `http` only for localhost/LAN, and the shared client's
  redirect policy refuses hops outside that set.
- API keys live only in the `.env` file beside the binary — scrubbed out of
  the settings blob on save, rehydrated on load, masked in every log line.
- The CSP locks `connect-src` to `'self'` + the IPC bridge, so the renderer
  cannot make outbound requests; provider egress in Rust is the app's only
  outbound path. Capabilities in `src-tauri/capabilities/` stay as narrow as
  practical; the asset-protocol and fs scopes are granted the scratch
  directory at runtime (a static `$EXEDIR/tmp/**` scope misses Windows'
  canonicalized `\\?\` paths — see the setup comment in `lib.rs`).

## Frontend state flow

One reducer, one actions hook, one persistence bridge. No global stores, no
localStorage.

```
App.tsx
  useReducer(reducer, initialState)      src/app/state.ts — the single-authority state module
  stateRef mirror                        useLayoutEffect — the saver/queue always read committed state
  useActions(state, dispatch, persist)   src/app/actions.ts — every user action; heavy async lives here
  persist                                src/lib/store.ts — load_state on boot; debounced save_state
  closeFlush                             src/lib/closeFlush.ts — intercept close, flush bounded, destroy
  listen("ac-logs" | "ac-vocab-sync" | "ac-vocab-enrich" | "ac-catalogue-progress")
```

- **State shape** (`src/app/state.ts`): the persisted `Settings` plus session
  state — current screen, drafts per settings tab, upload/queue/results, the
  vocab sync/enrich progress. Settings mutations go through typed reducer
  actions; `src/app/drafts.ts` derives each tab's editable draft and
  `src/app/defaults.ts` is the one home of field defaults and statuses.
- **Schema authority**: `src/app/schema.ts` (zod) validates the two untrusted
  JSON entry points — the persisted `settings.json` and the settings import
  file. `src/lib/store.ts` runs pre-schema migrations (legacy vocab lists,
  the renamed prompt key, the old per-column flags) so the schema only ever
  sees the current shape, then falls back to a full defaults reset when
  validation still fails.
- **Persistence timing**: routine edits coalesce on a 300 ms debounced saver;
  structural operations await an explicit flush so per-card save status is
  honest. On window close, `closeFlush.ts` holds the close, flushes bounded
  by a timeout, then destroys — a save still in flight would otherwise die
  with the webview. Startup reconciliations (missing vocab tables, keyless
  `connStatus: "ok"` downgrades) backstop what a hard kill drops.
- **Events in**: Rust pushes progress over `ac-logs`,
  `ac-catalogue-progress`, `ac-vocab-sync`, `ac-vocab-enrich` — payload
  shapes in [`commands.md`](commands.md#events-rust--renderer-consumed-with-listen).

## End-to-end data walkthrough

1. **Import.** The user drops one or more `.xlsx` files. `lib/spreadsheet.ts`
   (ExcelJS) parses cells and validates configured columns;
   `lib/images.ts` unpacks the zip (`fflate`), maps `xl/drawings` anchors →
   `xl/media` bytes → data rows, and hands the bytes to `extract_images`,
   which writes them beside the binary; the webview serves them back via the
   asset protocol. Rows land in state as **Ready**, grouped per file.
2. **Queue.** The queue drains FIFO, one AI call at a time. Each row calls
   `catalogue_artefact` with the provider, field specs, the record (filtered
   to the Artefact File columns with *Include for AI* on), and the image
   path; the promise resolves with per-field suggestions or rejects (cancel
   sentinel vs. real failure).
3. **Review.** Results live in state; the user accepts picks, swaps
   alternates, or types values. Vocab rows are shaded by kind
   (`lib/rowShade.ts`); the image lightbox zooms (`hooks/useImageZoom.ts`).
4. **Export.** The **done** rows are written with ExcelJS — formula-injection
   sanitized — via the native save dialog. This is frontend work; Rust is
   not involved in export beyond the fs-scope grant.

## Rust module map

`src-tauri/src/` — all paths resolve relative to the running binary.

| Module | Owns |
|---|---|
| `lib.rs` | Command registry, managed cancel/sync/enrich registries, startup (temp wipe, table-name migration, scope grants) and quit teardown |
| `settings.rs` | `settings.json` persistence (the bundle's non-settings keys too: dark mode, zoom, column widths) |
| `secrets.rs` | `.env` key storage; scrub/rehydrate called by settings on save/load |
| `paths.rs` | The one path-segment validator shared by every module that stages files |
| `images.rs` | Image scratch files + asset-protocol serving; start/quit wipe |
| `vocab_files.rs` | Vocab file staging, header detection, strict/permissive row parses consumed by sync and the editor |
| `ai.rs` | Facade: the cataloguing commands, cancellation, the per-run call/stage/node plans |
| `embeddings.rs` | Facade: sync/enrich/search commands over the vector store |

Submodules — `ai/`:

| Module | Owns |
|---|---|
| `ai/types.rs` | Payload types: API-family selector (auth + endpoints), provider/field/artefact records, results |
| `ai/transport.rs` | HTTP envelope: shared reqwest client, `do_completion`, model listing |
| `ai/completion.rs` | Pure halves of the round trip: `Turn` model, per-provider request bodies, answer extraction |
| `ai/prompt.rs` | The three prompt builders + record→XML rendering and escaping |
| `ai/response.rs` | Parsers for the XML reply contracts, hallucination guard included |
| `ai/selection.rs` | Post-validation engine: kind collapse, cap cut, near-duplicate gate, fusing, alternates slice |
| `ai/logging.rs` | Redaction + the `ac-logs` emitter |
| `ai/ratelimit.rs` | Per-provider RPM pacing + bounded 429/5xx retry (`Retry-After` or exponential backoff) |
| `ai/ai_probe.rs` | Hand-run, `#[ignore]`d live probe — real providers, real `.env`, never in CI |

Submodules — `embeddings/`:

| Module | Owns |
|---|---|
| `embeddings/provider.rs` | Embedding HTTP protocol families; batched text/image embed calls (paced, retried) |
| `embeddings/custom.rs` | The custom family's user-authored JSON templates + reply auto-detection |
| `embeddings/connection.rs` | Embedding connection test: network gather + pure conclusion |
| `embeddings/store.rs` | LanceDB persistence: schema, hash scans, nearest-neighbour search, term listing |
| `embeddings/sync.rs` | Hash-diff sync pipeline + `ac-vocab-sync` events |
| `embeddings/enrich.rs` | Editor-driven LLM cell fill; the staged file is the store, no cache |

The recurring Rust pattern: a module splits its network-gathering half from a
pure decision half so outcomes are unit-tested without a provider
(`connection::check_connection`/`conclude_test`; the same split frontend-side
as pure transforms in `src/lib/` vs invoke wrappers).

## Frontend module map

| Directory | Owns |
|---|---|
| `src/app/` | The state domain: reducer, actions, schema, drafts, defaults, vocab settings/column roles |
| `src/lib/` | Pure helpers + the invoke wrappers: `store.ts` (persistence bridge), `ai.ts` (cataloguing + connection tests), `vocab.ts` (staging/sync/enrich/search), `images.ts` (zip/drawing extraction), `spreadsheet.ts` (ExcelJS parsing), `closeFlush.ts`, `logs.ts`, `rowShade.ts`, `pipelineFlow.ts`, `imageMeta.ts`, `vocabFileContents.ts`, `utils.ts` |
| `src/hooks/` | Generic React hooks: `useDropZone`, `useImageZoom`, `useConfirmDelete`, `useRowTable`, `useDebouncedValue`, `useScrollNewRowIntoView` |
| `src/components/ui/` | shadcn primitives — stock or cva-extended only |
| `src/components/common/` | Domain-free composites (`ConfirmDialog`, `ImageLightbox`, `KeyValueTable`, …) |
| `src/components/main/` | Main-screen features (`UploadPanel`, `ResultsPanel`, `PipelineFlow`, `LogsViewer`, …) |
| `src/components/settings/` | Settings-screen features incl. `FormControls.tsx` (the `Field*` wrappers) |

Artefact `.xlsx` parsing stays client-side (ExcelJS) because artefact files
are small; vocab files can be 15 MB+/millions of rows, so their parse,
diff, and embedding run Rust-side and the renderer only ever holds a bounded
window (`read_vocab_file`'s limit). Image extraction has its own `fflate`
zip path because ExcelJS's image reading is unreliable across file origins.

## On-disk layout

Everything lives beside the running binary — no OS app-data dir, no plugin
store, no localStorage. A portable install is a folder you can copy.

| Path | Contents | Lifetime |
|---|---|---|
| `<exe_dir>/settings.json` | One bundle: settings blob, dark mode, zoom, column widths | Persistent; corrupt files are backed up, not deleted |
| `<exe_dir>/settings.json.corrupt-<epoch>` | Backup of a file that failed to parse | Until the user deletes it |
| `<exe_dir>/.env` | API keys, one `CHAT__<id>` / `EMBEDDING__<id>` line per provider with a `# <name>` comment; owner-only on Unix | Persistent; read once at startup, so hand edits apply next start. Deleting a provider leaves a harmless orphan line |
| `<exe_dir>/vocab_files/<sourceId>/` | Staged vocab files, written through on every editor save | Persistent — sync re-diffs against these bytes |
| `<exe_dir>/vocab_db/` | Embedded LanceDB, one `vocab_<sourceId>` table per source | Persistent; recreated by sync; removed by flush |
| `<exe_dir>/tmp/artefact-cataloguer/<session>/` | Extracted artefact images | Wiped on app start and on app quit |

## Pipeline stages → implementation

The normative shape is the mermaid diagram in
[`pipeline.md`](pipeline.md); this table maps each stage to its implementing
code. A change to the pipeline updates the diagram first, then this table.

| Stage | Implemented in |
|---|---|
| Prompt assembly (unified analysis, partition, validation) | `ai/prompt.rs` (`build_unified_prompt`, `build_partition_prompt`, `build_validation_prompt`) |
| Stage 1 — artefact analysis + partition judge (concurrent) | `ai.rs` `catalogue_artefact` (`tokio::join!`); transport in `ai/transport.rs` `do_completion` |
| XML reply parsing + hallucination guard | `ai/response.rs` |
| Stage 2 — batched text embed + image embed, LanceDB cosine search, max-cosine fusion, near-dup component merge | `ai.rs` `resolve_vocab_fields`; embed calls in `embeddings/provider.rs`; search in `embeddings/store.rs` |
| Stage 3 — validation, group winners, same-kind collapse, cap cut, ≥0.90 near-duplicate gate, alternates slice | `ai/selection.rs` (pure, over `ai/response.rs` picks) |
| Pacing/retry around every provider call | `ai/ratelimit.rs` |
| Cancellation | `ai.rs` cancel registry + `cancel_catalogue` (oneshot → socket drop) |
| Vocab index build/maintenance (outside the per-row run) | `embeddings/sync.rs` over `vocab_files.rs` parses |

## Testing and release

- **Frontend:** vitest, `*.test.ts(x)` colocated beside every module;
  `npm run test`.
- **Rust:** inline `#[cfg(test)]` modules at the bottom of nearly every file;
  `cargo test --manifest-path src-tauri/Cargo.toml`. `ai/ai_probe.rs` is the
  exception in kind: a hand-run, `#[ignore]`d end-to-end probe against real
  providers, the dev `.env`, and real LanceDB tables — never in CI.
- **Release:** tag-push (`v*`) builds Windows NSIS (x64 + arm64) and Linux
  AppImage/deb in `.github/workflows/build.yml`; the scripts behind it live
  in `scripts/`. There is no CI for tests/lint yet — run the verification
  loop from `AGENTS.md` locally.
