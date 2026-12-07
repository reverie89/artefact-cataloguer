// Frontend wrapper around the Rust vocabulary-source commands (staging,
// header detection, sync/flush, download). Mirrors lib/ai.ts's thin
// invoke() pattern — the actual file I/O, streaming parse, diffing, and
// embedding-API calls all happen in Rust (src-tauri/src/vocab_files.rs,
// src-tauri/src/embeddings.rs), since a source's files can be 15MB+/millions
// of rows and must never be held wholesale in the renderer.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { EmbeddingProvider, Provider } from "../app/types";
import { toRustEmbeddingProvider } from "./ai";

/** Result of staging one file into a source: its persisted metadata plus
 *  every column detected from its header row (the user picks which one is
 *  used for ingestion in Settings — see `VocabSource.ingestionField`). */
export interface StagedVocabFile {
  id: string;
  filename: string;
  addedDate: string;
  sizeBytes: number;
  detectedFields: string[];
  rowCount: number;
}

/** Progress/outcome of one `sync_vocab_source` run, emitted on the
 *  "ac-vocab-sync" event once per completed batch — mirrors the
 *  PipelineStageEvent bridge in App.tsx for the existing "ac-logs" stream. */
export interface VocabFileProgress {
  rowsDone: number;
  rowsTotal: number;
}
export interface VocabSyncEvent {
  sourceId: string;
  rowsDone: number;
  rowsTotal: number;
  /** `waiting` = paused for a rate-limit retry; carries `retryInSecs`, not row counts. */
  status: "syncing" | "waiting" | "done" | "error";
  error?: string;
  retryInSecs?: number;
  /** Per-file breakdown of `rowsDone`/`rowsTotal`, keyed by filename. Absent
   *  on a single-file source (no extra information beyond the source totals). */
  fileProgress?: Record<string, VocabFileProgress>;
}

/** Final tally returned when `sync_vocab_source` resolves. */
export interface VocabSyncResult {
  rowsEmbedded: number;
  rowsReused: number;
  rowsDeleted: number;
  totalRows: number;
  /** Each staged file's own parsed row count from this pass, keyed by
   *  filename — mirrored into `VocabSourceFile.rowCountLast` by the caller.
   *  With the problem-row refusal, every parsed row is synced. */
  fileRowCounts: Record<string, number>;
}

/** One row of the editable table: its cells plus Rust's read-time problem
 *  status — `""` unique, `"loser"`/`"winner"` the occurrences of a repeated
 *  term, `"no-term"` no term value. Rust sets it to compose problem rows
 *  first (and for the counts); the editor's tint is derived live from the
 *  cells instead (see `deriveRowFlags`), so it can never go stale. */
export interface VocabRow {
  cells: string[];
  dup: string;
}

/** One staged file's content for the editable table. `rows` holds every real
 *  record (fully-blank padding is dropped by the parse rule, Rust-side)
 *  capped by the caller's `limit`; the counters always describe every record
 *  on disk, so over-cap files can show honest totals without holding the
 *  full table. Duplicate records compose first, `"no-term"` records next —
 *  problem rows always lead. */
export interface VocabFileContents {
  headers: string[];
  rows: VocabRow[];
  totalRecords: number;
  usableRecords: number;
  skippedRecords: number;
  duplicateRecords: number;
}

/** The parse rule's tallies plus the written size — returned by the editor
 *  write commands (computed Rust-side, the single authority) so the file
 *  banner tracks the exact bytes just put on disk. */
export interface VocabCounts {
  totalRecords: number;
  usableRecords: number;
  skippedRecords: number;
  duplicateRecords: number;
  sizeBytes: number;
}

/** Progress/outcome of one "Enrich empty cells" run, emitted on the
 *  "ac-vocab-enrich" event per completed chunk. */
export interface VocabEnrichEvent {
  enrichKey: string;
  rowsDone: number;
  rowsTotal: number;
  status: "enriching" | "done" | "error";
  error?: string;
}

/** Result of one "Enrich empty cells" run: ALL rows in input order, with only
 *  empty target cells filled (non-empty preservation is enforced in Rust). */
export interface VocabEnrichResult {
  rows: string[][];
  filledCells: number;
  skippedRows: number;
  warnings: string[];
}

/** Stage one uploaded file into a vocabulary source: persist its bytes beside
 *  the binary and detect its header columns. No parsing/embedding yet — that
 *  happens on the next `syncVocabSource` call. */
export async function stageVocabFile(sourceId: string, filename: string, bytes: Uint8Array): Promise<StagedVocabFile> {
  return invoke<StagedVocabFile>("stage_vocab_file", { sourceId, filename, bytes: Array.from(bytes) });
}

/** Remove one staged file from a source (its persisted bytes are deleted). */
export async function removeVocabFile(sourceId: string, filename: string): Promise<void> {
  await invoke("remove_vocab_file", { sourceId, filename });
}

/** Remove a source's whole file directory and drop its LanceDB table. */
export async function deleteVocabSourceFiles(sourceId: string): Promise<void> {
  await invoke("delete_vocab_source", { sourceId });
}

/** Read one staged file's content for the editable table: the header row
 *  (per the Rust header heuristic), up to `limit` data rows, ALL columns,
 *  plus the true on-disk record count in `totalRecords`. */
export async function readVocabFile(
  sourceId: string,
  filename: string,
  termColumn: string | null,
  limit?: number
): Promise<VocabFileContents> {
  return invoke<VocabFileContents>("read_vocab_file", { sourceId, filename, termColumn, limit: limit ?? null });
}

/** Overwrite one staged `.csv` with the editor's rows (header included when
 *  the file has one). Returns the parse rule's tallies over the exact
 *  payload written, computed Rust-side — the single authority the file
 *  banner renders. */
export async function writeVocabFileCsv(
  sourceId: string,
  filename: string,
  rows: string[][],
  termColumn: string | null
): Promise<VocabCounts> {
  return invoke<VocabCounts>("write_vocab_file_csv", { sourceId, filename, rows, termColumn });
}

/** Overwrite one staged `.xlsx` with ExcelJS-written bytes. `rows` is the
 *  same payload the bytes were built from, carried so Rust can tally the
 *  parse rule without re-opening the workbook. */
export async function writeVocabFileXlsx(
  sourceId: string,
  filename: string,
  bytes: Uint8Array,
  rows: string[][],
  termColumn: string | null
): Promise<VocabCounts> {
  return invoke<VocabCounts>("write_vocab_file_xlsx", {
    sourceId,
    filename,
    bytes: Array.from(bytes),
    rows,
    termColumn,
  });
}

/** Files with a pending debounced editor write, keyed `sourceId:filename`.
 *  A sync must never read the staged bytes a pending write is about to
 *  replace — `flushPendingVocabWrites` awaits them first. */
const pendingVocabWrites = new Map<string, Promise<void>>();

export function registerPendingVocabWrite(key: string, write: Promise<void>): void {
  pendingVocabWrites.set(key, write);
  void write.finally(() => {
    if (pendingVocabWrites.get(key) === write) pendingVocabWrites.delete(key);
  });
}

/** Resolve once every pending editor write has landed on disk. */
export async function flushPendingVocabWrites(): Promise<void> {
  await Promise.allSettled([...pendingVocabWrites.values()]);
}

/**
 * LLM-fill the empty cells of a file's Enrichment columns: one chat call per
 * row that still has an empty target cell (fully-filled rows are never sent;
 * non-empty cells are never overwritten — enforced in Rust). `enrichKey`
 * (sourceId + filename) keys the progress events and cancellation. Resolves
 * with ALL rows in input order, filled where the model supplied a value.
 */
export async function enrichVocabFile(
  enrichKey: string,
  provider: Provider,
  guidance: string,
  termColumn: string,
  targetColumns: string[],
  headers: string[],
  rows: string[][],
  onProgress?: (ev: VocabEnrichEvent) => void
): Promise<VocabEnrichResult> {
  let unlisten: UnlistenFn | undefined;
  try {
    if (onProgress) {
      unlisten = await listen<VocabEnrichEvent>("ac-vocab-enrich", (ev) => {
        if (ev.payload.enrichKey === enrichKey) onProgress(ev.payload);
      });
    }
    return await invoke<VocabEnrichResult>("enrich_vocab_file", {
      enrichKey,
      provider,
      guidance,
      termColumn,
      targetColumns,
      headers,
      rows,
    });
  } finally {
    if (unlisten) unlisten();
  }
}

/** Cancel an in-flight enrich run by its enrich key. */
export async function cancelVocabEnrich(enrichKey: string): Promise<void> {
  await invoke("cancel_vocab_enrich", { enrichKey });
}

/**
 * Run (or resume) an incremental sync: stream-parse every staged file, hash
 * each row, embed only new/changed rows via `provider`, upsert into the
 * source's LanceDB table, and delete rows for removed content. `expectedFiles`
 * is the source's settings-declared file list at sync start — any expected
 * filename missing from staging fails the sync outright, so a settings.json
 * moved to a fresh install (staged bytes gone) can't diff against zero rows
 * and report success. `rebuild` (set when the embedding model changed since
 * the last sync) drops the table first so every row re-embeds in the new
 * model's vector space. `onProgress` is called once per completed batch; the
 * returned promise resolves with the final tally. Cancellable via
 * {@link cancelVocabSync} with the same `sourceId`.
 */
export async function syncVocabSource(
  sourceId: string,
  provider: EmbeddingProvider,
  fields: { name: string; includeForAI: boolean }[],
  termField: string | null,
  rebuild: boolean,
  expectedFiles: string[],
  onProgress?: (ev: VocabSyncEvent) => void
): Promise<VocabSyncResult> {
  let unlisten: UnlistenFn | undefined;
  try {
    // A pending editor write replaces the staged bytes sync is about to
    // read — land it first, or the diff (and its problem-row refusal)
    // would judge pre-edit data.
    await flushPendingVocabWrites();
    if (onProgress) {
      unlisten = await listen<VocabSyncEvent>("ac-vocab-sync", (ev) => {
        if (ev.payload.sourceId === sourceId) onProgress(ev.payload);
      });
    }
    return await invoke<VocabSyncResult>("sync_vocab_source", {
      sourceId,
      provider: toRustEmbeddingProvider(provider),
      fields,
      termField,
      expectedFiles,
      rebuild,
    });
  } finally {
    if (unlisten) unlisten();
  }
}

/** Cancel an in-flight sync for `sourceId`. Already-upserted batches stay
 *  committed — the next sync resumes from where this one left off. */
export async function cancelVocabSync(sourceId: string): Promise<void> {
  await invoke("cancel_vocab_sync", { sourceId });
}

/** Ids from `sourceIds` whose LanceDB table doesn't exist in `vocab_db` —
 *  the startup reconciliation probe for a settings.json carried over from
 *  another install: a "synced" claim whose table lives beside the old
 *  binary. */
export async function vocabMissingTables(sourceIds: string[]): Promise<string[]> {
  return invoke<string[]>("vocab_missing_tables", { sourceIds });
}

/** Drop just this source's LanceDB table (files + settings metadata are left
 *  to the caller to reset — see actions.ts flushVocabSource). */
export async function flushVocabSource(sourceId: string): Promise<void> {
  await invoke("flush_vocab_source", { sourceId });
}

/** Remove the whole vocab_db directory — every source's embedded index. */
export async function flushAllVocab(): Promise<void> {
  await invoke("flush_all_vocab");
}

/** One row of a source's synced table, for the manual vocab-picker dropdown:
 *  the term plus its other detected columns, so the picker can resolve the
 *  source's configured label column per hit (see `termLabel`, app/styles.ts). */
export interface VocabTermEntry {
  term: string;
  columns: Record<string, string>;
}

interface RustVocabTermRow {
  term: string;
  columnsJson: string;
}

/** How many terms one picker fetch may return — the window for the initial
 *  view and the cap per search. Rust clamps harder; this is the renderer's
 *  ask. */
export const PICKER_WINDOW = 100;

/** Bounded substring search over one source's synced table — a
 *  case-insensitive `contains` on the term, capped so a whole vocabulary
 *  never ships into the renderer; the empty query returns the earliest stored
 *  rows (the picker's initial window). Empty array when the source has never
 *  been synced. */
export async function searchVocabTerms(sourceId: string, query: string, limit: number): Promise<VocabTermEntry[]> {
  const rows = await invoke<RustVocabTermRow[]>("search_vocab_terms", { sourceId, query, limit });
  return rows.map((r) => {
    let columns: Record<string, string> = {};
    try {
      columns = JSON.parse(r.columnsJson) as Record<string, string>;
    } catch {
      // Malformed columns_json shouldn't hide the term itself from the picker.
    }
    return { term: r.term, columns };
  });
}
