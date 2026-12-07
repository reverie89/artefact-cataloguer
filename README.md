# Artefact Cataloguer

[![License: GPL](https://img.shields.io/badge/license-%20%20GNU%20GPLv3%20-blue.svg)](LICENSE)
[![Node 26](https://img.shields.io/badge/Node-26-blue.svg)](https://nodejs.org)
[![Tauri 2](https://img.shields.io/badge/Tauri-2-blue.svg)](https://tauri.app)
[![Rust](https://img.shields.io/badge/Rust-stable-orange.svg)](https://www.rust-lang.org)

**Artefact Cataloguer** is a Tauri 2 desktop app for AI-assisted museum cataloguing — upload an artefact spreadsheet, extract embedded images, run each row through your configured AI provider for ranked catalogue-field suggestions, review, and export `.xlsx`.

[https://github.com/user-attachments/assets/2ed51352-cfd9-4e0c-a0e8-6f46385111ab](https://github.com/user-attachments/assets/2ed51352-cfd9-4e0c-a0e8-6f46385111ab)

---

## Features

- **AI-assisted field suggestions** — a three-step pipeline (vision LLM → embedding search → vision validation) returns per-field picks. Open-ended fields carry a free-text answer; controlled-vocabulary fields carry cosine `similarity`-ranked terms.
- **Similarity bars** — each controlled-vocab suggestion is shown with a coloured similarity bar and percentage so reviewers can weight picks at a glance. (Open-ended fields have no similarity — the answer is taken verbatim.)
- **Controlled vocabularies** — bind one or more term lists (`.csv`/`.xlsx`/`.xls`) to a field; AI output is constrained to allowed terms, validated against the embedding search's candidate net.
- **Editable vocab files** — each uploaded list opens as an editable table grouped per file; writes go straight back to the staged file.
  - Rows, cells and columns are editable; columns are added/removed from the header.
  - Each column gets a role from its header: **Term** (the identity, one per source), **Label** (dropdown display), **Enrich** (feeds the embedding), or unused.
  - A source syncs only once every file has its Term column; sync refuses rather than guessing a column.
  - **Enrich empty cells** runs a per-file guided LLM pass that fills only empty Enrichment cells; non-empty cells are never touched, and the output lives in the file itself, editable like any other row.
  - Files can be exported as `.csv`/`.xlsx`, downloaded, or removed per file; legacy `.xls` is read-only (export as `.xlsx` to edit).
- **Configurable retrieval** — the candidate "net" count (default 50) and "shortlist" count (default 3) are global, with per-field overrides in the Cataloguing Fields tab. Validation (the vision judge) always runs.
- **Embedded-image extraction** — `.xlsx` drawing anchors are mapped to media files and snapped to the nearest data row; images are served via the Tauri asset protocol.
- **Image lightbox** — full-screen viewer with zoom-in/out/reset and a live percentage readout (local `useImageZoom` hook).
- **Import & grouped records** — one or more `.xlsx` files validated and parsed on import; records join the results grouped by source file (see Step 1).
- **Queue controls** — records wait as **Ready**; the queue drains automatically FIFO, one AI call at a time, with per-row and whole-queue Start/Stop/Retry (see Step 3).
- **Review-friendly results** — expandable rows with status dots, alternating row shades, searchable field dropdowns, filter + a column-scoped search over results, drag-to-reorder vocab/field lists.
- **Multiple AI providers** — several vision and embedding providers with drag-to-reorder, one active, and a per-provider **Test Connection** (see Configuring an AI provider).
- **Theme & zoom** — dark mode (default on) and zoom (0.7–1.5), both persisted.
- **`.xlsx` export** — the **done** rows export as a native workbook with formula-injection sanitization (see Step 4).

---

## Quick Start

Pre-built binaries are on the [Releases page](https://github.com/reverie89/artefact-cataloguer/releases):
Windows NSIS installers, Linux AppImage/`.deb` packages, and a portable single-EXE Windows build
(`*-portable.exe`). The portable exe needs the WebView2 Runtime (preinstalled on Windows 11 and
updated Windows 10 — there is no installer to set it up) and must be kept in a writable folder,
since it writes `settings.json`, the keys' `.env` and scratch files next to itself.
To run from source:

```bash
git clone https://github.com/reverie89/artefact-cataloguer.git
cd artefact-cataloguer
npm install
npm run tauri:dev     # full app (Rust backend + renderer + window); HMR
# npm run dev         # renderer-only iteration at http://localhost:1420 (no Rust window)
```

---

## How to Use

### Step 1: Import an artefact spreadsheet

Drag-and-drop one or more `.xlsx` files (or use the file picker). Each file is validated and parsed on import — there is no separate Parse or Reset
button. A valid file's records join the results panel immediately as **Ready** rows, grouped under the file's name, with embedded images extracted
automatically; an invalid file fails loudly with a dismissible per-file card listing the problems. Each configured column is identified by its Header
Text matching the header row (case- and whitespace-insensitive) — or, when the column's Identify By toggle is set to Column Letter in Settings →
Artefact File, read positionally from that Excel column regardless of the header text. A header name repeated across two columns is rejected.

### Step 2: Configure an AI provider

An active provider is required before cataloguing — without one, starting the queue is blocked with a clear prompt to add one. See **Configuring an AI provider** below.

### Step 3: Run and review

Click **Start** to queue the Ready rows — the queue then drains automatically, one AI call at a time, in the order records were queued (each Start/Retry click takes the next place; a batch Start queues in list order). Results stream in live: each row shows per-field suggestions (controlled-vocab fields ranked by cosine similarity; open-ended fields with the model's free-text answer). For each field, accept an AI pick, choose from its controlled-vocabulary dropdown, or type a value manually. A vocab field with no matching candidate stays empty — the model can only pick from the source's terms. Use the image lightbox to inspect the artefact. Records are grouped by the file they were imported from — delete a single record with its row's delete button, or all of a file's records with the group's delete button (both confirm first).

While the queue runs, **Stop** cancels the in-flight rows and returns queued rows to **Ready** (otherwise the queue would resume instantly — an empty work list is what makes Stop stick). Every collapsed row carries one status-driven button: **Start** queues a Ready record, **Retry** queues an errored/cancelled/done record for a re-run (manual selections are kept), **Stop** cancels just that row's in-flight call (the rest of the queue continues), and on a **Queued** row the same **Stop** returns it to Ready before the drainer reaches it. All failed rows can be requeued at once via **Retry** in the header. A failing row marks only itself as errored — the queue continues.

### Step 4: Export

Click **Export** to save the **done** rows as `.xlsx` via the native save dialog.
Leading columns come from the artefact-file columns toggled on in **Settings → Artefact File** (default all on); the catalogue fields follow. Each field emits its selected value (or the top AI pick if none was chosen); an image column embeds its extracted bytes per row.

### Configuring an AI provider

AI providers are configured **inside the app** under
**Settings → Model Providers**:

1. Open the app and go to **Settings → Model Providers**.
2. Add a provider with a **Base URL**, **API key**, and **Model**.
3. Each provider declares its API family — one of:
   - `openai` (the default; any OpenAI-compatible `/chat/completions` endpoint)
   - `anthropic` (the native Anthropic API — `x-api-key` auth, `/v1/messages`)
   - `gemini` (the Google Gemini API — Interactions API: `/v1beta/interactions` + `/v1beta/models`)
   - `custom` (the base URL is the full request URL, sent as-is — `Authorization: Bearer` or a user-typed auth header carrying the API key, and a user-authored body: a JSON message template loaded from the Reference/OpenAI/Anthropic/Gemini baselines, each carrying the image natively for its dialect (`{{input}}` = prompt text, `{{image}}` = image base64, `{{mime}}` = image mime type) or a `multipart/form-data` form of text/file rows (file rows carry the artefact image); the reply is auto-detected in whichever dialect the body speaks; no model listing or model field, and no connection test)

   This drives both the auth scheme and the endpoint paths.
4. Mark one provider as **active** to route catalogue-field requests through it.
5. Optionally set **Max requests per minute** (on vision and embedding providers alike): calls to that provider are spaced to stay under it. Independently of the cap, a 429/502/503/504 or connection failure is retried up to 6 times, waiting the reply's `Retry-After` seconds when present and an exponential backoff (5s → 60s) otherwise. An interrupted vocabulary sync resumes from the rows already embedded.

**Embedding providers** are a second list in the same tab, and must be multimodal (text + image). Each declares its API family — one of:
- `openai` (any OpenAI-compatible `/embeddings` endpoint)
- `gemini` (the native `batchEmbedContents` API)
- `custom` (the base URL is the full request URL, and both calls — texts and image — POST to it as-is with `Authorization: Bearer` or a user-typed auth header. The **Model** is typed on the card and fills `{{model}}` in both bodies. The **Text request** is a JSON body in which a whole-value `{{input}}` becomes the batch of texts as a JSON array; the **Image request** carries `{{image}}`, the artefact image as raw base64, with `{{mime}}` available too. The reply is auto-detected — OpenAI `data[].embedding`, Gemini `embeddings[].values`, a bare vector or an array of them — and must return one vector per input. No model listing and no connection test; Save names the first defect in the request bodies.)

Provider config (base URL, model, etc.) is persisted to the settings store next to the binary via the Rust `load_state` / `save_state` commands (no `localStorage`). **API keys are never written to `settings.json`** — on save they are moved to a `.env` file beside it (one `CHAT__…` / `EMBEDDING__…` line per provider, written atomically and owner-only on Unix; chosen over the OS keychain because its Linux backend is session-scoped and loses keys across reboots) and scrubbed from the file; on load they are reattached. The file is read once at startup, so hand edits apply on the next start. Cataloguing
requires a real uploaded spreadsheet and a live, active provider — there is no bundled demo data or fallback.

---

## Requirements

- **Node ≥ 26** (see `.nvmrc`)
- **Rust** toolchain via [rustup](https://rustup.rs)
- **Windows SDK / MSVC Build Tools** (the native TLS stack compiles C; run
  builds from an MSVC environment — see `scripts/`).
- Rust targets:
  ```sh
  rustup target add aarch64-pc-windows-msvc x86_64-pc-windows-msvc
  ```
- **`protoc`** (Protocol Buffers compiler) — required at build time by the
  `lancedb`/`lance` dependency chain. On x64 Windows install via
  [a release](https://github.com/protocolbuffers/protobuf/releases) or
  `choco install protoc`; on arm64 Windows the x64 binary runs under Windows
  11's default emulation, and `scripts/build-windows.ps1` auto-downloads it.
- **Linux build deps** (for `npm run build:linux`) — Tauri's webview and the
  AppImage bundling tools, on Debian/Ubuntu:
  ```sh
  sudo apt-get install libwebkit2gtk-4.1-dev librsvg2-dev patchelf libfuse2
  ```
  `protoc` (above) is required here too — the lance protos use proto3
  `optional` fields, so it must be ≥ 3.15; older distro packages (Ubuntu
  22.04's `protobuf-compiler` is 3.12) fail. Use a current build from the
  [releases page](https://github.com/protocolbuffers/protobuf/releases).

---

## Development

| Command | Description |
|---|---|
| `npm run dev` | vite dev server — renderer only (http://localhost:1420) |
| `npm run tauri:dev` | tauri dev — full app (Rust + renderer + window), HMR |
| `npm run build` | `tsc -b && vite build` — renderer → `dist/` (compile only, no installer) |
| `npm test` | vitest unit tests (renderer) |
| `npm run test:watch` | vitest in watch mode |
| `npm run build:win-all` | NSIS installers — arm64 + x86_64 |
| `npm run build:linux` | AppImage installer — host arch |
| `cargo test` *(from `src-tauri/`)* | Rust unit tests |

---

## Build (Windows installers — arm64 + x86_64)

```sh
# Both targets, MSVC env auto-loaded:
powershell -ExecutionPolicy Bypass -File scripts/build-windows.ps1

# Or one target:
powershell -File scripts/build-windows.ps1 -Arm64
powershell -File scripts/build-windows.ps1 -X64
```

`build:win-all` / `build:win-arm64` / `build:win-x64` are the underlying
per-target `tauri build` scripts the wrapper invokes. Output:

```
src-tauri/target/<triple>/release/bundle/nsis/Artefact Cataloguer_*-setup.exe
```

On Linux, `npm run build:linux` produces an AppImage instead (its
`--bundles appimage` flag overrides the config's NSIS default, which only
applies on Windows):

```
src-tauri/target/release/bundle/appimage/Artefact Cataloguer_*_amd64.AppImage
```

---

## Architecture

Two layers with a shared contract: a **Rust backend** (`src-tauri/`) and a **React renderer** (`src/`), connected by Tauri commands + events. AI calls run in Rust, so the renderer never contacts a provider and CORS is a non-issue.

```text
src/
  main.tsx / App.tsx   entry + root component
  app/                 types, schema, defaults, state (reducer), actions, drafts, styles
  components/
    common/            generic, domain-free composites (ConfirmDialog, ImageLightbox)
    main/              main-screen feature components (TopBar, MainScreen,
                       UploadPanel, ResultsPanel, ResultRow, LogsViewer)
    settings/          Cataloguing Fields, Vocabulary Lists, Model Providers
                       (Vision + Embedding sub-sections), Artefact File, About
    ui/                shadcn/ui primitives (button, dialog, select, sheet, …)
  hooks/               useDropZone, useImageZoom, useConfirmDelete (local — no zoom library)
  lib/                 store.ts (Rust bridge), spreadsheet.ts (ExcelJS),
                       images.ts (fflate zip+drawings), ai.ts, logs.ts, utils.ts
  styles/globals.css   indigo OKLCH tokens (Tailwind v4 @theme)
src-tauri/src/
  lib.rs               command registry + load_state / save_state
  settings.rs          settings.json persistence (keys excepted — see secrets.rs)
  secrets.rs           .env-file key storage + scrub/rehydrate on save/load
  images.rs            write extracted image bytes, asset-protocol serving
  ai.rs                three-step XML pipeline (artefact analysis/extraction +
                       embeddings.rs per-field search + validation)
```

- **XLSX parsing & export** uses ExcelJS in the frontend for both reading cell data (real column validation against configured required columns) and writing the exported workbook; image extraction is separate (see below).
- **Image extraction** unpacks the `.xlsx` zip (`fflate`), maps `xl/drawings` anchors → `xl/media` files → data rows, then hands bytes to Rust to write beside the binary and serve via the asset protocol.
- **AI calls** run in Rust (`reqwest`, `rustls-tls`) against the configured provider's API (`openai`, `anthropic`, `gemini`, or `custom`).

---

#### Service blueprint

Boxes are things; arrows are your actions. Everything inside the frame runs locally — the only traffic that leaves the app is the AI traffic to your providers, and all of it goes through reqwest (retries, rate limits).

```mermaid
flowchart LR
    start(["Start"]):::accent
    subgraph app["Artefact Cataloguer — runs locally"]
        setup["Configuration — fields + providers"]
        vocab["Vocabulary files"]
        index[("Vector DB")]
        sheet["Artefact spreadsheet"]
        rows["Artefact records"]
        catalogue["AI analysis"]
        export["Exported .xlsx"]
    end
    subgraph providers["Your AI providers"]
        vision["Vision provider"]
        embedding["Embedding provider"]
    end

    start -->|"set up fields + providers"| setup
    start -->|"import a spreadsheet"| sheet
    start -->|"add vocabulary files"| vocab
    sheet -->|"parsed into records"| rows
    vocab -->|"sync: terms embedded"| index
    vocab -.->|"optional: enrich"| vision
    rows -->|"catalogued by AI"| catalogue
    index -->|"candidate terms"| catalogue
    catalogue -->|"vision calls"| vision
    catalogue -->|"embedding calls"| embedding
    catalogue -->|"done rows"| export

    classDef accent stroke:#4f46e5,stroke-width:2px
    class start accent
```

| Surface | Library |
|---|---|
| Import the artefact spreadsheet (parse + image extraction) | exceljs + fflate |
| Read vocabulary files | calamine |
| Search index (store + cosine search) | lancedb + arrow |
| Every AI call (HTTP, retries, rate limits) | reqwest |
| Image bytes in provider payloads | base64 |
| Export the results | exceljs |

#### Cataloguing pipeline

Each artefact row is catalogued through a **three-step pipeline** using XML for both the request payload and the response, so the model sees one consistent format.

```mermaid
flowchart TD
    row["Each row"]
    analyse["Step 1 · Analyse"]
    dmulti{"Multi-component field?"}
    judge["Step 2 · Partition judge"]
    embed["Step 3a · Embed"]
    index[("Vector DB")]
    search["Step 3b · Search"]
    dfit{"Candidates fit?"}
    validate["Step 4 · Validate"]
    empty["Field stays empty + a warning"]
    picks["Validated picks"]

    row --> analyse
    analyse --> dmulti
    dmulti -->|"yes"| judge
    dmulti -->|"no"| embed
    judge --> embed
    index -->|"term vectors"| search
    embed --> search
    search --> dfit
    dfit -->|"fits"| validate
    dfit -->|"nothing fits"| empty
    validate -->|"validated picks"| picks
```

Suppose you have the following from your spreadsheet import:
| Where | Setting | Value |
|---|---|---|
| Input | Title | "Brass tray with walnut inlay" |
| Input | Photo | an embedded image (the tray itself) |

You defined retrieval settings as:
| | Initial net count | AI shortlist count |
|---|---|---|
| | 50 | 3 |
| Used by | Step 1, Step 4 | Sliced to top 3 for you to consider |

You want to catalogue the record into three fields:

Field 1 (Description):

| Where | Value |
|---|---|
| Type | Open-ended |
| Prompt instruction | "Make a physical description" |

Field 2 (Material):

| Where | Value |
|---|---|
| Type | Controlled vocab |
| Max components (if there are different kinds) | 2 |
| Vocab source | materials |
| Prompt instruction | "Record the materials at their basic level" |

Field 3 (Work type):

| Where | Value |
|---|---|
| Type | Controlled vocab |
| Max components (if there are different kinds) | 1 |
| Vocab source | work-types |
| Prompt instruction | "Name the object's type" |

Here's what happens on the pipeline per record:
| # | Step | Served by | AI calls | Why | Input (mock) | Output (mock) |
|---|---|---|---|---|---|---|
| 1 | Analyse | Vision provider | 1 | Instruct model to act as a specific persona, use the spreadsheet's record inputs and parse its response into specific output format | image + assembled prompt:<br>`You are an experienced museum cataloguing assistant…`<br>`Reply with one <image_description> block, then one block per field, in this order, using the field names exactly. Do not add prose, explanations, or code fences:`<br>`<image_description>(a rich, evidence-based description of the artefact)</image_description>`<br>`<open_field field="Description">Make a physical description</open_field>`<br>`<extraction field="Material">Record the materials at their basic level. name each distinct component…</extraction>`<br>`<extraction field="Work type">Name the object's type</extraction>` | XML reply:<br>`<image_description>a brass tray with a walnut inlay and a felt-lined interior</image_description>`<br>`<open_field field="Description">a small brass tray with a walnut inlay and a felt-lined interior</open_field>`<br>`<extraction field="Material">brass body with engraved rim, walnut inlay on the lid, felt liner, walnut and brass</extraction>`<br>`<extraction field="Work type">tray</extraction>` |
| 2 | Partition judge | Vision provider | +1 | Judge re-examines the image to reduce risk of poisoning from step-1. On failure, fall back to splitting step-1's extraction on semicolons. | image + `Name the distinct parts of this artefact for Material` | Material: `walnut inlay`, `brass body`, `felt liner`<br>Work type: skipped |
| 3a | Embed | Embedding provider | 2 | Convert terms into vectors for step-3b | Call 1 (batched terms):<br>`["walnut inlay", "brass body", "felt liner", "tray"]`<br><br>Call 2 (embed_image):<br>`<base64 image>` | Call 1: `Vec<Vec<f32>>` struct<br>`[`<br>`  [0.02, -0.11, …],   // "walnut inlay"`<br>`  [0.18,  0.04, …],   // "brass body"`<br>`  [0.15,  0.26, …],   // "felt liner"`<br>`  [0.09,  0.31, …],   // "tray"`<br>`]`<br><br>Call 2: `Vec<f32>` struct<br>`[0.13, -0.07, …]` |
| 3b | Search | Vector DB | 0 | Search vector DB for cosine similarity.<br><br>Top-k is 50 (Initial net count), so only top 50 is kept | term vectors × sources (per component)<br>`<text query> against all (<term> + <enrichment, optional>) in vocab list` → `cosine`<br>`walnut inlay`<br>→ `walnut` + `temperate hardwood with a fine, close grain, prized for veneers and inlay…` → `0.91`<br>→ `hickory` + `tough North American hardwood…` → `0.70`<br>→ `chestnut` → `pale brown hardwood…` → `0.66`<br><br>image vector × sources (once, cached)<br>`<image against all terms in vocab list>`<br>- `walnut` → `(0.84)`<br>- `hickory` → `(0.12)`<br>- `chestnut` → `(0.09)`<br>…<br><br>2. fuse: a candidate seen by both modalities keeps its HIGHER cosine<br>`walnut (text 0.91, image 0.84)` → `0.91`<br>`hickory (text 0.70, image 0.12)` → `0.70`<br>`chestnut (text 0.66, image 0.09)` → `0.66` | component `walnut inlay`:<br>`walnut` → `0.91`<br>`hickory` → `0.70`<br>`chestnut` → `0.66`<br>…(to 50)<br><br>component `brass body`:<br>`brass` → `0.94`<br>`bronze` → `0.82`<br>…(to 50)<br><br>component `felt liner`:<br>`felt` → `0.89`<br>`wool` → `0.52`<br>…(to 50)<br><br>component `tray`:<br>`tray` → `0.88`<br>`platter` → `0.59`<br>…(to 50) |
| 4 | Validate | Vision provider | 1 |  Continued from step-1 output | `[Material] extracted: "brass body with engraved rim, walnut inlay on the lid, felt liner, walnut and brass"`<br>`guidance: Record the materials at their basic level`<br>`selection: multiple — pick at most one term per component group: the top match for each distinct component. If two groups describe the same aspect of the artefact, pick for one and skip the other; a group with no fitting candidate is simply skipped component "walnut inlay" candidates:`<br>`- walnut: temperate hardwood with a fine, close grain, prized for veneers and inlay…`<br>`- hickory: tough North American hardwood…`<br>`- chestnut: pale brown hardwood…`<br>`component "brass body" candidates:`<br>`- brass: copper–zinc alloy, yellow, polishable…`<br>`- bronze: copper–tin alloy, darker and harder…`<br>`component "felt liner" candidates:`<br>`- felt: textile of matted, compressed fibres…`<br>`- wool: soft animal fibre…`<br>`[Work type] extracted: "tray"`<br>`guidance: Name the object's type selection: single — pick only the top one term`<br>`candidates:`<br>`- tray: flat, shallow open receptacle…`<br>`- platter: large, flat serving plate…`<br><br>`Pick terms VERBATIM from each field's candidate list — do not invent, reword, or merge terms. Pick at most one term per component group, honoring each field's selection line (single fields get exactly one pick, the top one). Skipping a group is correct when nothing in it fits, or when another group of the same field already covers that kind — different terms can still be one kind: pick for the group that fits best and skip the rest — fewer picks than groups is correct, never pad. If none of a field's candidates fit the artefact, emit an empty <validated> block for it.`<br><br>`Reply ONLY with, one block per field in the order above:`<br>`<validated field="{Field Name}"><pick term="{verbatim candidate term}" /></validated>` | `<validated field="Material"><pick term="walnut" /><pick term="brass" /><pick term="felt" /></validated>`<br><br>`<validated field="Work type"><pick term="tray" /></validated>` |
|  | Post Validation | Rust | 0 | The validated picks from step-4 + their cosine from step 3-b | | Best-group assignment → same-kind collapse → Max Component cap → near-duplicate gate<br><br>`brass body` → `'brass' (0.94)` recorded<br>`walnut inlay` → `'walnut' (0.91)` recorded<br><s>`felt liner` → `'felt' (0.89)`</s> dropped by the Max Components cap (2)<br><br>Work type: `tray` → `'tray' (0.88)` recorded |

The complete, normative shape — stage boundaries, concurrency, fallback, fusion, result structure — lives in [`docs/architecture/pipeline.md`](docs/architecture/pipeline.md). Where settings, keys, vocab files and scratch images live on disk: [`docs/architecture/architecture.md`](docs/architecture/architecture.md) → On-disk layout.

### Documentation

Beyond this README, [`docs/`](docs/README.md) carries the guides, one folder per topic: [`manual.md`](docs/manual/manual.md) (using the app day to day: settings tabs, syncing vocabulary, export, troubleshooting), [`architecture.md`](docs/architecture/architecture.md) (trust model, state flow, module map, on-disk layout), [`pipeline.md`](docs/architecture/pipeline.md) (the cataloguing pipeline's normative shape), and [`commands.md`](docs/architecture/commands.md) (the Tauri command and event reference). The design system and its decision log are catalogued in [`docs/design/`](docs/design/README.md).

### Code conventions

The codebase follows **KISS · DRY · SOLID · YAGNI**. The full ruleset — including file-placement guidance, the shared-helper policy, design-token usage, the backend contract, and icon usage — lives in [`AGENTS.md`](AGENTS.md) and the per-area guides it links under [`docs/`](docs/README.md). Read it before contributing.

### Security hardening

The renderer is treated as untrusted throughout (per AGENTS.md). Notable controls:

- **API keys** live in the **`.env` file** beside the binary, never in `settings.json`; a settings file copied to another machine carries no keys (see Runtime files above).
- **Path traversal** is blocked on every Rust command that takes a path/id from the renderer — `validate_path_segment` (rejects `..`, separators, drive letters; requires `file_name() == raw`) and `validate_scratch_path` (canonicalize + prefix-check).
- **Image-path reads** in `catalogue_artefact` are confined to the scratch dir; the renderer cannot read arbitrary files.
- **Provider base URLs** are validated Rust-side before every request (`validated_base_url`): must parse as http(s), no embedded `user:pass` credentials, plain `http` allowed only for localhost/LAN hosts, and the shared client's redirect policy refuses any hop outside that set (no https→http downgrades) — a hijacked or shared settings file cannot ship the key in plaintext. A hand-edited `settings.json` with a bad URL fails at request time instead of resetting settings.
- **LLM open-field answers** are stripped of control characters (newlines kept) and capped at 20,000 characters, with a logged truncation warning — injected bulk text can't ride silently into the export.
- **CSP** locks `connect-src` to `'self'` + the Tauri IPC bridge, so the renderer cannot make direct outbound network requests — all egress goes through Rust.
- **Export** is sanitized against formula injection: cells beginning with `= + - @` or TAB/CR are prefixed with `'` so spreadsheet apps treat them as text (OWASP guidance).
- **Prompt construction** escapes user-controlled text in XML contexts (`xml_escape_attr` for attribute values, `xml_escape_text` for element content) so a field/column name containing `"` can't break the prompt's structure. (Prompt-injection itself cannot be fully prevented by escaping — the LLM can still be steered by data it reads — but structural corruption is blocked.)

**Residual (by design):** validation bounds scheme, format and redirects — not destination trust. Any `https://` address you enter a key against is taken on faith, so only add keys to base URLs you actually trust; a settings file shared by someone else can carry their URL.

---

## License

This project is licensed under the GNU General Public License v3.0 (`GPL-3.0-only`). See [LICENSE](LICENSE).
