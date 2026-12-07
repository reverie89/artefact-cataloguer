//! Editor-driven LLM enrichment for one staged vocab file. The user writes
//! per-file guidance, marks columns as Enrichment targets, and runs
//! "Enrich empty cells": one chat call per row that still has an empty
//! target cell — fully-filled rows are never sent. Non-empty cells are
//! preserved verbatim: the merge only ever writes empty target cells,
//! enforced here, not just prompted. The filled rows return to the renderer,
//! which writes them through to the staged file and lets the next sync
//! embed them — the file itself is the store, there is no cache.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use futures::stream::StreamExt;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::ai::{
    do_completion, for_each_tag_block, strip_code_fence, tag_attr, xml_escape_text, Provider, Turn,
    TurnRole,
};

/// Sentinel error a cancelled enrichment resolves with; the renderer treats
/// it as a cancellation, not a failure (mirrors the sync sentinel).
const ENRICH_CANCELLED: &str = "__ac_vocab_enrich_cancelled__";
const ENRICH_EVENT: &str = "ac-vocab-enrich";
/// Row enrichments sent concurrently to the chat provider.
const ENRICH_CONCURRENCY: usize = 4;
/// Progress events per chunk of completed rows.
const ENRICH_CHUNK: usize = 16;

/// Poll-able cancellation for in-flight enrich runs, keyed by the renderer's
/// enrich key (source id + filename). Same shape as `SyncCancelRegistry`: a
/// flag checked between chunks, so a cancelled run stops before the next
/// chunk and the renderer discards the partial outcome. A **newtype**, not a
/// type alias — Tauri's `.manage()` is type-keyed, and two managed aliases of
/// the same `Arc<Mutex<HashMap<…>>>` panic at startup with "state … is already
/// being managed".
#[derive(Clone, Default)]
pub struct EnrichCancelRegistry(Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>);

impl EnrichCancelRegistry {
    /// Register one run's cancel flag (replacing any stale entry for the key).
    fn insert(&self, enrich_key: String, flag: Arc<AtomicBool>) {
        if let Ok(mut map) = self.0.lock() {
            map.insert(enrich_key, flag);
        }
    }

    /// Take the run's cancel flag, if registered.
    fn flag_for(&self, enrich_key: &str) -> Option<Arc<AtomicBool>> {
        self.0
            .lock()
            .ok()
            .and_then(|map| map.get(enrich_key).cloned())
    }

    /// Drop the run's entry (a later cancel for the same key becomes a no-op).
    fn remove(&self, enrich_key: &str) {
        if let Ok(mut map) = self.0.lock() {
            map.remove(enrich_key);
        }
    }
}

pub fn default_enrich_registry() -> EnrichCancelRegistry {
    EnrichCancelRegistry::default()
}

/// Flag one in-flight enrich run as cancelled (the `cancel_vocab_enrich`
/// command in the facade delegates here). Idempotent: a run that already
/// finished, or a key that never existed, is a no-op.
pub(crate) fn cancel_enrich(registry: &EnrichCancelRegistry, enrich_key: &str) {
    if let Some(flag) = registry.flag_for(enrich_key) {
        flag.store(true, Ordering::SeqCst);
    }
}

#[derive(Serialize, Clone)]
struct EnrichProgressEvent {
    #[serde(rename = "enrichKey")]
    enrich_key: String,
    #[serde(rename = "rowsDone")]
    rows_done: usize,
    #[serde(rename = "rowsTotal")]
    rows_total: usize,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn emit_progress<R: tauri::Runtime>(
    app: &AppHandle<R>,
    enrich_key: &str,
    status: &'static str,
    done: usize,
    total: usize,
    error: Option<String>,
) {
    let _ = app.emit(
        ENRICH_EVENT,
        EnrichProgressEvent {
            enrich_key: enrich_key.to_string(),
            rows_done: done,
            rows_total: total,
            status,
            error,
        },
    );
}

/// One completed enrich call: (row index, term, empty targets, outcome).
type EnrichCallResult = (usize, String, Vec<String>, Result<(String, String), String>);

/// Result of one enrich run over a file's rows.
#[derive(Serialize)]
pub struct EnrichOutcome {
    /// ALL input rows in input order; only empty target cells may differ.
    pub rows: Vec<Vec<String>>,
    /// Cells actually filled (empty before, non-empty after).
    #[serde(rename = "filledCells")]
    pub filled_cells: usize,
    /// Rows not sent because every target cell was already non-empty —
    /// non-empty fields are never enriched.
    #[serde(rename = "skippedRows")]
    pub skipped_rows: usize,
    /// Per-row notes for cells the model didn't fill. Always serialized —
    /// the renderer reads this field unconditionally.
    pub warnings: Vec<String>,
}

/// Build one row's fill prompt: the curator's guidance, the term, its known
/// context (every non-empty non-target cell), and the empty target columns.
/// Deliberately example-free (worked examples bias the model toward their
/// domains, the same rule as the catalogue prompts).
fn build_fill_prompt(
    guidance: &str,
    term: &str,
    context: &[(String, String)],
    targets: &[String],
) -> String {
    let mut prompt = String::from(
        "You are filling empty cells in a museum vocabulary list. Follow the curator's \
         instructions exactly.\n\n",
    );
    prompt.push_str(&format!(
        "<guidance>{}</guidance>\n\n",
        xml_escape_text(guidance)
    ));
    prompt.push_str(&format!("<term>{}</term>\n\n", xml_escape_text(term)));
    let pairs: Vec<String> = context
        .iter()
        .filter(|(_, v)| !v.trim().is_empty())
        .map(|(k, v)| {
            format!(
                "<{}>{}</{}>",
                xml_escape_text(k),
                xml_escape_text(v),
                xml_escape_text(k)
            )
        })
        .collect();
    if !pairs.is_empty() {
        prompt.push_str(&format!("<context>{}</context>\n\n", pairs.join("")));
    }
    let target_list: Vec<String> = targets
        .iter()
        .map(|t| format!("<target>{}</target>", xml_escape_text(t)))
        .collect();
    prompt.push_str(&format!(
        "Write a value for each of these empty columns:\n{}\n\n",
        target_list.join("")
    ));
    prompt.push_str(
        "Reply ONLY in this XML format, one block per target column, in the order above:\n\
         <fill column=\"{Column Name}\"> the value for that column </fill>",
    );
    prompt
}

/// Extract every `<fill column="Name">value</fill>` block from a reply as
/// (column, value) pairs. Tolerant of code fences and surrounding prose; the
/// attribute is matched case-insensitively, values trimmed, blank values
/// dropped.
fn parse_fills(content: &str) -> Vec<(String, String)> {
    let body = strip_code_fence(content);
    let mut out = Vec::new();
    for_each_tag_block(body, "fill", |open_tag, value| {
        if let Some(column) = tag_attr(open_tag, "column") {
            if !value.is_empty() {
                out.push((column, value.to_string()));
            }
        }
    });
    out
}

/// Merge one row's parsed fills into the row: only empty target cells may be
/// written — non-empty preservation is enforced here, not just prompted. A
/// target the model left unanswered (or answered blank) logs a warning.
/// Returns the number of cells written.
fn merge_fills(
    row: &mut [String],
    headers: &[String],
    target_idx: &[usize],
    fills: &HashMap<String, String>,
    term: &str,
    warnings: &mut Vec<String>,
) -> usize {
    let mut written = 0usize;
    for &idx in target_idx {
        let cell = match row.get_mut(idx) {
            Some(c) => c,
            None => continue,
        };
        if !cell.trim().is_empty() {
            // Never overwrite — covers rows filled by a concurrent edit and
            // any model echo for a cell that was never empty.
            continue;
        }
        let name = headers.get(idx).map(String::as_str).unwrap_or("");
        match fills.get(&name.to_ascii_lowercase()) {
            Some(v) if !v.trim().is_empty() => {
                *cell = v.trim().to_string();
                written += 1;
            }
            _ => warnings.push(format!("\"{term}\": no value returned for \"{name}\"")),
        }
    }
    written
}

/// Resolve the enrichment call's column indexes strictly: the term and every
/// target must be real headers of this file. The frontend resolves targets
/// per file before invoking, so a mismatch here is caller drift — an error,
/// never a silent pick. An empty target list is valid (a no-op run).
fn resolve_columns(
    headers: &[String],
    term_column: &str,
    target_columns: &[String],
) -> Result<(usize, Vec<usize>), String> {
    let term_index = headers
        .iter()
        .position(|h| h == term_column)
        .ok_or_else(|| format!("term column \"{term_column}\" is not in the file"))?;
    let targets = target_columns
        .iter()
        .map(|t| {
            headers
                .iter()
                .position(|h| h == t)
                .ok_or_else(|| format!("enrichment target column \"{t}\" is not in the file"))
        })
        .collect::<Result<Vec<usize>, _>>()?;
    Ok((term_index, targets))
}

/// Run the enrichment: LLM-fill empty target cells, preserve everything else.
/// Rows needing nothing are skipped (and counted), rows are processed in
/// bounded-concurrency chunks with per-chunk progress, and a cancel flag stops
/// the run between chunks.
///
/// Concrete `AppHandle` (no runtime generic): a generic async fn here trips
/// the borrow checker's "FnOnce not general enough" bug when awaited from a
/// Tauri command.
#[allow(clippy::too_many_arguments)]
pub async fn run_enrichment(
    app: &AppHandle,
    provider: &Provider,
    enrich_key: &str,
    guidance: &str,
    term_column: &str,
    target_columns: &[String],
    headers: &[String],
    rows: Vec<Vec<String>>,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<EnrichOutcome, String> {
    let (term_index, targets) = resolve_columns(headers, term_column, target_columns)?;
    // Rows needing at least one fill — the only rows that reach the LLM.
    let todo: Vec<usize> = rows
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            targets
                .iter()
                .any(|&i| row.get(i).map_or(true, |c| c.trim().is_empty()))
        })
        .map(|(i, _)| i)
        .collect();
    let skipped = rows.len() - todo.len();
    let total = todo.len();
    let mut out = rows;
    let mut filled = 0usize;
    let mut processed = 0usize;
    let mut warnings: Vec<String> = Vec::new();
    emit_progress(app, enrich_key, "enriching", 0, total, None);
    for chunk_start in (0..total).step_by(ENRICH_CHUNK) {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(ENRICH_CANCELLED.to_string());
        }
        let end = (chunk_start + ENRICH_CHUNK).min(total);
        let work = todo[chunk_start..end].iter().copied().map(|ri| {
            let row = out[ri].clone();
            let term = row.get(term_index).cloned().unwrap_or_default();
            let context: Vec<(String, String)> = headers
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != term_index && !targets.contains(i))
                .filter_map(|(i, h)| row.get(i).map(|v| (h.clone(), v.clone())))
                .collect();
            let empty_targets: Vec<String> = targets
                .iter()
                .filter(|&&i| row.get(i).map_or(true, |c| c.trim().is_empty()))
                .filter_map(|&i| headers.get(i).cloned())
                .collect();
            let turns = vec![Turn {
                role: TurnRole::User,
                text: build_fill_prompt(guidance, &term, &context, &empty_targets),
                image: None,
            }];
            let app = app.clone();
            let provider = provider.clone();
            let key = enrich_key.to_string();
            async move {
                (
                    ri,
                    term,
                    empty_targets,
                    do_completion(&app, &provider, "Enrich Terms", &key, &turns).await,
                )
            }
        });
        let results: Vec<EnrichCallResult> = futures::stream::iter(work)
            .buffer_unordered(ENRICH_CONCURRENCY)
            .collect()
            .await;
        for (ri, term, empty_targets, result) in results {
            match result {
                Ok((content, _)) => {
                    let fills: HashMap<String, String> = parse_fills(&content)
                        .into_iter()
                        .map(|(k, v)| (k.to_ascii_lowercase(), v))
                        .collect();
                    let empty_idx: Vec<usize> = empty_targets
                        .iter()
                        .filter_map(|c| headers.iter().position(|h| h == c))
                        .collect();
                    filled += merge_fills(
                        &mut out[ri],
                        headers,
                        &empty_idx,
                        &fills,
                        &term,
                        &mut warnings,
                    );
                }
                Err(e) => warnings.push(format!("\"{term}\": enrichment call failed: {e}")),
            }
        }
        processed += end - chunk_start;
        emit_progress(app, enrich_key, "enriching", processed, total, None);
    }
    emit_progress(app, enrich_key, "done", total, total, None);
    Ok(EnrichOutcome {
        rows: out,
        filled_cells: filled,
        skipped_rows: skipped,
        warnings,
    })
}

/// Entry point used by the `enrich_vocab_file` Tauri command in
/// `embeddings.rs` (which owns the registry state extraction). The argument
/// count mirrors the command's contract — each field is one invoke arg.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn enrich_with_registry(
    app: AppHandle,
    registry: EnrichCancelRegistry,
    enrich_key: String,
    provider: Provider,
    guidance: String,
    term_column: String,
    target_columns: Vec<String>,
    headers: Vec<String>,
    rows: Vec<Vec<String>>,
) -> Result<EnrichOutcome, String> {
    let cancel_flag = Arc::new(AtomicBool::new(false));
    registry.insert(enrich_key.clone(), cancel_flag.clone());
    let result = run_enrichment(
        &app,
        &provider,
        &enrich_key,
        &guidance,
        &term_column,
        &target_columns,
        &headers,
        rows,
        &cancel_flag,
    )
    .await;
    registry.remove(&enrich_key);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers() -> Vec<String> {
        vec![
            "Term".to_string(),
            "Definition".to_string(),
            "Note".to_string(),
        ]
    }

    /// Strict column resolution: both the term and every target must be real
    /// headers — caller drift is an error, never a silent pick.
    #[test]
    fn resolve_columns_maps_names_strictly() {
        let (term, targets) = resolve_columns(
            &headers(),
            "Term",
            &["Note".to_string(), "Definition".to_string()],
        )
        .expect("resolved");
        assert_eq!(term, 0);
        assert_eq!(targets, vec![2, 1]);
    }

    #[test]
    fn resolve_columns_rejects_a_missing_term_or_target() {
        let err =
            resolve_columns(&headers(), "Name", &["Note".to_string()]).expect_err("term refused");
        assert!(err.contains("\"Name\" is not in the file"), "{err}");
        let err = resolve_columns(&headers(), "Term", &["Gloss".to_string()])
            .expect_err("target refused");
        assert!(
            err.contains("enrichment target column \"Gloss\" is not in the file"),
            "{err}"
        );
        // An empty target list is a valid no-op run.
        assert_eq!(
            resolve_columns(&headers(), "Term", &[]).expect("ok"),
            (0, vec![])
        );
    }

    #[test]
    fn fill_prompt_carries_guidance_term_context_and_targets() {
        let prompt = build_fill_prompt(
            "Definitions ≤ 30 words.",
            "kris",
            &[("Note".to_string(), "Filipino dagger".to_string())],
            vec!["Definition".to_string()].as_slice(),
        );
        assert!(prompt.contains("<guidance>Definitions ≤ 30 words.</guidance>"));
        assert!(prompt.contains("<term>kris</term>"));
        assert!(prompt.contains("<Note>Filipino dagger</Note>"));
        assert!(prompt.contains("<target>Definition</target>"));
        assert!(prompt.contains("<fill column="));
    }

    #[test]
    fn parse_fills_reads_multiple_quoted_blocks() {
        let fills = parse_fills(
            "```xml\n<fill column=\"Definition\"> A wavy-bladed dagger. </fill>\n\
             <fill column='Note'>also spelled kris</fill>\n```",
        );
        assert_eq!(
            fills,
            vec![
                (
                    "Definition".to_string(),
                    "A wavy-bladed dagger.".to_string()
                ),
                ("Note".to_string(), "also spelled kris".to_string()),
            ]
        );
        assert!(parse_fills("no tags").is_empty());
        assert!(parse_fills("<fill column=\"Definition\">  </fill>").is_empty());
    }

    /// The non-empty-preservation guarantee at the merge: only empty target
    /// cells may change; filled cells and untouched columns are exactly the
    /// input's; an unanswered target warns.
    #[test]
    fn merge_fills_writes_only_empty_target_cells() {
        let headers = headers();
        let mut row = vec![
            "kris".to_string(),
            "".to_string(),
            "Filipino dagger".to_string(),
        ];
        let fills: HashMap<String, String> = HashMap::from([
            (
                "definition".to_string(),
                "A wavy-bladed dagger.".to_string(),
            ),
            // A target that was never empty — must be ignored even if echoed.
            ("note".to_string(), "overwritten!".to_string()),
        ]);
        let mut warnings = Vec::new();
        let written = merge_fills(&mut row, &headers, &[1, 2], &fills, "kris", &mut warnings);
        assert_eq!(written, 1);
        assert_eq!(row[1], "A wavy-bladed dagger.");
        assert_eq!(row[2], "Filipino dagger");
        // The Definition fill landed; nothing else changed.
        assert_eq!(warnings.len(), 0);
    }

    #[test]
    fn merge_fills_warns_when_a_target_stays_empty() {
        let headers = headers();
        let mut row = vec!["kris".to_string(), "".to_string(), "".to_string()];
        // Only Definition answered; Note stays empty with a warning.
        let fills: HashMap<String, String> =
            HashMap::from([("definition".to_string(), "A dagger.".to_string())]);
        let mut warnings = Vec::new();
        let written = merge_fills(&mut row, &headers, &[1, 2], &fills, "kris", &mut warnings);
        assert_eq!(written, 1);
        assert_eq!(row[1], "A dagger.");
        assert_eq!(row[2], "");
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("Note"));
    }
}
