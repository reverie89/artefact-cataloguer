// Derivations over a vocabulary source's column roles — the single authority
// for what a `VocabSourceField.role` means downstream. The Rust contract
// stays in the old shape (per-column `includeForAI` + a `term_field` name),
// so everything the sync/enrichment calls send is derived here, never
// stored: roles are the only source of truth.

import type { VocabColumnRole, VocabSource, VocabSourceField } from "./types";

/** The source's term (identity) column, or null when none is assigned — no
 *  fallback picks one; sync then refuses the source until the user assigns
 *  it from a file table's header. */
export function termField(source: VocabSource): VocabSourceField | null {
  return source.fields.find((f) => f.role === "term") ?? null;
}

/** The term column's NAME for `sync_vocab_source`'s `termField` argument. */
export function termFieldName(source: VocabSource): string | null {
  return termField(source)?.name ?? null;
}

/** Enrichment columns, in config order — the LLM's fill targets and, with
 *  the term, the columns that feed the term's embedding text. */
export function enrichFields(source: VocabSource): VocabSourceField[] {
  return source.fields.filter((f) => f.role === "enrich");
}

/** The label column for the cataloguing dropdown, or null (the resolved term
 *  is then shown plain). */
export function labelField(source: VocabSource): string | null {
  return source.fields.find((f) => f.role === "label")?.name ?? null;
}

/** Whether a role participates in retrieval (embeds + stales the index):
 *  term and enrich do; label is display-only; off is unused. */
export function roleAffectsRetrieval(role: VocabColumnRole): boolean {
  return role === "term" || role === "enrich";
}

/** The sync command's field list in the Rust contract's shape: a column
 *  reaches the embedding exactly when it is the term or an enrich column. */
export function toRustSyncFields(
  source: VocabSource
): { name: string; includeForAI: boolean }[] {
  return source.fields.map((f) => ({
    name: f.name,
    includeForAI: roleAffectsRetrieval(f.role),
  }));
}
