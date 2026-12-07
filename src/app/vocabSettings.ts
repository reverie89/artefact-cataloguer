// Pure vocabulary-source settings transforms. Every vocab mutation in
// actions.ts applies these through reducer-side functional updates
// (PATCH_SETTINGS), so each write composes onto the reducer's *current*
// settings instead of a render-time snapshot — after a slow await, a
// snapshot rebuilt from stale state would clobber writes that committed
// meanwhile (patchNow in actions.ts is the enforcement point).
// No React/Tauri imports: these run anywhere and unit-test as-is.

import type { StagedVocabFile } from "../lib/vocab";
import type { Settings, VocabEmbeddingStatus, VocabSource, VocabSourceField } from "./types";
import { roleAffectsRetrieval } from "./vocabColumnRoles";

/** Fresh "never embedded" record — the seed for new sources and the reset
 *  point for Flush embeddings. A factory so callers never share one instance. */
export function emptyEmbedding(): VocabEmbeddingStatus {
  return { status: "never", providerId: null, model: null, lastSyncedAt: null, rowsEmbedded: null, lastError: null };
}

/** A synced index is stale once the content or column config beneath it has
 *  changed; every other status is left alone. */
export function markStaleIfSynced(e: VocabEmbeddingStatus): VocabEmbeddingStatus {
  return e.status === "synced" ? { ...e, status: "stale" } : e;
}

/** Startup reconciliation of a persisted embedding claim against whether the
 *  source's LanceDB table actually exists on this machine. A claim the table
 *  can't back is downgraded, never upgraded: `"synced"` + missing table (a
 *  settings.json moved from another install) lands stale; a stranded
 *  `"syncing"` — an interrupted or unrecorded sync whose completion write was
 *  lost, never a live one (live syncs are tracked by transient
 *  `vocabSyncProgress`) — lands stale when the table exists (completeness
 *  unproven; row reuse keeps the prompted re-sync cheap) and never when it
 *  doesn't (nothing usable was written). `"synced"` with the table present,
 *  and every other status, passes through untouched. */
export function reconcileEmbedding(e: VocabEmbeddingStatus, tableExists: boolean): VocabEmbeddingStatus {
  if (tableExists) return e.status === "syncing" ? { ...e, status: "stale" } : e;
  return e.status === "syncing" ? emptyEmbedding() : markStaleIfSynced(e);
}

/** Whether a synced index was embedded with a different model than the one
 *  currently active — its vectors live in the old model's space, so retrieval
 *  against them would be meaningless. Derived at render/pre-flight time, never
 *  persisted: switching the model back re-freshens the source with no re-sync,
 *  and the persisted `"stale"` status stays reserved for content drift. The
 *  model string is compared, not the provider id — recreating a provider
 *  config with the same model yields the same vectors. */
export function embeddingModelStale(e: VocabEmbeddingStatus, activeModel: string | null): boolean {
  return e.status === "synced" && !!e.model && !!activeModel && e.model !== activeModel;
}

/** Whether the inputs a sync embeds differ between the source snapshot a pass
 *  started from and the live source at its completion. Filenames stand in for
 *  file content (the editor writes through, but a sync snapshots at start), so
 *  a mid-sync file add/remove or a term/enrich role change means the finished
 *  index doesn't describe the source as it now stands and completion must land
 *  stale, not synced. Display-only config (name, label roles) never affects
 *  embeddings and isn't compared. */
export function syncInputsChanged(before: VocabSource, after: VocabSource): boolean {
  if (before.files.length !== after.files.length) return true;
  const afterNames = new Set(after.files.map((f) => f.filename));
  if (before.files.some((f) => !afterNames.has(f.filename))) return true;
  if (before.fields.length !== after.fields.length) return true;
  return before.fields.some(
    (f, i) =>
      f.name !== after.fields[i].name ||
      roleAffectsRetrieval(f.role) !== roleAffectsRetrieval(after.fields[i].role),
  );
}

/** Why the source's Sync button cannot run, or null when it can: files must
 *  exist, an embedding provider must be active, and the user must have
 *  assigned the Term role — nothing assigns one for them, and without it the
 *  Rust sync would refuse the source outright. */
export function vocabSyncBlockReason(source: VocabSource, hasActiveEmbeddingProvider: boolean): string | null {
  if (!source.files.length) return "Add at least one file first";
  if (!hasActiveEmbeddingProvider) return "Add and activate an embedding provider in Settings → Model Providers first";
  if (!source.fields.some((f) => f.role === "term")) return "Assign the Term role to a column first";
  return null;
}

/** One friendly sentence for a sync failure, classified from the raw error
 *  string's wording (HTTP status from `ai/transport.rs`, transport wording
 *  from `embeddings/provider.rs`, file wording from `vocab_files.rs`). The
 *  untruncated raw error stays in Logs; the card only shows the hint. */
export function vocabSyncErrorHint(message: string): string {
  if (/HTTP 40[13]:/.test(message)) return "The embedding provider rejected the API key — check it in Model Providers.";
  if (/HTTP 429:/.test(message)) return "The embedding provider rate-limited the request — wait a bit and sync again.";
  if (/HTTP 5\d\d:/.test(message)) return "The embedding provider had a server error — try again shortly.";
  if (/timed out|timeout/i.test(message)) return "The request timed out — check your connection and try again.";
  if (/request failed|dns error|connection/i.test(message)) return "Couldn't reach the embedding provider — check your connection.";
  if (/read failed|read header|read sheet|not a readable spreadsheet/.test(message)) return "A vocab file couldn't be read — export it as .xlsx or .csv and re-upload.";
  if (/parse failed|not valid JSON/.test(message)) return "The provider sent a reply the app couldn't parse.";
  return "An unexpected error occurred — see Logs for details.";
}

/** Immutably map one source by id; unrelated sources pass through untouched
 *  (and an unknown id is a no-op, never a dropped source). */
export function updateVocabSource(settings: Settings, id: string, fn: (v: VocabSource) => VocabSource): Settings {
  return { ...settings, vocabSources: settings.vocabSources.map((v) => (v.id === id ? fn(v) : v)) };
}

/** The empty source seeded by "Add vocabulary source" — into both the draft
 *  and persisted settings so later staged files have a real id to land under. */
export function newVocabSource(id: string): VocabSource {
  return { id, name: "", files: [], fields: [], embedding: emptyEmbedding() };
}

/** Merge freshly staged files (+ their newly-detected columns) into a source,
 *  marking a synced index stale. Composes: two calls in a row keep both
 *  batches because it reads only the passed-in source. Detected columns arrive
 *  as Unused — no role is ever assigned here; the user picks Term (and the
 *  rest) from the file table's header, and sync stays blocked until they do. */
export function sourceWithAddedFiles(v: VocabSource, staged: StagedVocabFile[]): VocabSource {
  const files = [...v.files, ...staged.map((s) => ({ id: s.id, filename: s.filename, addedDate: s.addedDate, sizeBytes: s.sizeBytes, rowCountLast: s.rowCount }))];
  const existingNames = new Set(v.fields.map((f) => f.name));
  const newFieldNames = new Set(staged.flatMap((s) => s.detectedFields));
  const fresh: VocabSourceField[] = [...newFieldNames]
    .filter((n) => !existingNames.has(n))
    .map((name) => ({ name, role: "off" as const }));
  return { ...v, files, fields: [...v.fields, ...fresh], embedding: markStaleIfSynced(v.embedding) };
}

/** Drop one staged file's record from a source, marking a synced index stale.
 *  Rust-side byte deletion happens before this; unknown filenames no-op. */
export function sourceWithRemovedFile(v: VocabSource, filename: string): VocabSource {
  return { ...v, files: v.files.filter((f) => f.filename !== filename), embedding: markStaleIfSynced(v.embedding) };
}

/** Remove a deleted source and prune every catalogue-field reference to it,
 *  so fields don't dangle ids pointing at a gone LanceDB table/file dir. */
export function withoutVocabSource(settings: Settings, id: string): Settings {
  return {
    ...settings,
    vocabSources: settings.vocabSources.filter((v) => v.id !== id),
    fields: settings.fields.map((f) => ({ ...f, vocabSources: f.vocabSources.filter((sid) => sid !== id) })),
  };
}

/** Reorder persisted sources to the given id sequence (drag result). Ids not
 *  present in settings are ignored, matching reorderVocab's draft-only guard. */
export function withReorderedVocabSources(settings: Settings, ids: string[]): Settings {
  const byId = new Map(settings.vocabSources.map((v) => [v.id, v] as const));
  const reordered = ids.map((id) => byId.get(id)).filter((v): v is VocabSource => !!v);
  return { ...settings, vocabSources: reordered };
}
