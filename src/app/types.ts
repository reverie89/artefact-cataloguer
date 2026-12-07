// Data model types shared by the renderer's state, drafts, schema and UI.

export type FieldType = "open" | "vocab";

/** Which API family a provider speaks — drives auth scheme and endpoint paths.
 *  "custom" posts to the base URL verbatim (the user types the full request
 *  URL; no path is appended) with Bearer or a typed auth header and a
 *  user-authored body — no model listing and no model field. */
export type ApiFormat = "openai" | "anthropic" | "gemini" | "custom";

/** Custom format only: what the request body is — the JSON message template
 *  or a `multipart/form-data` form. */
export type CustomBodyKind = "json" | "multipart";

/** One custom-multipart form-data row: a text field whose value may carry the
 *  tokens, or a file part that carries the artefact image (`value` unused). */
export interface ProviderFormField {
  key: string;
  type: "text" | "file";
  value?: string;
}

/** How hard a thinking-capable model should reason before answering. Each API
 *  family maps this onto its native effort knob; see `build_completion_body`. */
export type ThinkingEffort = "low" | "medium" | "high";

/** A configurable column the artefact spreadsheet must provide. Every
 *  configured column must be present when the file is parsed (even if some
 *  cells are empty). `includeForAI` gates whether the column's values reach
 *  the AI: when on, they are part of the artefact-analysis prompt's record;
 *  when off (or when the column isn't configured here at all), the values
 *  still appear in the source record panel but never reach the model.
 *  `prompt` is an optional per-column instruction for how the artefact-analysis call
 *  should use that column's value — empty means "no field-specific guidance"
 *  and is omitted from the prompt (the value still reaches the model via the
 *  record); it only applies while `includeForAI` is on. `includeInExport`
 *  controls whether this column is written as a leading column in the
 *  exported spreadsheet, before the catalogue fields; an image column's bytes
 *  are embedded per row. The image column ignores `includeForAI`: its bytes
 *  always reach the model (the UI pins the control to "Always on"). */
export interface ArtefactField {
  id: string;
  name: string;
  /** The column's purpose. `"image"` marks the single image column: its
   *  header is matched at import (name is freely editable to fit the sheet),
   *  its embedded bytes are extracted per row and always sent to the AI, and
   *  it cannot be deleted. Exactly one column carries it; `"value"` is the
   *  ordinary record column. */
  role: "value" | "image";
  description: string;
  prompt: string;
  /** Whether this column's values are sent to the AI in the artefact-analysis
   *  prompt. Default true (opt-out). */
  includeForAI: boolean;
  /** Whether this column is emitted as a leading column in xlsx export,
   *  before the catalogue fields. Default true (opt-out). */
  includeInExport: boolean;
  /** Identify this column by its Column Letter instead of its Header Text.
   *  Default false (match the header name). */
  useColumnLetter: boolean;
  /** Excel column letter ("A", "AB") this column is read from when
   *  useColumnLetter is on; ignored (and optional) otherwise. */
  column: string;
}

/** A catalogue field the AI extracts per artefact. */
export interface CatalogueField {
  id: string;
  name: string;
  type: FieldType;
  prompt: string;
  vocabSources: string[]; // ids into Settings.vocabSources
  /** Vocab-type fields only: how many distinct components the AI picks the
   *  top term for. 1 = single (only the top match); 2+ = one top match per
   *  component (validation judges the field's full candidate net; the review
   *  UI shows shortlist-count alternates per component); 0 = unlimited. */
  maxComponents: number;
  /** Vocab-type fields only, optional: per-field retrieval-net override
   *  (candidates the embedding search returns per component before fusion).
   *  null = use the global `Settings.vocabNetCount`. */
  netCount: number | null;
  /** Vocab-type fields only, optional: per-field shortlist override
   *  (alternates per kind in the review dropdown). null = use the global
   *  `Settings.vocabShortlistCount`. */
  shortlistCount: number | null;
}

/** One raw file staged into a vocabulary source, persisted to disk beside the
 *  binary (see src-tauri/src/vocab_files.rs) — never held in memory as a
 *  parsed term array. */
export interface VocabSourceFile {
  id: string;
  filename: string;
  addedDate: string;
  sizeBytes: number;
  /** Row count from the file's own last parse, if known — display only.
   *  Every parsed row is synced (sync refuses problem rows). */
  rowCountLast?: number;
  /** Per-file instructions steering the "Enrich empty cells" LLM pass.
   *  Undefined = the shared default template (`DEFAULT_ENRICHMENT_GUIDANCE`). */
  enrichmentGuidance?: string;
}

/** One column's job in a vocabulary source — the single control the file
 *  editor's header picker edits. */
export type VocabColumnRole = "term" | "label" | "enrich" | "off";

/** A column detected from the union of headers across a source's files.
 *  `term` is the identity column (always embedded; exactly one per source),
 *  `enrich` columns feed the embedding and are the LLM's fill targets,
 *  `label` is display-only in the picker, `off` columns are shown in the
 *  file editor but unused. Derivations live in `vocabColumnRoles.ts`. */
export interface VocabSourceField {
  name: string;
  role: VocabColumnRole;
}

/** Sync status of a vocabulary source's embedded index (see lib/vocab.ts /
 *  src-tauri/src/embeddings.rs). */
export interface VocabEmbeddingStatus {
  status: "never" | "stale" | "syncing" | "synced" | "error";
  providerId: string | null;
  model: string | null;
  lastSyncedAt: string | null;
  rowsEmbedded: number | null;
  lastError: string | null;
}

/** A controlled-vocabulary source: one or more uploaded files merged into one
 *  term corpus, embedded on-demand into a local LanceDB table. No term
 *  content lives here — only enough metadata to drive the Settings UI and
 *  resolve which retrieval path to use. */
export interface VocabSource {
  id: string;
  name: string;
  files: VocabSourceFile[];
  fields: VocabSourceField[];
  embedding: VocabEmbeddingStatus;
}

/** An AI provider configuration. */
export interface Provider {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Models discovered by a successful connection test. */
  modelOptions?: string[];
  /** Optional; providers saved before this field existed default to OpenAI format. */
  apiFormat?: ApiFormat;
  /** Reasoning effort for thinking-capable models. Optional/off (undefined)
   *  sends no thinking fields — the provider's default behaviour. */
  thinking?: ThinkingEffort;
  /** Last persisted connection-test outcome for this provider. Optional;
   *  providers saved before this field existed default to "untested" on load.
   *  The "testing" state is inherently transient and never persisted. */
  connStatus?: "ok" | "err" | "untested";
  /** Custom format only: header name carrying the API key. Empty/absent =
   *  `Authorization: Bearer <key>`. */
  authHeader?: string;
  /** Optional cap on requests per minute to this provider; absent = unpaced. */
  requestsPerMinute?: number;
  /** Custom format only: the user-typed JSON request body; `{{input}}` is
   *  replaced with the prompt text, `{{image}}`/`{{mime}}` carry the artefact
   *  image. Other formats build their bodies natively. */
  bodyTemplate?: string;
  /** Custom format only: what the request body is. Absent/"json" = the JSON
   *  message template; "multipart" = the `formFields` form. */
  bodyKind?: CustomBodyKind;
  /** Custom multipart only: the form-data rows, sent in list order. */
  formFields?: ProviderFormField[];
}

/** Which API family an embedding provider speaks. Anthropic has no
 *  embeddings API, so this is a subset of ApiFormat. */
export type EmbeddingApiFormat = "openai" | "gemini" | "custom";

/** An embedding-model provider configuration — mirrors Provider, but kept as
 *  a separate list since embeddings often run on a different vendor/endpoint
 *  than chat+vision (e.g. a local Ollama embedding model alongside a hosted
 *  chat provider). */
export interface EmbeddingProvider {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  modelOptions?: string[];
  /** Advertised model ids that accept image input, from the last Test
   *  Connection — `null`/absent when the catalog carries no input-modality
   *  metadata (image capability unknown, no filtering/warning). */
  imageInputModels?: string[] | null;
  apiFormat?: EmbeddingApiFormat;
  connStatus?: "ok" | "err" | "untested";
  /** Optional cap on requests per minute to this provider; absent = unpaced. */
  requestsPerMinute?: number;
  /** Custom format only: header name carrying the API key. Empty/absent =
   *  `Authorization: Bearer <key>`. */
  authHeader?: string;
  /** Custom format only: the JSON body for the batched text embed. `{{model}}`
   *  takes the typed model and a whole-value `{{input}}` becomes the batch of
   *  texts as a JSON array. */
  textTemplate?: string;
  /** Custom format only: the JSON body for the image embed; `{{image}}`
   *  carries the artefact image as raw base64, with `{{mime}}`/`{{model}}`. */
  imageTemplate?: string;
}

/** The whole persisted settings object. */
export interface Settings {
  /** The unified artefact-analysis system prompt: the museum-cataloguing persona
   *  and judgement guidance. The XML reply contract, the dynamic per-field
   *  enumeration, and the record block are appended by Rust at runtime, so
   *  this holds only the user-editable prose. Gated behind an Override in the UI (disabled by
   *  default). */
  artefactAnalysisSystemPromptInstruction: string;
  /** The partition judge's preamble: persona + component-definition prose
   *  opening the separate call that names each multi-component vocab field's
   *  distinct components. The per-field component list, the record block, and
   *  the `<components>` reply contract are appended by Rust at runtime.
   *  Override-gated in the UI (Settings → Cataloguing Fields). */
  partitionSystemPromptInstruction: string;
  /** Candidates the embedding search returns per vocab field before validation
   *  (the "net"). Default 20. */
  vocabNetCount: number;
  /** Final picks per vocab field after validation. Default 3. */
  vocabShortlistCount: number;
  fields: CatalogueField[];
  vocabSources: VocabSource[];
  providers: Provider[];
  activeProvider: string | null;
  embeddingProviders: EmbeddingProvider[];
  activeEmbeddingProvider: string | null;
  artefactFields: ArtefactField[];
  /** One-time migration done-flag: empty vocab-field prompts were seeded with
   *  their counting definitions (see `seedEmptyVocabPrompts`). Once true the
   *  backfill never re-runs, so a deliberately cleared prompt stays cleared. */
  fieldPromptDefinitionsBackfilled: boolean;
  /** One-time migration done-flag: the image column's empty prompt was seeded
   *  with the default description guidance (see `withDefaultSettings`). Once
   *  true the backfill never re-runs, so a prompt the user deliberately
   *  cleared stays cleared (the Rust fallback wording applies instead). */
  imageColumnPromptBackfilled: boolean;
  /** Latest release version the update check has seen (empty = never checked).
   *  Comparison-only — never rendered; the badge just reads "Update available".
   *  Once this exceeds the installed version, startup skips the network check
   *  until the installed build catches up. */
  knownLatestVersion: string;
}

/** One row of the uploaded spreadsheet (one artefact). */
export interface ArtefactRow {
  /** Stable internal identity — assigned once at parse. Used for React keys,
   *  reducer matching, and the expandedRows/fieldSelections/aiResults map keys.
   *  Never empty, never duplicated. */
  uid: string;
  /** Import provenance: the id of the import batch (one file browse/drop) this
   *  row came from. The results panel groups rows by it and delete-all-of-file
   *  removes every row carrying it. */
  fileId: string;
  /** Source file's name at import time — the results group header label. Kept
   *  on the row (not looked up from the file list) because file entries are
   *  transient: valid files leave the upload list as soon as they're imported. */
  sourceName: string;
  /** `ready` at import (nothing runs until a Start/Retry queues it); the
   *  catalogue queue owns every later transition. `queued` = in the drainer's
   *  work list (processing starts on it automatically, oldest ticket first).
   *  `cancelled` = was in flight when the user stopped (terminal, like
   *  `done`/`error`). */
  status?: "ready" | "queued" | "processing" | "done" | "error" | "cancelled";
  /** The row's place in the drainer's work list: stamped by QUEUE_ROWS in
   *  Start/Retry click order, cleared when the row is unqueued. The drainer
   *  runs the lowest ticket first. */
  queueTicket?: number;
  /** Arbitrary source columns from the sheet (key → value) — every non-image
   *  column the parser found, in the sheet's own header casing. */
  record?: Record<string, string>;
  /** Absolute path to the extracted image beside the binary, if any. */
  imagePath?: string;
}

/** A row as the spreadsheet parser produces it — no import provenance yet.
 *  The parser doesn't know which browse/drop batch a row belongs to; addFiles
 *  stamps `fileId`/`sourceName` when promoting rows into the results panel. */
export type ParsedArtefactRow = Omit<ArtefactRow, "fileId" | "sourceName">;

export interface AiSuggestion {
  value: string;
  /** Cosine similarity the embedding search scored a vocab candidate at
   *  (0–1). Absent for open-ended fields (never similarity-scored — the answer
   *  is taken verbatim from the model). */
  similarity?: number;
  /** `false` marks a shortlisted alternate — a swap choice offered in the
   *  field's dropdown that is never auto-recorded. Absent/true marks one of
   *  the field's recorded picks (the review row pre-selects it). */
  picked?: boolean;
  /** The component group's own phrase this candidate came from (e.g.
   *  "rattan/vine binding") — drives the dropdown's per-kind shading. Absent
   *  for open-ended fields. */
  kind?: string;
}

/** AI results keyed by artefact id → field name → suggestions. */
export type AiResults = Record<string, Record<string, AiSuggestion[]>>;

export interface FieldSelection {
  /** "multi" marks a vocab-type field with more than one term picked — its
   *  per-term source/listName/similarity no longer apply to the selection as
   *  a whole. */
  source: "ai" | "vocab" | "manual" | "open" | "multi";
  /** Display/export value — the selected term, or every selected term joined
   *  with " | " once more than one is picked. */
  value: string;
  /** Every selected value in pick order. Vocab-type fields may hold several;
   *  other field types always hold exactly one, matching `value`. */
  values: string[];
  listName: string;
  similarity: number | null;
  /** Set only on selections seeded from AI results — a re-run replaces these
   *  with the fresh picks. Selections without the flag are user-owned and
   *  never overwritten by a re-run (`source` can't mark user-made picks:
   *  re-picking an AI term is source "ai" too). */
  auto?: boolean;
}

export type Screen = "main" | "settings";
export type SettingsTab = "about" | "artefactFile" | "fields" | "vocab" | "modelProviders";

/** Shape written to / read from <exe_dir>/settings.json. */
export interface StateBundle {
  ac_settings: Settings;
  ac_darkMode: string;
  ac_zoom: string;
  /** Stringified px widths of the main screen's Source Record columns. */
  ac_sourceLabelW: string;
  ac_imagePaneW: string;
}

/** Extracted image descriptor returned by Rust. */
export interface ExtractedImage {
  id: string;
  abs_path: string;
}
