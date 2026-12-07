// Default settings, catalogue fields, and vocab lists. There is no demo data
// here — cataloguing requires a real uploaded spreadsheet and a live provider.

import type { ArtefactField, CatalogueField, EmbeddingProvider, Provider, ProviderFormField, Settings, VocabSource } from "./types";

/** Seed guidance for the image column's prompt instruction: what the model
 *  should put in the internal `<image_description>` tag. The user may edit it
 *  per column; a cleared prompt falls back to the same text at prompt-build
 *  time in Rust (single owner of the fallback wording: `build_unified_prompt`). */
export const _DEF_IMAGE_COLUMN_PROMPT =
  "a rich, evidence-based description of the artefact";

export const _DEF_AF: ArtefactField[] = [
  { id: "af1", name: "Image", role: "image", description: "Image", prompt: _DEF_IMAGE_COLUMN_PROMPT, includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
  { id: "af2", name: "Object Name", role: "value", description: "Name of object", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
  { id: "af3", name: "Date/Period", role: "value", description: "Date or Period", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
  { id: "af4", name: "Geo. Assoc.", role: "value", description: "Geological Association", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
  { id: "af5", name: "Material", role: "value", description: "Material", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
  { id: "af6", name: "Hist. Signi", role: "value", description: "Historical Significance", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
  { id: "af7", name: "Style Signi", role: "value", description: "Style Significance", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
  { id: "af8", name: "Curator's notes", role: "value", description: "Curator's notes", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
  { id: "af9", name: "Techniques", role: "value", description: "Techniques", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
];

/** Structural counting sentences for the partition judge, one per vocab-field
 *  family, matched by case-insensitive name substring in `vocabDefinitionFor`'s
 *  order. Deliberately structural — no named worked-example pairs (red/crimson,
 *  oak/rosewood), which the model can over-read as exclusions; a counting
 *  sentence constrains how many components exist, never which terms are valid.
 *  The judge's universal preamble is the user-editable Partition Prompt
 *  (`_DEF_PARTITION_SYSTEM_PROMPT_INSTRUCTION` below), not a Rust constant. */
const VOCAB_DEFINITIONS: ReadonlyArray<{ match: (lower: string) => boolean; definition: string }> = [
  {
    match: (l) => l.includes("material"),
    definition: "a component is a distinct substance the artefact is made of — parts are not materials, and varieties of one substance are one component: an artefact built entirely of one substance has exactly one material component",
  },
  {
    match: (l) => l.includes("colour") || l.includes("color"),
    definition: "a component is a distinct colour family visible on the artefact; shades of one hue are one component, and two shades of the same background region are one",
  },
  {
    match: (l) => l.includes("shape"),
    definition: "a component is a distinct overall form or silhouette; a silhouette named at greater or lesser precision is still one component",
  },
  {
    match: (l) => l.includes("technique"),
    definition: "a component is a distinct making process used on the artefact",
  },
  {
    match: (l) => l.includes("place"),
    definition: "a component is a distinct place the artefact originates from; islands or provinces of one origin country are one place — name the broadest known origin; name none when there is no evidence",
  },
  {
    match: (l) => l.includes("type") || l.includes("work"),
    definition: "a component is a distinct object kind the artefact is; several parts of one work remain one component",
  },
];

const GENERIC_DEFINITION = "a component is one genuinely distinct kind of thing for this field; varieties of one kind are one component";

/** The counting sentence for a field name: the first family whose substring
 *  matches, else the generic sentence. Shared by the seeds and the one-time
 *  backfill so both produce identical texts. */
export function vocabDefinitionFor(name: string): string {
  const lower = name.toLowerCase();
  return VOCAB_DEFINITIONS.find((d) => d.match(lower))?.definition ?? GENERIC_DEFINITION;
}

/** One-time backfill: fill empty prompts on vocab fields with their counting
 *  definition (see `vocabDefinitionFor`). Non-empty prompts and open fields
 *  are never touched — a cleared prompt is a deliberate user choice, which the
 *  persisted done-flag (`fieldPromptDefinitionsBackfilled`) protects. */
export function seedEmptyVocabPrompts(fields: CatalogueField[]): CatalogueField[] {
  return fields.map((f) =>
    f.type === "vocab" && f.prompt.trim() === "" ? { ...f, prompt: vocabDefinitionFor(f.name) } : f,
  );
}

export const _DEF_FIELDS: CatalogueField[] = [
  { id: "f3", name: "Physical Description", type: "open", prompt: "Make a physical description of the artefact.\n\nAdditionally, if handwriting or motif can be observed and is legible, answer in a structured markdown format:\n```\nRaw text:\n{words as-is identified}\n\nEnglish Translation:\n{English translation}\n```", vocabSources: [], maxComponents: 1, netCount: null, shortlistCount: null },
  { id: "f4", name: "Obj./Work type", type: "vocab", prompt: `${vocabDefinitionFor("Obj./Work type")}.`, vocabSources: ["object-type"], maxComponents: 1, netCount: null, shortlistCount: null },
  { id: "f5", name: "Place", type: "vocab", prompt: `${vocabDefinitionFor("Place")}.`, vocabSources: ["place"], maxComponents: 1, netCount: null, shortlistCount: null },
  { id: "f6", name: "Material", type: "vocab", prompt: `${vocabDefinitionFor("Material")}.`, vocabSources: ["material"], maxComponents: 1, netCount: null, shortlistCount: null },
  { id: "f7", name: "Technique", type: "vocab", prompt: `${vocabDefinitionFor("Technique")}. Name the specific making process, never use generic terms. Review everything in <artefact_file> to evaluate the making process.`, vocabSources: ["technique"], maxComponents: 1, netCount: null, shortlistCount: null },
  { id: "f8", name: "Shape", type: "vocab", prompt: `${vocabDefinitionFor("Shape")}.`, vocabSources: ["shape"], maxComponents: 1, netCount: null, shortlistCount: null },
  { id: "f9", name: "Date/Period", type: "open", prompt: "Translate and convert to the Gregorian calendar and even if only century notation can be derived, you must express it in Gregorian (e.g., \"19th century\" → \"1800s\", \"20th century\" → \"1900s\").", vocabSources: [], maxComponents: 1, netCount: null, shortlistCount: null },
  { id: "f10", name: "Colour", type: "vocab", prompt: `${vocabDefinitionFor("Colour")}.`, vocabSources: ["colour"], maxComponents: 1, netCount: null, shortlistCount: null },
];

/** The unified artefact-analysis system prompt: the museum-cataloguing persona
 *  and observational guidance only. The XML reply contract, the dynamic
 *  per-field `<extraction>`/`<open_field>` enumeration, and the
 *  `<artefact_file>` record block are all appended by Rust at runtime from the
 *  live field config and the row's values — the reply format is app-owned and
 *  cannot be edited here (one canonical home: `build_unified_prompt`). Gated
 *  behind an Override in the UI; editing is discouraged. */
export const _DEF_ARTEFACT_ANALYSIS_SYSTEM_PROMPT_INSTRUCTION =
  "You are an experienced museum cataloguing assistant specializing in Southeast Asia artefact collections; draw on museum, art-historical, and cultural context when interpreting each object. Prioritize accurate, evidence-based description and avoid unsupported claims.\n\nAlways observe and describe the artefact using both the attached image and the metadata in <artefact_file>. Distinguish the actual object(s) from any supplementary notes or labels in the image (e.g., museum placards, curator's tags) that describe but are not the object. The reverse can also be true: a text-bearing item such as calligraphy, a manuscript, a document, or a bank note is the artefact itself when it is visually the primary subject — not a label about something else. Notes may be handwritten or in a foreign language; use them to enhance your description when clear, but prefer the object's visible physical evidence when they conflict. Do not presume an unfamiliar object's nature, identity, or function from unfamiliarity alone; describe what you can observe.";

/** Default Component Partition Prompt — the partition judge's persona +
 *  component-definition preamble (Settings → Cataloguing Fields, Override-
 *  gated). The per-field component list, the `<artefact_file>` record, and the
 *  `<components>` reply contract are appended by Rust at runtime. Deliberately
 *  example-free: worked-example pairs bias the model toward the example
 *  domains (same rule as VOCAB_DEFINITIONS above). */
export const _DEF_PARTITION_SYSTEM_PROMPT_INSTRUCTION =
  "You are an experienced museum cataloguing assistant specializing in Southeast Asia artefact collections; draw on museum, art-historical, and cultural context when interpreting each object. Prioritize accurate, evidence-based description and avoid unsupported claims.\n\nLook at the artefact image and its metadata record, then name the distinct components the artefact has for each field listed below. A component is one genuinely distinct kind of thing — never a variety of the same kind. List the most salient component first, and name as many as are really there — often there is only one. Use short descriptive phrases.";

/** Column layout shared by every seeded vocabulary source: `Term` is the
 *  identity column, `Field Name` and `Thesaurus` (NHB / Getty AAT) are shown
 *  in the file editor but unused until the user assigns a role. */
const VOCAB_TERM_COLUMNS: VocabSource["fields"] = [
  { name: "Field Name", role: "off" },
  { name: "Term", role: "term" },
  { name: "Thesaurus", role: "off" },
];

/** Build a seeded vocabulary source with the shared column layout and a fresh
 *  "never-synced" embedding status. Keeps the seven sources' structural config
 *  DRY; only the id/name vary. */
function vocab(id: string, name: string): VocabSource {
  return {
    id,
    name,
    files: [],
    fields: VOCAB_TERM_COLUMNS.map((f) => ({ ...f })),
    embedding: {
      status: "never",
      providerId: null,
      model: null,
      lastSyncedAt: null,
      rowsEmbedded: null,
      lastError: null,
    },
  };
}

/** Seeded vocabulary sources. Structural config only — `files` is empty and
 *  `embedding.status` is "never" because the source CSVs live beside the binary
 *  (not in the repo) and don't exist on a fresh install. The user re-adds the
 *  real files and syncs each source, same as any other fresh source. Ids are
 *  stable semantic strings so the seeded catalogue fields can reference them,
 *  and must never start with `vocab_`: the Rust startup migration treats a
 *  `vocab_`-prefixed LanceDB table as a legacy pre-rename artifact. */
export const _DEF_VOCAB: VocabSource[] = [
  vocab("object-type", "Object Type"),
  vocab("place", "Place"),
  vocab("material", "Material"),
  vocab("technique", "Technique"),
  vocab("subject", "Subject"),
  vocab("shape", "Shape"),
  vocab("colour", "Colour"),
];

/** Default per-file enrichment instructions — the text the "Enrich empty
 *  cells" pass follows when the file has no guidance of its own. */
export const DEFAULT_ENRICHMENT_GUIDANCE =
  "Write a concise definition (one sentence, at most 30 words) and up to 6 synonyms a cataloguer might use for the same concept. Base everything strictly on the term and its context — do not invent facts.";

/** Factory returning a fresh, deep-cloned default settings object. */
export function _DEF(): Settings {
  return {
    artefactAnalysisSystemPromptInstruction: _DEF_ARTEFACT_ANALYSIS_SYSTEM_PROMPT_INSTRUCTION,
    partitionSystemPromptInstruction: _DEF_PARTITION_SYSTEM_PROMPT_INSTRUCTION,
    // Recall-first retrieval: a wide net into the vision judge (validation
    // always runs — the embedding rank alone can't judge visual correctness).
    // These affect fresh installs only; persisted settings keep their values.
    vocabNetCount: 50,
    vocabShortlistCount: 3,
    fields: _DEF_FIELDS.map((f) => ({ ...f, vocabSources: [...f.vocabSources] })),
    vocabSources: _DEF_VOCAB.map((v) => ({ ...v, files: [...v.files], fields: [...v.fields], embedding: { ...v.embedding } })),
    providers: [] as Provider[],
    activeProvider: null,
    embeddingProviders: [] as EmbeddingProvider[],
    activeEmbeddingProvider: null,
    artefactFields: _DEF_AF.map((f) => ({ ...f })),
    // Fresh seeds already carry the definitions and the image prompt; the
    // backfills are no-ops here.
    fieldPromptDefinitionsBackfilled: true,
    imageColumnPromptBackfilled: true,
    // No release seen yet: the first startup runs the update check.
    knownLatestVersion: "",
  };
}

// Status dot colours. Concrete hex values (not tokens) because the dot's
// background is applied as a runtime inline style — the shadcn/Tailwind token
// layer can't be referenced from a plain CSS string in JS. These match the
// semantic status colours used elsewhere (muted/amber/emerald/red) so the dot
// reads consistently with Badge/StatusIndicator colours in both themes.
export const _ST: Record<string, { label: string; clr: string }> = {
  ready: { label: "Ready", clr: "#8b8ba0" },
  // Same muted grey family as "ready": queued is a transient work-list state.
  queued: { label: "Queued", clr: "#8b8ba0" },
  processing: { label: "Processing", clr: "#d97706" },
  done: { label: "Done", clr: "#10b981" },
  error: { label: "Error", clr: "#ef4444" },
  // Same muted grey as "ready"/"queued" so a cancelled row reads as "never
  // ran" rather than a failure; the distinct label disambiguates it.
  cancelled: { label: "Cancelled", clr: "#8b8ba0" },
};

/** Random id helper for client-side entities. */
export function gid(): string {
  return "_" + Math.random().toString(36).slice(2, 9);
}

/** Human-readable byte size. */
export function fmt(b: number): string {
  return b < 1024 ? b + " B" : b < 1048576 ? Math.round(b / 1024) + " KB" : (b / 1048576).toFixed(1) + " MB";
}

// Draggable Source Record geometry on the main screen, persisted in the
// settings bundle (ac_sourceLabelW / ac_imagePaneW) and applied as CSS vars —
// one home for the clamps: store clamps loads against these, the drag handlers
// clamp live (actions.dragClamp).

/** Width (px) of the field-name column inside an expanded row's Source Record. */
export const SOURCE_LABEL_W = { default: 130, min: 90, max: 400 } as const;

/** Width (px) of the image pane beside an expanded row's Source Record. */
export const IMAGE_PANE_W = { default: 210, min: 140, max: 480 } as const;

// Custom-API-format providers (see VisionProvidersSection): the user authors
// the request body, so these baselines give a working starting point per
// dialect. Each baseline speaks its dialect natively AND carries the artefact
// image: at request time (Rust's build_custom_body / build_custom_multipart)
// `{{input}}` becomes the prompt text and `{{image}}`/`{{mime}}` the image
// base64/mime; the reference body is the default seed.

/** Baseline JSON message templates a custom provider's Message field can load.
 *  Each speaks its dialect natively AND carries the artefact image: at request
 *  time `{{input}}` becomes the prompt text, `{{image}}` the image base64, and
 *  `{{mime}}` its mime type (Rust's build_custom_body). The seeded
 *  `"model": "CHANGEME"` is a placeholder to swap for the gateway's model id —
 *  custom cards have no model field of their own. */
export const CUSTOM_MESSAGE_TEMPLATES: { label: string; body: string }[] = [
  { label: "Reference (flat input)", body: '{"model": "CHANGEME", "input": "{{input}}", "image": "{{image}}", "mimeType": "{{mime}}"}' },
  {
    label: "OpenAI chat",
    body: '{\n  "model": "CHANGEME",\n  "messages": [{ "role": "user", "content": [\n    { "type": "text", "text": "{{input}}" },\n    { "type": "image_url", "image_url": { "url": "data:{{mime}};base64,{{image}}" } }\n  ]}],\n  "temperature": 0.2\n}',
  },
  {
    label: "Anthropic messages",
    body: '{\n  "model": "CHANGEME",\n  "max_tokens": 4096,\n  "messages": [{ "role": "user", "content": [\n    { "type": "image", "source": { "type": "base64", "media_type": "{{mime}}", "data": "{{image}}" } },\n    { "type": "text", "text": "{{input}}" }\n  ]}]\n}',
  },
  {
    label: "Gemini generateContent",
    body: '{\n  "model": "CHANGEME",\n  "contents": [{ "parts": [\n    { "text": "{{input}}" },\n    { "inline_data": { "mime_type": "{{mime}}", "data": "{{image}}" } }\n  ]}],\n  "generationConfig": { "temperature": 0.2 }\n}',
  },
];

/** Seed body when a provider switches to the custom API format. */
export const CUSTOM_MESSAGE_DEFAULT = CUSTOM_MESSAGE_TEMPLATES[0].body;

/** Seed rows when a custom provider switches to the multipart body: the
 *  reference form — one file field for the artefact image, one text field
 *  carrying the prompt. */
export const CUSTOM_FORM_FIELDS_DEFAULT: ProviderFormField[] = [
  { key: "image01", type: "file", value: "" },
  { key: "query", type: "text", value: "{{input}}" },
];

/** The token legend shown under both custom-body editors — one constant so
 *  the two surfaces state the same words. */
export const CUSTOM_TOKENS_HINT =
  "{{input}} = the prompt text · {{image}} = the image as base64 · {{mime}} = the image mime type";

/** Baseline JSON request bodies a custom embedding provider's Text request can
 *  load. `{{model}}` takes the model typed on the card, and `{{input}}` must be
 *  the whole value of one string: it becomes the batch of texts as a JSON
 *  array, so vocabulary sync keeps its batch size (Rust's embeddings/custom.rs). */
export const CUSTOM_EMBEDDING_TEXT_TEMPLATES: { label: string; body: string }[] = [
  { label: "OpenAI embeddings", body: '{\n  "model": "{{model}}",\n  "input": "{{input}}"\n}' },
  { label: "Named texts", body: '{\n  "model": "{{model}}",\n  "texts": "{{input}}"\n}' },
];

/** Seed body when an embedding provider switches to the custom API format. */
export const CUSTOM_EMBEDDING_TEXT_DEFAULT = CUSTOM_EMBEDDING_TEXT_TEMPLATES[0].body;

/** Baseline JSON request bodies for the image request: `{{image}}` is the
 *  artefact image as raw base64, with `{{mime}}` and `{{model}}` available. */
export const CUSTOM_EMBEDDING_IMAGE_TEMPLATES: { label: string; body: string }[] = [
  {
    label: "Data-URI input",
    body: '{\n  "model": "{{model}}",\n  "input": ["data:{{mime}};base64,{{image}}"]\n}',
  },
  {
    label: "OpenAI image",
    body: '{\n  "model": "{{model}}",\n  "input": [{ "content": [{ "type": "image_url", "image_url": { "url": "data:{{mime}};base64,{{image}}" } }] }]\n}',
  },
  { label: "Image array", body: '{\n  "model": "{{model}}",\n  "images": ["data:{{mime}};base64,{{image}}"]\n}' },
];

/** Seed body when an embedding provider switches to the custom API format. */
export const CUSTOM_EMBEDDING_IMAGE_DEFAULT = CUSTOM_EMBEDDING_IMAGE_TEMPLATES[0].body;

/** Coalesce an `ArtefactField`'s optional keys to their defaults, so a missing
 *  key never survives into a dirty check, a draft, or persisted settings.
 *  The one normalize rule every ArtefactField construction path shares. */
export function normalizeArtefactField(f: ArtefactField): ArtefactField {
  return {
    ...f,
    role: f.role ?? "value",
    description: f.description ?? "",
    prompt: f.prompt ?? "",
    includeInExport: f.includeInExport ?? true,
    useColumnLetter: f.useColumnLetter ?? false,
    column: f.column ?? "",
  };
}
