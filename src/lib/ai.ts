// Frontend wrapper around the Rust AI commands. Cataloguing runs on the Rust
// side (the renderer never contacts a provider, so no CORS). Errors propagate
// so callers can surface them — there is no demo fallback.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AiSuggestion, ArtefactField, CatalogueField, EmbeddingProvider, Provider, Settings, ThinkingEffort } from "../app/types";
import { embeddingModelStale } from "../app/vocabSettings";
import { normalizeHeader } from "./spreadsheet";

interface RawCatalogueResult {
  fieldResults: Record<string, { value: string; similarity?: number; picked?: boolean; kind?: string }[]>;
}

/** The provider payload the Rust commands accept — mirrors
 *  `src_tauri::ai::types::Provider` (camelCase serde renames there). */
interface RustProvider {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiFormat: string;
  /** `null` = off: Rust sends no thinking fields. */
  thinking: ThinkingEffort | null;
  /** Custom format only: header name carrying the API key; empty = Bearer. */
  authHeader: string;
  /** Requests-per-minute cap; 0 = unpaced. */
  requestsPerMinute: number;
  /** Custom format only: the JSON request body with an {{input}} token. */
  bodyTemplate: string;
}

function toRustProvider(provider: Provider): RustProvider {
  return {
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    model: provider.model,
    apiFormat: provider.apiFormat ?? "openai",
    thinking: provider.thinking ?? null,
    authHeader: provider.authHeader ?? "",
    requestsPerMinute: provider.requestsPerMinute ?? 0,
    bodyTemplate: provider.bodyTemplate ?? "",
  };
}

/**
 * Sentinel rejection message from the Rust side when a `catalogue_artefact`
 * call is cancelled via {@link cancelCatalogue}. Must mirror
 * `CANCEL_ERROR` in `src-tauri/src/ai.rs`. Callers distinguish a cancel from a
 * genuine failure by comparing the rejection's message against this.
 */
export const CANCEL_ERROR = "__ac_cancelled__";

/** Mirror of the Rust base-URL gate (`validated_base_url` in
 *  `src-tauri/src/ai/transport.rs`) so Save and Test Connection state the rule
 *  before anything is stored or sent — Rust enforces it again on every
 *  request. Returns the user-facing problem, or null when the address is
 *  acceptable. */
export function baseUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim().replace(/\/+$/, ""));
  } catch {
    return "Needs a valid URL starting with http:// or https://";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "Only http:// and https:// addresses are allowed";
  }
  if (url.username || url.password) {
    return "Remove the user:password part from the address";
  }
  if (!url.hostname) {
    return "Needs a valid URL starting with http:// or https://";
  }
  if (url.protocol === "http:" && !plainHttpHost(url.hostname)) {
    return "Base URL must be https:// — plain http is allowed only for localhost and LAN addresses";
  }
  return null;
}

/** True when `hostname` names localhost or a private LAN IP — the hosts a
 *  plain `http://` base URL may point at (matches `plain_http_allowed` in
 *  Rust: IPv4 loopback/link-local/RFC1918, IPv6 loopback/link-local/
 *  unique-local). */
function plainHttpHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])];
    return (
      a === 127 ||
      a === 10 ||
      (a === 192 && b === 168) ||
      (a === 172 && c >= 16 && c <= 31) ||
      (a === 169 && b === 254)
    );
  }
  if (host.includes(":")) {
    // IPv6: loopback ::1, link-local fe80::/10, unique-local fc00::/7.
    return host === "::1" || /^fe[89ab]/.test(host) || /^f[cd]/.test(host);
  }
  return false;
}

/** Shape returned by the Rust `test_connection` command. */
interface RawConnectionTest {
  ok: string;
  models: string[];
}

interface RustField {
  name: string;
  type: string;
  prompt: string;
  vocabSourceIds: string[];
  /** Distinct components the AI picks the top term for: 1 = single,
   *  2+ = one per component, 0 = unlimited. */
  maxComponents: number;
  /** Per-field retrieval-net override; null = the run's global net count. */
  netCount: number | null;
  /** Per-field shortlist override; null = the run's global shortlist count. */
  shortlistCount: number | null;
}

/** The embedding-provider payload every embedding command takes — one mapper
 *  for the catalogue run, vocabulary sync and Test Connection. The custom-only
 *  fields ride along for every format; Rust reads them only for `custom`. */
export function toRustEmbeddingProvider(provider: EmbeddingProvider) {
  return {
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    model: provider.model,
    apiFormat: provider.apiFormat ?? "openai",
    authHeader: provider.authHeader ?? "",
    requestsPerMinute: provider.requestsPerMinute ?? 0,
    textTemplate: provider.textTemplate ?? "",
    imageTemplate: provider.imageTemplate ?? "",
  };
}

interface RustArtefactColumn {
  name: string;
  prompt: string;
}

interface RustArtefact {
  record: Record<string, string>;
  imagePath: string | null;
  /** The unified artefact-analysis prompt (persona + judgement guidance).
   *  The XML field enumeration and `<artefact_file>` record block are appended
   *  by Rust. */
  artefactAnalysisSystemPrompt: string;
  /** The partition judge's preamble (persona + component-definition prose).
   *  The per-field component list, record block, and `<components>` reply
   *  contract are appended by Rust. */
  partitionSystemPrompt: string;
  /** The image column's prompt instruction — guidance for the internal
   *  `<image_description>` tag. Empty falls back to Rust's built-in wording
   *  (single fallback owner: `build_unified_prompt`). */
  imagePrompt: string;
  artefactColumns: RustArtefactColumn[];
}

/**
 * The record the AI sees: only configured Artefact File columns with
 * `includeForAI` on, matched against the sheet's headers with the parser's
 * normalization (normalizeHeader — case-insensitive, whitespace runs
 * collapsed). Unconfigured columns appear nowhere (not displayed, exported,
 * or sent to the AI); configured columns toggled off still appear in the
 * source record panel — this bound applies only to the AI payload. The Image
 * column never appears in `record` (the parser excludes it; its bytes travel
 * separately).
 */
export function recordForAI(record: Record<string, string>, artefactFields: ArtefactField[]): Record<string, string> {
  const include = new Set(artefactFields.filter((f) => f.includeForAI).map((f) => normalizeHeader(f.name)));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (include.has(normalizeHeader(k))) out[k] = v;
  }
  return out;
}

/** Per-column guidance lines for the prompt — only for columns the AI
 *  actually receives; guidance about an excluded column would be misleading. */
function aiIncludedColumns(settings: Settings): RustArtefactColumn[] {
  return (settings.artefactFields || [])
    .filter((c) => c.includeForAI)
    .map((c) => ({ name: c.name, prompt: c.prompt ?? "" }));
}

/** Ids of this field's vocab sources whose embedded index is ready for
 *  server-side retrieval (never-synced/stale/error sources resolve to
 *  nothing until the user syncs them in Settings). */
export function vocabSourceIdsForRetrieval(field: CatalogueField, settings: Settings): string[] {
  if (field.type !== "vocab") return [];
  return (field.vocabSources || []).filter((sid) => {
    const vs = settings.vocabSources.find((v) => v.id === sid);
    return !!vs && vs.embedding.status === "synced";
  });
}

/** True when a vocab source's embedded index is ready for server-side
 *  retrieval: synced, and embedded with the currently-active embedding model
 *  (an index built in another model's vector space would return meaningless
 *  cosine scores — see {@link findUnsyncedVocabField}). `vocabSourceIdsForRetrieval`
 *  omits unready sources, which would otherwise silently fall through to
 *  Rust's `else` branch in `build_combined_prompt` — the field is prompted as
 *  *unconstrained free text*, not the vocab list, since an empty
 *  `vocabSourceIds` reads as "not a vocab field" there. Cataloguing must not
 *  run against a source in this state; see `findUnsyncedVocabField`. */
function isVocabSourceReady(vs: Settings["vocabSources"][number], activeModel: string | null): boolean {
  return vs.embedding.status === "synced" && !embeddingModelStale(vs.embedding, activeModel);
}

/** Why {@link findUnsyncedVocabField} rejected a source: never synced (or
 *  content-stale/errored), or synced with a different embedding model than is
 *  now active. */
export type UnsyncedVocabReason = "not-synced" | "model-changed";

/**
 * Find the first vocab field/source pair that would silently lose its
 * controlled-vocabulary constraint if cataloguing ran right now (see
 * {@link isVocabSourceReady}). Checked once before a Parse run — mirrors the
 * "active provider required" pre-flight check — so a forgotten Sync (or a
 * just-switched embedding model) fails loudly instead of producing free-text
 * answers or meaningless cosine matches for a field that looks like a
 * controlled-vocabulary pick list everywhere else in the UI.
 */
export function findUnsyncedVocabField(settings: Settings): {
  fieldName: string;
  sourceName: string;
  reason: UnsyncedVocabReason;
  /** The model the source was embedded with, and the now-active model — set
   *  on the "model-changed" reason so the error can say both. */
  embeddedModel: string | null;
  activeModel: string | null;
} | null {
  const activeModel = activeEmbeddingProvider(settings)?.model ?? null;
  for (const field of settings.fields) {
    if (field.type !== "vocab") continue;
    for (const sid of field.vocabSources || []) {
      const vs = settings.vocabSources.find((v) => v.id === sid);
      if (!vs || isVocabSourceReady(vs, activeModel)) continue;
      return {
        fieldName: field.name || "Untitled field",
        sourceName: vs.name || "Untitled source",
        reason: vs.embedding.status === "synced" ? "model-changed" : "not-synced",
        embeddedModel: vs.embedding.model,
        activeModel,
      };
    }
  }
  return null;
}

/**
 * Vocab fields are resolved purely by embedding search against the
 * artefact-analysis description — no LLM call, no vocab list in any prompt.
 * That requires an active embedding provider; without one, a vocab field
 * would silently yield empty results. Returns the first such field so a Parse
 * run can fail loudly with a pointer to fix it, mirroring
 * {@link findUnsyncedVocabField}.
 */
export function findVocabFieldWithoutEmbedding(settings: Settings): { fieldName: string } | null {
  const hasVocabField = settings.fields.some((f) => f.type === "vocab" && (f.vocabSources || []).length > 0);
  if (!hasVocabField) return null;
  if (activeEmbeddingProvider(settings)) return null;
  const first = settings.fields.find((f) => f.type === "vocab" && (f.vocabSources || []).length > 0);
  return { fieldName: first?.name || "Untitled field" };
}

/**
 * Derive the live completions URL a provider's calls actually hit. Single
 * source of truth shared with the UI so the displayed endpoint can never
 * drift from what Rust posts to (Rust's `ApiFormat::endpoints` is the call-path
 * authority; this mirrors it). The custom family posts to the base URL
 * verbatim — the user types the full request URL.
 */
export function providerEndpoints(provider: Pick<Provider, "baseUrl" | "apiFormat">): { completions: string } {
  const base = provider.baseUrl.replace(/\/$/, "");
  switch (provider.apiFormat ?? "openai") {
    case "anthropic":
      return { completions: `${base}/v1/messages` };
    case "gemini":
      return { completions: `${base}/v1beta/interactions` };
    case "custom":
      return { completions: base };
    default:
      return { completions: `${base}/chat/completions` };
  }
}

/** Per-record pipeline position emitted by Rust onto `"ac-catalogue-progress"`
 *  at each catalogue stage start (stage list: ai.rs `stage_plan`; `step`/
 *  `total` count the run's nodes per ai.rs `node_plan`). `jobId` mirrors the
 *  invoke's `jobId` so concurrent runs can be told apart. `stage` names the
 *  node that just started; `stages` is the run's full stage plan. */
interface CatalogueProgressEvent {
  jobId: string;
  step: number;
  total: number;
  stage: string;
  stages: string[];
}

/**
 * Catalogue one artefact via the active provider. The image (when present) is
 * inlined into artefact analysis by the Rust side; the three-step XML pipeline
 * (artefact analysis vision+extraction → embedding → validation) runs entirely
 * in Rust. Returns per-field suggestions: open-ended fields carry no
 * similarity; controlled-vocab fields carry cosine `similarity`. Throws on
 * transport/HTTP errors so callers can surface them — there is no demo
 * fallback. `record` is filtered to the Artefact File columns with Include
 * for AI on before invoke (see {@link recordForAI}).
 *
 * `cancelKey` identifies this call in Rust's cancel registry (see
 * {@link cancelCatalogue}); cancelling it makes the Rust side drop the in-flight
 * reqwest future and reject this promise with {@link CANCEL_ERROR}. When
 * `onProgress` is given, it receives the row's pipeline position (step/total
 * stage counter) at each stage start, scoped to this call's `cancelKey`.
 */
export async function catalogueArtefact(
  provider: Provider,
  fields: CatalogueField[],
  record: Record<string, string>,
  imagePath: string | undefined,
  settings: Settings,
  cancelKey: string,
  onProgress?: (p: { step: number; total: number; stage: string; stages: string[] }) => void
): Promise<Record<string, AiSuggestion[]>> {
  const rustFields: RustField[] = fields.map((f) => ({
    name: f.name,
    type: f.type,
    prompt: f.prompt,
    // Vocab fields are resolved by per-field embedding search + validation on
    // the Rust side. findUnsyncedVocabField + findVocabFieldWithoutEmbedding
    // guarantee a vocab field's sources are synced AND an embedding provider
    // is active by call time.
    vocabSourceIds: vocabSourceIdsForRetrieval(f, settings),
    maxComponents: f.maxComponents,
    netCount: f.netCount ?? null,
    shortlistCount: f.shortlistCount ?? null,
  }));
  const rustArtefact: RustArtefact = {
    record: recordForAI(record, settings.artefactFields || []),
    imagePath: imagePath || null,
    // The unified artefact-analysis prompt: persona only — the reply contract
    // Rust appends the XML field enumeration and the <artefact_file> record
    // block.
    artefactAnalysisSystemPrompt: settings.artefactAnalysisSystemPromptInstruction?.trim() || "",
    // The partition judge's preamble; Rust appends the field list, record, and
    // <components> reply contract.
    partitionSystemPrompt: settings.partitionSystemPromptInstruction?.trim() || "",
    // The image column's description guidance; empty → Rust's built-in hint.
    imagePrompt:
      (settings.artefactFields || []).find((f) => f.role === "image")?.prompt?.trim() || "",
    artefactColumns: aiIncludedColumns(settings),
  };
  const embProvider = activeEmbeddingProvider(settings);
  let unlisten: UnlistenFn | undefined;
  try {
    if (onProgress) {
      // Registered before the invoke so the first stage event can't race the
      // listener; the Rust pipeline emits its first step immediately.
      unlisten = await listen<CatalogueProgressEvent>("ac-catalogue-progress", (ev) => {
        if (ev.payload.jobId === cancelKey) onProgress(ev.payload);
      });
    }
    const res = await invoke<RawCatalogueResult>("catalogue_artefact", {
      provider: toRustProvider(provider),
      fields: rustFields,
      artefact: rustArtefact,
      jobId: cancelKey,
      embeddingProvider: embProvider ? toRustEmbeddingProvider(embProvider) : null,
      netCount: settings.vocabNetCount,
      shortlistCount: settings.vocabShortlistCount,
    });
    return res.fieldResults || {};
  } finally {
    if (unlisten) unlisten();
  }
}

/**
 * Cancel an in-flight {@link catalogueArtefact} call by its `cancelKey`.
 * Idempotent: cancelling a job that already finished (or was never started) is
 * a no-op. The cancelled call rejects with {@link CANCEL_ERROR}; callers must
 * treat that sentinel as a cancellation, not a failure.
 */
export async function cancelCatalogue(cancelKey: string): Promise<void> {
  await invoke("cancel_catalogue", { jobId: cancelKey });
}

/**
 * Assemble the exact unified artefact-analysis prompt `catalogueArtefact` would
 * send as its first user turn, without making any network call. Used by the
 * Artefact File tab's prompt preview. The row's source values are produced at
 * parse time, so the record is shown as a placeholder; the image attaches as a
 * separate content block in real runs.
 *
 * Includes ALL fields (open + vocab): both emit XML blocks in the unified
 * prompt's enumeration, so the preview reflects exactly what artefact analysis
 * sends.
 */
export async function buildPromptPreview(settings: Settings): Promise<string> {
  const rustArtefact: RustArtefact = {
    record: {},
    imagePath: null,
    artefactAnalysisSystemPrompt: settings.artefactAnalysisSystemPromptInstruction?.trim() || "",
    partitionSystemPrompt: settings.partitionSystemPromptInstruction?.trim() || "",
    imagePrompt: (settings.artefactFields || []).find((f) => f.role === "image")?.prompt?.trim() || "",
    artefactColumns: [],
  };
  const columns: RustArtefactColumn[] = aiIncludedColumns(settings);
  const fields: RustField[] = (settings.fields || []).map((f) => ({
    name: f.name,
    type: f.type,
    prompt: f.prompt,
    vocabSourceIds: [],
    maxComponents: f.maxComponents,
    netCount: f.netCount ?? null,
    shortlistCount: f.shortlistCount ?? null,
  }));
  return invoke<string>("build_artefact_analysis_prompt_preview", { columns, fields, artefact: rustArtefact });
}

/**
 * Assemble the exact partition judge's prompt `catalogueArtefact` would send
 * (the second AI call, when validation is on and multi-component vocab fields
 * exist), without making any network call. Used by the Cataloguing Fields
 * tab's prompt preview. Only multi-component vocab fields are passed — that is
 * all the judge receives; the record is shown as a placeholder.
 */
export async function buildPartitionPromptPreview(settings: Settings): Promise<string> {
  const rustArtefact: RustArtefact = {
    record: {},
    imagePath: null,
    artefactAnalysisSystemPrompt: "",
    partitionSystemPrompt: settings.partitionSystemPromptInstruction?.trim() || "",
    imagePrompt: "",
    artefactColumns: [],
  };
  const fields: RustField[] = (settings.fields || [])
    .filter((f) => f.type === "vocab" && f.maxComponents !== 1)
    .map((f) => ({
      name: f.name,
      type: f.type,
      prompt: f.prompt,
      vocabSourceIds: [],
      maxComponents: f.maxComponents,
      netCount: f.netCount ?? null,
      shortlistCount: f.shortlistCount ?? null,
    }));
  return invoke<string>("build_partition_prompt_preview", { fields, artefact: rustArtefact });
}

/** Ping the provider (GET /models) to validate URL + key and fetch the model list. */
export async function testConnection(provider: Provider): Promise<RawConnectionTest> {
  const res = await invoke<RawConnectionTest>("test_connection", {
    provider: toRustProvider(provider),
  });
  return res;
}

/** Shape returned by the Rust `test_embedding_connection` command — mirrors
 *  RawConnectionTest, plus the advertised image-input subset (`null` when the
 *  catalog carries no input-modality metadata, so capability is unknown rather
 *  than absent). */
export interface RawEmbeddingConnectionTest {
  ok: string;
  models: string[];
  image_input: string[] | null;
  /** Why the selected model failed its check although the provider was
   *  reached. The list is still returned so another model can be picked. */
  error?: string;
}

/** The provider fields a Test Connection result rewrites. */
type EmbeddingTestFields = Pick<EmbeddingProvider, "model" | "modelOptions" | "imageInputModels" | "connStatus">;

/**
 * Fold one Test Connection result into a provider. The list is applied
 * whenever the provider served one — an empty `models` means no listing was
 * available, so the card keeps its list and its model. The model is kept
 * unless a fresh list excludes it. `connStatus` follows the model check: a
 * failed check still refreshes the list, it only reports `err`.
 */
export function applyEmbeddingConnectionTest(entry: EmbeddingTestFields, res: RawEmbeddingConnectionTest): EmbeddingTestFields {
  const listed = res.models.length > 0;
  return {
    model: listed && !res.models.includes(entry.model) ? "" : entry.model,
    modelOptions: listed ? res.models : (entry.modelOptions ?? []),
    imageInputModels: listed ? (res.image_input ?? null) : (entry.imageInputModels ?? null),
    connStatus: res.error ? "err" : "ok",
  };
}

/**
 * Model ids the picker may offer: when the catalog advertised input
 * modalities, only image-capable ids are usable (the pipeline embeds the
 * artefact image unconditionally, so a text-only model hard-fails every row)
 * — the strict intersection, **including empty**, so a provider with no
 * image-capable model shows an explained empty picker rather than options
 * that would all fail. Without metadata (`null`) nothing is known and the
 * full list passes through.
 */
export function embeddingModelOptions(modelOptions: string[], imageInputModels: string[] | null): string[] {
  if (!imageInputModels) return modelOptions;
  const image = new Set(imageInputModels);
  return modelOptions.filter((m) => image.has(m));
}

/** True when a model is selected but the catalog's metadata says it can't
 *  accept image input — the per-model warning state. Only fires when
 *  metadata is known; metadata-less catalogs can't warn here (the runtime
 *  image-embed error is that case's guard). */
export function selectedModelLacksImageInput(model: string, imageInputModels: string[] | null): boolean {
  return !!model && !!imageInputModels && !imageInputModels.includes(model);
}

/** Derive the live embeddings endpoint an embedding provider's calls hit —
 *  mirrors providerEndpoints for the chat provider list. A custom provider is
 *  POSTed its base URL as-is and has no model listing (empty `models`). */
export function embeddingProviderEndpoints(provider: Pick<EmbeddingProvider, "baseUrl" | "apiFormat">): { embeddings: string; models: string } {
  const base = provider.baseUrl.replace(/\/$/, "");
  switch (provider.apiFormat ?? "openai") {
    case "gemini":
      return { embeddings: `${base}/v1beta/models`, models: `${base}/v1beta/models` };
    case "custom":
      return { embeddings: base, models: "" };
    default:
      return { embeddings: base, models: `${base}/models` };
  }
}

/** Every string value in a parsed JSON body, at any depth. Keys are skipped:
 *  tokens are only substituted in values. */
function jsonStringValues(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((item) => jsonStringValues(item, out));
  else if (v && typeof v === "object") Object.values(v).forEach((item) => jsonStringValues(item, out));
  return out;
}

/**
 * The first defect in a custom embedding provider's request template, or
 * null. Rust is the authority (`embeddings::custom` raises the same rules at
 * sync time); Save runs them so the card names the defect before a sync does.
 */
export function embeddingTemplateError(kind: "text" | "image", template: string): string | null {
  const label = kind === "text" ? "Text request" : "Image request";
  if (!template.trim()) return kind === "text" ? "Needs a text request" : "Needs an image request";
  if (kind === "text" && (template.includes("{{image}}") || template.includes("{{mime}}"))) {
    return "Text request carries texts only — remove {{image}} and {{mime}}";
  }
  if (kind === "image" && template.includes("{{input}}")) {
    return "Image request can't use {{input}} — it carries an image";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(template);
  } catch {
    return `${label} must be valid JSON`;
  }
  const strings = jsonStringValues(parsed);
  if (kind === "image") {
    return strings.some((s) => s.includes("{{image}}")) ? null : 'Image request must include "{{image}}"';
  }
  if (strings.includes("{{input}}")) return null;
  return strings.some((s) => s.includes("{{input}}"))
    ? 'Text request must use {{input}} as a whole value — it becomes the batch as a JSON array'
    : 'Text request must include "{{input}}"';
}

/** Ping the embedding provider with a real 1-item embed call to validate URL +
 *  key and fetch the model list. Mirrors testConnection for the chat provider
 *  list. */
export async function testEmbeddingConnection(provider: EmbeddingProvider): Promise<RawEmbeddingConnectionTest> {
  const res = await invoke<RawEmbeddingConnectionTest>("test_embedding_connection", {
    provider: toRustEmbeddingProvider(provider),
  });
  return res;
}

/** Look up the active embedding provider object, if any. */
export function activeEmbeddingProvider(settings: Settings): EmbeddingProvider | undefined {
  if (!settings.activeEmbeddingProvider) return undefined;
  return settings.embeddingProviders.find((p) => p.id === settings.activeEmbeddingProvider);
}

/** True when a usable provider is configured and active. */
export function hasProvider(settings: Settings): boolean {
  return !!activeProvider(settings);
}

/** Look up the active provider object. */
export function activeProvider(settings: Settings): Provider | undefined {
  if (!settings.activeProvider) return undefined;
  return settings.providers.find((p) => p.id === settings.activeProvider);
}

/**
 * A settings.json moved to another install without its sibling .env arrives
 * with `connStatus: "ok"` claims whose API keys didn't come along — keys live
 * in the .env file beside settings.json, and rehydration on a miss silently
 * yields an empty key. The Test Connection button itself refuses to verify a
 * keyless provider, so such a claim is dead on arrival: degrade it to "err"
 * once at startup instead of letting the badge keep saying success. Returns
 * the same array reference when nothing needs downgrading, so callers can
 * skip no-op persistence. `err`/`untested` always pass through unchanged.
 */
export function downgradeKeylessConnOk<P extends { apiKey: string; connStatus?: "ok" | "err" | "untested" }>(providers: P[]): P[] {
  if (!providers.some((p) => p.connStatus === "ok" && !p.apiKey)) return providers;
  return providers.map((p) =>
    p.connStatus === "ok" && !p.apiKey ? { ...p, connStatus: "err" as const } : p,
  );
}
