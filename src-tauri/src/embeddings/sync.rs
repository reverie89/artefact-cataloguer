//! Vocab-sync pipeline: hashes staged rows into stable row ids, diffs them
//! against the persisted table, embeds only new/changed rows in batches,
//! upserts/deletes them, and streams `ac-vocab-sync` progress events.

use arrow_array::types::Float32Type;
use arrow_array::{FixedSizeListArray, RecordBatch, RecordBatchIterator, StringArray};
use arrow_schema::{DataType, Schema};
use lancedb::Table as LanceDbTable;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

use crate::vocab_files::{
    declared_files, find_missing_staged, list_source_files, parse_source_file, VocabSourceField,
};

use super::provider::{embed_texts_with, EmbedControl, EmbeddingProvider, EMBED_BATCH_SIZE};
use super::store::{
    connect_db, drop_table_if_exists, existing_hashes, open_table_if_exists, sql_quote, table_name,
    table_schema,
};
use crate::ai::Wait;

const SYNC_EVENT: &str = "ac-vocab-sync";

/// Sentinel error a cancelled sync resolves with; the renderer treats it as a
/// cancelled status, not a failure.
pub(crate) const SYNC_CANCELLED: &str = "__ac_vocab_sync_cancelled__";

struct DiffedRow {
    term_key: String,
    term: String,
    columns_json: String,
    embed_text: String,
    row_hash: String,
    source_file: String,
}

/// Result of one `sync_vocab_source` run.
#[derive(Serialize)]
pub struct SyncResult {
    #[serde(rename = "rowsEmbedded")]
    pub rows_embedded: usize,
    #[serde(rename = "rowsReused")]
    pub rows_reused: usize,
    #[serde(rename = "rowsDeleted")]
    pub rows_deleted: usize,
    #[serde(rename = "totalRows")]
    pub total_rows: usize,
    /// Each staged file's own raw row count from this parse, keyed by filename
    /// — display-only, mirrored into `VocabSourceFile.rowCountLast` by the caller.
    /// With the problem-row refusal upstream, every parsed row is synced, so
    /// one map is the whole truth.
    #[serde(rename = "fileRowCounts")]
    pub file_row_counts: HashMap<String, usize>,
}

#[derive(Serialize, Clone)]
struct SyncProgressEvent {
    #[serde(rename = "sourceId")]
    source_id: String,
    #[serde(rename = "rowsDone")]
    rows_done: usize,
    #[serde(rename = "rowsTotal")]
    rows_total: usize,
    /// `syncing` | `waiting` (rate-limit retry pause; carries `retry_in_secs`
    /// and no row counts) | `done` | `error`.
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(rename = "retryInSecs", skip_serializing_if = "Option::is_none")]
    retry_in_secs: Option<u64>,
    /// Per-file breakdown of the source-wide `rows_done`/`rows_total`, keyed by
    /// filename. `total` is every row of that file; `done` counts the rows
    /// already in the index (reused from earlier passes) plus those embedded so
    /// far, so a resumed sync starts where the last one stopped.
    #[serde(rename = "fileProgress", skip_serializing_if = "Option::is_none")]
    file_progress: Option<HashMap<String, FileProgress>>,
}

#[derive(Serialize, Clone)]
struct FileProgress {
    #[serde(rename = "rowsDone")]
    rows_done: usize,
    #[serde(rename = "rowsTotal")]
    rows_total: usize,
}

/// Result of `diff_parsed_files`: the rows to sync plus the per-file parsed
/// tally (keyed by filename). With the problem-row refusal, every parsed row
/// is synced, so one tally is the whole truth.
struct DiffedRows {
    rows: Vec<DiffedRow>,
    found: HashMap<String, usize>,
}

/// Hash of the fields config (name + include-for-AI flags), folded into every
/// row hash so toggling an Include-for-AI flag forces a re-embed even though
/// the source bytes didn't change.
fn fields_config_hash(fields: &[VocabSourceField]) -> String {
    let mut sorted: Vec<(&str, bool)> = fields
        .iter()
        .map(|f| (f.name.as_str(), f.include_for_ai))
        .collect();
    sorted.sort();
    let repr = sorted
        .iter()
        .map(|(n, i)| format!("{n}={i}"))
        .collect::<Vec<_>>()
        .join("\u{1}");
    blake3::hash(repr.as_bytes()).to_hex().to_string()
}

/// Compose a row's embedding text: the term first, then the include-for-AI
/// (Enrichment) column values — all non-empty parts joined with ". ". The
/// term leads so the prefix strip in `store::candidate_context` recovers
/// exactly the tail as the judge's context line.
fn compose_embed_text(term: &str, include_cols: &[String]) -> String {
    std::iter::once(term.to_string())
        .chain(include_cols.iter().cloned())
        .filter(|s| !s.trim().is_empty())
        .collect::<Vec<_>>()
        .join(". ")
}

/// One row's content hash: the term + columns JSON + the fields-config hash.
/// Any content or config change moves the hash, so the reuse diff re-embeds
/// exactly the rows whose embeddings must change.
fn row_hash(term: &str, columns_json: &str, fch: &str) -> String {
    let raw = format!("{term}\u{1}{columns_json}");
    blake3::hash(format!("{raw}\u{1}{fch}").as_bytes())
        .to_hex()
        .to_string()
}

/// Stream-parse every staged file and check the source is clean: no record
/// without a term value, no repeated term key across its files. While either
/// holds, sync refuses with the offenders named — exactly the condition the
/// file editor's banner shows, so "the banner is gone" and "sync may run"
/// are one fact, not two opinions. `parse_source_file` already dropped
/// fully-blank records and counted no-term ones (the parse rule); the empty
/// key a whitespace-only term would produce cannot occur here.
///
/// `expected_files` is the source's settings-declared file list, snapshotted
/// by the renderer at sync start. Before diffing, every expected filename
/// must be present in the staging directory: a settings.json moved to a fresh
/// install arrives with the list but not the staged bytes, and treating that
/// as "no files" would either produce a vacuous "successful" sync or — when
/// the table survived but the bytes didn't — delete every embedded row.
/// Only expected files are diffed, whatever else sits in the directory.
///
/// `term_field` doesn't need folding into `fields_config_hash`: changing it
/// changes which column supplies `term` *and* which column is excluded from
/// `columns`/`columns_json` (see `vocab_files::parse_source_file`), so every
/// affected row's `row_hash` already differs — the existing diff naturally
/// treats the old term_keys as deleted and the new ones as fresh.
fn diff_rows(
    source_id: &str,
    expected_files: &[String],
    fields: &[VocabSourceField],
    term_field: Option<&str>,
) -> Result<DiffedRows, String> {
    let files = list_source_files(source_id)?;
    let staged: Vec<String> = files.iter().map(|(name, _)| name.clone()).collect();
    let missing = find_missing_staged(expected_files, &staged);
    if !missing.is_empty() {
        return Err(format!(
            "staged files missing: {} — re-add the source's files in Settings, then sync again",
            missing.join(", ")
        ));
    }
    // Only the declared files are source data; a save's temp file or an
    // Office lock file sitting beside them is never parsed.
    let files = declared_files(files, expected_files);
    diff_parsed_files(files, fields, term_field)
}

/// One repeated term key for the refusal: the display term, how many records
/// carry it, and which files they sit in (first-seen order).
struct DupTerm {
    term: String,
    count: usize,
    files: Vec<String>,
}

/// Refuse with every offender named — per-file no-term counts first, then
/// the repeated terms (capped, so a pathological file cannot build an
/// unbounded message). The remedy names the editor surface where the amber
/// rows live.
fn problem_refusal(no_term: &[(String, usize)], dups: &HashMap<String, DupTerm>) -> String {
    let mut parts: Vec<String> = no_term
        .iter()
        .map(|(f, n)| format!("\"{f}\": {n} rows have no term value"))
        .collect();
    let mut listed: Vec<&DupTerm> = dups.values().collect();
    listed.sort_by(|a, b| a.term.cmp(&b.term));
    if !listed.is_empty() {
        let shown = listed.len().min(5);
        let items = listed[..shown]
            .iter()
            .map(|d| format!("\"{}\" ×{} ({})", d.term, d.count, d.files.join(", ")))
            .collect::<Vec<_>>()
            .join(", ");
        let label = if listed.len() == 1 {
            "duplicate term"
        } else {
            "duplicate terms"
        };
        let more = listed.len() - shown;
        parts.push(if more > 0 {
            format!("{label}: {items} +{more} more")
        } else {
            format!("{label}: {items}")
        });
    }
    format!(
        "{} — cannot sync until these rows are fixed",
        parts.join("; ")
    )
}

/// The parse-and-check core of [`diff_rows`], split from the staging lookup
/// so tests can drive it against temp files. Rows are hashed with the
/// current fields-config, so toggling an Include-for-AI flag correctly
/// forces a re-embed even though the source bytes didn't change.
fn diff_parsed_files(
    files: Vec<(String, PathBuf)>,
    fields: &[VocabSourceField],
    term_field: Option<&str>,
) -> Result<DiffedRows, String> {
    let fch = fields_config_hash(fields);
    let include: HashSet<&str> = fields
        .iter()
        .filter(|f| f.include_for_ai)
        .map(|f| f.name.as_str())
        .collect();

    let mut by_key: HashMap<String, DiffedRow> = HashMap::new();
    let mut dups: HashMap<String, DupTerm> = HashMap::new();
    let mut found: HashMap<String, usize> = HashMap::new();
    let mut no_term: Vec<(String, usize)> = Vec::new();
    for (filename, path) in files {
        let parsed = parse_source_file(&path, &filename, term_field)?;
        if parsed.no_term_records > 0 {
            no_term.push((filename.clone(), parsed.no_term_records));
        }
        found.insert(filename.clone(), parsed.rows.len());
        for row in parsed.rows {
            let term_key = row.term.trim().to_lowercase();
            let columns_map: serde_json::Map<String, Value> = row
                .columns
                .iter()
                .map(|(k, v)| (k.clone(), Value::String(v.clone())))
                .collect();
            let columns_json = serde_json::to_string(&columns_map).unwrap_or_default();
            let include_cols: Vec<String> = row
                .columns
                .iter()
                .filter(|(k, _)| include.contains(k.as_str()))
                .map(|(_, v)| v.clone())
                .collect();
            let embed_text = compose_embed_text(&row.term, &include_cols);
            let row_hash = row_hash(&row.term, &columns_json, &fch);
            if let Some(existing) = by_key.get(&term_key) {
                let entry = dups.entry(term_key.clone()).or_insert_with(|| DupTerm {
                    term: existing.term.clone(),
                    count: 1,
                    files: vec![existing.source_file.clone()],
                });
                entry.count += 1;
                if !entry.files.contains(&filename) {
                    entry.files.push(filename.clone());
                }
            }
            by_key.insert(
                term_key.clone(),
                DiffedRow {
                    term_key,
                    term: row.term,
                    columns_json,
                    embed_text,
                    row_hash,
                    source_file: row.source_file,
                },
            );
        }
    }
    if !no_term.is_empty() || !dups.is_empty() {
        return Err(problem_refusal(&no_term, &dups));
    }
    Ok(DiffedRows {
        rows: by_key.into_values().collect(),
        found,
    })
}

/// Run (or resume) an incremental sync: diff staged files against the table,
/// embed only new/changed rows, upsert them, and delete rows whose content is
/// gone. Emits `ac-vocab-sync` progress once per batch. Cancellable via
/// `cancel_vocab_sync` — already-upserted batches stay committed, so a
/// cancelled sync safely resumes from the diff next time.
///
/// `rebuild` marks a sync after an embedding-model switch: stored vectors live
/// in the old model's space (and its width may differ from the new model's),
/// so the table is dropped and every row re-embedded fresh. The staged files
/// are untouched, so a failed or cancelled rebuild just rebuilds again next
/// sync.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_sync(
    app: &AppHandle,
    source_id: &str,
    provider: &EmbeddingProvider,
    fields: &[VocabSourceField],
    term_field: Option<&str>,
    expected_files: &[String],
    rebuild: bool,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<SyncResult, String> {
    let name = table_name(source_id);
    let diffed = diff_rows(source_id, expected_files, fields, term_field)?;
    let fresh = diffed.rows;

    let db = connect_db().await?;
    if rebuild {
        drop_table_if_exists(&db, &name).await?;
    }
    let existing = existing_hashes(&db, &name).await?;

    let fresh_keys: HashSet<&str> = fresh.iter().map(|r| r.term_key.as_str()).collect();
    let deleted: Vec<&str> = existing
        .keys()
        .filter(|k| !fresh_keys.contains(k.as_str()))
        .map(|k| k.as_str())
        .collect();

    let mut to_embed = Vec::new();
    let mut reused = 0usize;
    for row in &fresh {
        match existing.get(&row.term_key) {
            Some(h) if *h == row.row_hash => reused += 1,
            _ => to_embed.push(row),
        }
    }

    // Progress counts the whole source: rows already indexed (reused) are done
    // from the start, so a resumed sync continues rather than restarting at 0.
    let total = fresh.len();
    let to_embed_keys: HashSet<&str> = to_embed.iter().map(|r| r.term_key.as_str()).collect();
    let (rows_by_file, mut done_by_file) = file_tallies(&fresh, &diffed.found, &to_embed_keys);
    let emit = |embedded: usize,
                status: &'static str,
                error: Option<String>,
                done_by_file: &HashMap<String, usize>| {
        let file_progress = Some(
            rows_by_file
                .iter()
                .map(|(f, &t)| {
                    (
                        f.clone(),
                        FileProgress {
                            rows_done: *done_by_file.get(f).unwrap_or(&0),
                            rows_total: t,
                        },
                    )
                })
                .collect(),
        );
        let _ = app.emit(
            SYNC_EVENT,
            SyncProgressEvent {
                source_id: source_id.to_string(),
                rows_done: reused + embedded,
                rows_total: total,
                status,
                error,
                retry_in_secs: None,
                file_progress,
            },
        );
    };
    let emit_wait = |wait: Wait| {
        let _ = app.emit(
            SYNC_EVENT,
            SyncProgressEvent {
                source_id: source_id.to_string(),
                rows_done: 0,
                rows_total: 0,
                status: "waiting",
                error: None,
                retry_in_secs: Some(wait.secs),
                file_progress: None,
            },
        );
    };
    emit(0, "syncing", None, &done_by_file);

    let mut table: Option<LanceDbTable> = None;
    let mut dimensions: u32 = 0;
    let mut embedded = 0usize;

    for chunk in to_embed.chunks(EMBED_BATCH_SIZE) {
        if cancel_flag.load(Ordering::SeqCst) {
            emit(
                embedded,
                "error",
                Some("cancelled".to_string()),
                &done_by_file,
            );
            return Err(SYNC_CANCELLED.to_string());
        }
        let texts: Vec<String> = chunk.iter().map(|r| r.embed_text.clone()).collect();
        let control = EmbedControl {
            cancel: Some(cancel_flag.as_ref()),
            on_wait: Some(&emit_wait),
        };
        let vectors = match embed_texts_with(provider, &texts, control).await {
            Ok(v) => v,
            Err(_) if cancel_flag.load(Ordering::SeqCst) => {
                emit(
                    embedded,
                    "error",
                    Some("cancelled".to_string()),
                    &done_by_file,
                );
                return Err(SYNC_CANCELLED.to_string());
            }
            Err(e) => {
                // Batches already upserted stay; the next sync resumes by hash.
                let e = format!(
                    "{e} ({} of {total} rows saved; sync again to resume)",
                    reused + embedded
                );
                emit(embedded, "error", Some(e.clone()), &done_by_file);
                return Err(e);
            }
        };
        if dimensions == 0 {
            dimensions = vectors.first().map(|v| v.len()).unwrap_or(0) as u32;
            if dimensions == 0 {
                let e = "embedding call returned no vector".to_string();
                emit(embedded, "error", Some(e.clone()), &done_by_file);
                return Err(e);
            }
        }
        let schema = table_schema(dimensions as i32);
        let now = epoch_now();
        let batch = build_record_batch(&schema, chunk, &vectors, &now)?;
        // Upsert this batch: reuse the already-open table, else open the
        // persisted one, else create it on the first sync (the batch IS the
        // initial insert, so only the existing-table paths merge).
        let existing = match table.take() {
            Some(t) => Some(t),
            None => open_table_if_exists(&db, &name).await?,
        };
        table = Some(match existing {
            Some(t) => {
                let iter = RecordBatchIterator::new(vec![Ok(batch)].into_iter(), schema.clone());
                let mut mi = t.merge_insert(&["term_key"]);
                mi.when_matched_update_all(None)
                    .when_not_matched_insert_all();
                mi.execute(Box::new(iter))
                    .await
                    .map_err(|e| e.to_string())?;
                t
            }
            None => db
                .create_table(&name, vec![batch])
                .execute()
                .await
                .map_err(|e| e.to_string())?,
        });

        embedded += chunk.len();
        for r in chunk {
            *done_by_file.entry(r.source_file.clone()).or_insert(0) += 1;
        }
        emit(embedded, "syncing", None, &done_by_file);
    }

    // Delete rows whose content is gone, and prune per removed rows even if
    // nothing needed (re-)embedding this pass.
    let mut deleted_count = 0usize;
    if !deleted.is_empty() {
        let t = match table {
            Some(t) => Some(t),
            None => open_table_if_exists(&db, &name).await?,
        };
        if let Some(t) = t {
            let filter = format!(
                "term_key IN ({})",
                deleted
                    .iter()
                    .map(|k| sql_quote(k))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            t.delete(&filter).await.map_err(|e| e.to_string())?;
            deleted_count = deleted.len();
            table = Some(t);
        }
    }
    let _ = table;

    emit(embedded, "done", None, &done_by_file);
    Ok(SyncResult {
        rows_embedded: embedded,
        rows_reused: reused,
        rows_deleted: deleted_count,
        total_rows: fresh.len(),
        file_row_counts: diffed.found,
    })
}

/// Per-file `(rows, rows already indexed)`: every row of a file counts toward
/// its total, and those not pending an embed count as done from the start.
/// Files with no rows still appear (0/0) so they stay in the per-file view.
fn file_tallies(
    rows: &[DiffedRow],
    found: &HashMap<String, usize>,
    pending: &HashSet<&str>,
) -> (HashMap<String, usize>, HashMap<String, usize>) {
    let mut total: HashMap<String, usize> = found.keys().map(|f| (f.clone(), 0)).collect();
    let mut done = total.clone();
    for row in rows {
        *total.entry(row.source_file.clone()).or_insert(0) += 1;
        if !pending.contains(row.term_key.as_str()) {
            *done.entry(row.source_file.clone()).or_insert(0) += 1;
        }
    }
    (total, done)
}

fn build_record_batch(
    schema: &Arc<Schema>,
    rows: &[&DiffedRow],
    vectors: &[Vec<f32>],
    now: &str,
) -> Result<RecordBatch, String> {
    let dim = match schema
        .field_with_name("vector")
        .map(|f| f.data_type().clone())
    {
        Ok(DataType::FixedSizeList(_, w)) => w,
        _ => return Err("bad vector schema".to_string()),
    };
    let term_key = StringArray::from(rows.iter().map(|r| r.term_key.clone()).collect::<Vec<_>>());
    let term = StringArray::from(rows.iter().map(|r| r.term.clone()).collect::<Vec<_>>());
    let columns_json = StringArray::from(
        rows.iter()
            .map(|r| r.columns_json.clone())
            .collect::<Vec<_>>(),
    );
    let embed_text = StringArray::from(
        rows.iter()
            .map(|r| r.embed_text.clone())
            .collect::<Vec<_>>(),
    );
    let row_hash = StringArray::from(rows.iter().map(|r| r.row_hash.clone()).collect::<Vec<_>>());
    let source_file = StringArray::from(
        rows.iter()
            .map(|r| r.source_file.clone())
            .collect::<Vec<_>>(),
    );
    let updated_at = StringArray::from(vec![now.to_string(); rows.len()]);
    let vector = FixedSizeListArray::from_iter_primitive::<Float32Type, _, _>(
        vectors.iter().map(|v| Some(v.iter().map(|f| Some(*f)))),
        dim,
    );
    RecordBatch::try_new(
        schema.clone(),
        vec![
            Arc::new(term_key),
            Arc::new(term),
            Arc::new(columns_json),
            Arc::new(embed_text),
            Arc::new(row_hash),
            Arc::new(vector),
            Arc::new(source_file),
            Arc::new(updated_at),
        ],
    )
    .map_err(|e| e.to_string())
}

/// Unix-epoch seconds string — the `updated_at` stamp for table rows and
/// sidecar entries alike.
pub(crate) fn epoch_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn drow(key: &str, file: &str) -> DiffedRow {
        DiffedRow {
            term_key: key.into(),
            term: key.into(),
            columns_json: String::new(),
            embed_text: String::new(),
            row_hash: String::new(),
            source_file: file.into(),
        }
    }

    #[test]
    fn resumed_progress_counts_indexed_rows_as_done() {
        let rows = [drow("a", "x.csv"), drow("b", "x.csv"), drow("c", "y.csv")];
        let found: HashMap<String, usize> = [
            ("x.csv".to_string(), 2),
            ("y.csv".to_string(), 1),
            ("z.csv".to_string(), 0),
        ]
        .into();
        let pending: HashSet<&str> = ["b", "c"].into();
        let (total, done) = file_tallies(&rows, &found, &pending);
        assert_eq!(total["x.csv"], 2);
        assert_eq!(done["x.csv"], 1);
        assert_eq!((total["y.csv"], done["y.csv"]), (1, 0));
        assert_eq!((total["z.csv"], done["z.csv"]), (0, 0));
    }

    /// Write `(filename, body)` pairs into a fresh temp dir and return them
    /// as declared files for [`diff_parsed_files`].
    fn staged_files(dir: &std::path::Path, bodies: &[(&str, &str)]) -> Vec<(String, PathBuf)> {
        std::fs::create_dir_all(dir).unwrap();
        bodies
            .iter()
            .map(|(name, body)| {
                let path = dir.join(name);
                std::fs::write(&path, body).unwrap();
                (name.to_string(), path)
            })
            .collect()
    }

    #[test]
    fn compose_embed_text_joins_term_and_context_columns() {
        assert_eq!(
            compose_embed_text("bowl", &["round".to_string()]),
            "bowl. round"
        );
        // Blank columns drop out; order is term first, then columns.
        assert_eq!(
            compose_embed_text("bowl", &["".to_string(), "round".to_string()]),
            "bowl. round"
        );
        assert_eq!(compose_embed_text("bowl", &[]), "bowl");
    }

    /// The format-stability guarantee: a row whose content and fields config
    /// are unchanged must hash byte-identically to the long-standing formula,
    /// or an app upgrade would silently re-embed every source.
    #[test]
    fn row_hash_matches_the_long_standing_formula() {
        let term = "hand weaving";
        let columns_json = r#"{"Thesaurus":"NHB"}"#;
        let fch = "abc123";
        let expected = blake3::hash(format!("{term}\u{1}{columns_json}\u{1}{fch}").as_bytes())
            .to_hex()
            .to_string();
        assert_eq!(row_hash(term, columns_json, fch), expected);
        // Any content change moves the hash.
        assert_ne!(row_hash(term, r#"{"Thesaurus":"AAT"}"#, fch), expected);
    }

    /// The sync result's serialized shape is a cross-boundary contract with
    /// `VocabSyncResult` (src/lib/vocab.ts): every field the TS type reads as
    /// required must always be present — a `skip_serializing_if` here made
    /// `result.enrichmentWarnings.length` throw in the renderer on every
    /// enrichment-off sync.
    #[test]
    fn sync_result_serializes_every_declared_field() {
        let result = SyncResult {
            rows_embedded: 1,
            rows_reused: 2,
            rows_deleted: 0,
            total_rows: 3,
            file_row_counts: HashMap::from([("a.csv".to_string(), 3)]),
        };
        let json: serde_json::Value = serde_json::to_value(&result).unwrap();
        for key in [
            "rowsEmbedded",
            "rowsReused",
            "rowsDeleted",
            "totalRows",
            "fileRowCounts",
        ] {
            assert!(json.get(key).is_some(), "missing key: {key}");
        }
    }

    /// The refusal contract, driven against temp files: sync passes only a
    /// clean source — no record without a term value, no repeated term,
    /// within a file or across files. This is the same condition the file
    /// editor's banner shows.
    #[test]
    fn diff_passes_a_clean_source() {
        let dir = std::env::temp_dir().join(format!("ac_sync_diff_ok_{}", std::process::id()));
        let files = staged_files(&dir, &[("a.csv", "Term\nsilver\nbronze\n")]);
        let diffed = diff_parsed_files(files, &[], Some("Term")).expect("clean source passes");
        assert_eq!(diffed.found["a.csv"], 2);
        assert_eq!(diffed.rows.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn diff_refuses_records_without_a_term_value() {
        let dir = std::env::temp_dir().join(format!("ac_sync_diff_nt_{}", std::process::id()));
        // "y," is an empty term cell; "z,   " trims to one — both refuse.
        let files = staged_files(&dir, &[("a.csv", "Note,Term\nx,silver\ny,\nz,   \n")]);
        let err = diff_parsed_files(files, &[], Some("Term"))
            .err()
            .expect("refused");
        assert!(
            err.contains("\"a.csv\": 2 rows have no term value"),
            "{err}"
        );
        assert!(
            err.contains("cannot sync until these rows are fixed"),
            "{err}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn diff_allows_padding_only_files() {
        let dir = std::env::temp_dir().join(format!("ac_sync_diff_pad_{}", std::process::id()));
        // Fully-blank records are dropped by the parse rule — never refused on.
        let files = staged_files(&dir, &[("a.csv", "Note,Term\n,\n,\n")]);
        let diffed = diff_parsed_files(files, &[], Some("Term")).expect("padding passes");
        assert_eq!(diffed.found["a.csv"], 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn diff_refuses_duplicate_terms_within_a_file() {
        let dir = std::env::temp_dir().join(format!("ac_sync_diff_dup1_{}", std::process::id()));
        let files = staged_files(&dir, &[("a.csv", "Term\nstaffs\nstaffs\n")]);
        let err = diff_parsed_files(files, &[], Some("Term"))
            .err()
            .expect("refused");
        assert!(
            err.contains("duplicate term: \"staffs\" ×2 (a.csv)"),
            "{err}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn diff_refuses_duplicate_terms_across_files() {
        let dir = std::env::temp_dir().join(format!("ac_sync_diff_dup2_{}", std::process::id()));
        let files = staged_files(
            &dir,
            &[("a.csv", "Term\nstaffs\n"), ("b.csv", "Term\nstaffs\n")],
        );
        let err = diff_parsed_files(files, &[], Some("Term"))
            .err()
            .expect("refused");
        assert!(
            err.contains("duplicate term: \"staffs\" ×2 (a.csv, b.csv)"),
            "{err}"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
