// Vocab/field display helpers: source display names, resolved field labels,
// and the small pure lookups the settings tabs share.

import type { VocabTermEntry } from "../lib/vocab";
import type { VocabSource } from "./types";

/** Resolve a vocab source's display name (falls back to "Untitled source"). */
export function displayName(vs: VocabSource): string {
  return vs.name || "Untitled source";
}

/** Resolve a synced term's display label from its source's Label-role column,
 *  falling back to the bare term when the column isn't configured or isn't in
 *  `entry.columns` — which is exactly what happens when the configured column
 *  *is* the term column (it's excluded from `columns` since its value is
 *  already `entry.term`; see `ParsedRow.columns` in
 *  src-tauri/src/vocab_files.rs). */
export function termLabel(entry: VocabTermEntry, labelColumn: string | null): string {
  if (!labelColumn) return entry.term;
  return entry.columns[labelColumn] ?? entry.term;
}
