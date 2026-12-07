//! Vocabulary-source embeddings: one local LanceDB table per source
//! (`<exe_dir>/vocab_db/vocab_<sourceId>`), an incremental sync that diffs
//! staged files against the table by row hash (only new/changed rows are
//! sent to the embedding API), and the nearest-neighbour search the pipeline
//! uses to build per-component candidate nets.
//!
//! LanceDB is embedded (no server) and stores each table as Lance files on
//! disk — a natural fit beside the existing `exe_dir()`-relative persistence
//! used by `settings.rs`/`images.rs`.
//!
//! Layout: [`provider`] owns the embedding HTTP protocol (text/image embed
//! calls, retry), [`custom`] the custom family's request templates and reply
//! detection, [`connection`] the Test Connection command's listing + model
//! check, [`store`] the LanceDB persistence and read paths, [`enrich`] the
//! editor-driven LLM fill pass for staged files (guidance + empty-cell fills,
//! stateless — the file is the store), and [`sync`] the hash-diff sync
//! pipeline. The Tauri commands stay here as a thin state/command facade
//! over them.

mod connection;
mod custom;
mod enrich;
mod provider;
mod store;
mod sync;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};

use crate::settings::exe_dir;
use crate::vocab_files::VocabSourceField;

// Items consumed by sibling modules (`ai.rs`, `vocab_files.rs`, `lib.rs`) are
// re-exported here so external paths like `crate::embeddings::search_similar`
// stay valid.
pub use provider::EmbeddingProvider;
pub(crate) use provider::{
    embed_image, embed_image_request, embed_texts, embed_texts_request, EmbedRequest,
};
pub(crate) use store::migrate_legacy_table_names;
pub use store::CandidateTerm;
pub use store::{drop_table_best_effort, search_similar};

use connection::{check_connection, EmbeddingConnectionTest};
pub use enrich::default_enrich_registry;
use enrich::{enrich_with_registry, EnrichCancelRegistry, EnrichOutcome};
use store::{connect_db, flush_source, search_terms, table_exists, table_name, VocabTermRow};
use sync::{run_sync, SyncResult};

const VOCAB_DB_DIR: &str = "vocab_db";

pub fn vocab_db_dir() -> PathBuf {
    exe_dir().join(VOCAB_DB_DIR)
}

/// Coarse, poll-able cancellation flags for in-flight syncs, keyed by source
/// id. Unlike `ai::CancelRegistry` (a one-shot channel that aborts a single
/// in-flight HTTP call), a sync spans many sequential batches/writes, so a
/// flag checked between batches — leaving the current batch's write to finish
/// cleanly — is the safer shape: it guarantees a cancelled sync never leaves
/// the table mid-write, and the next sync simply resumes from the diff.
pub type SyncCancelRegistry = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

pub fn default_sync_registry() -> SyncCancelRegistry {
    Arc::new(Mutex::new(HashMap::new()))
}

#[tauri::command]
pub fn cancel_vocab_sync(
    registry: State<'_, SyncCancelRegistry>,
    source_id: String,
) -> Result<(), String> {
    if let Some(flag) = registry
        .lock()
        .map_err(|e| format!("cancel registry poisoned: {e}"))?
        .get(&source_id)
    {
        flag.store(true, Ordering::SeqCst);
    }
    Ok(())
}

/// LLM-fill the empty cells of one file's Enrichment columns (editor-driven;
/// the renderer owns file I/O around this call). `enrichKey` (source id +
/// filename) keys both the progress events on `ac-vocab-enrich` and the
/// cancellation flag — see `cancel_vocab_enrich`. Rows whose target cells are
/// all non-empty are never sent; non-empty cells are never overwritten.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn enrich_vocab_file(
    app: AppHandle,
    registry: State<'_, EnrichCancelRegistry>,
    enrich_key: String,
    provider: crate::ai::Provider,
    guidance: String,
    term_column: String,
    target_columns: Vec<String>,
    headers: Vec<String>,
    rows: Vec<Vec<String>>,
) -> Result<EnrichOutcome, String> {
    enrich_with_registry(
        app,
        registry.inner().clone(),
        enrich_key,
        provider,
        guidance,
        term_column,
        target_columns,
        headers,
        rows,
    )
    .await
}

/// Cancel an in-flight enrich run by its enrich key. Idempotent.
#[tauri::command]
pub fn cancel_vocab_enrich(
    registry: State<'_, EnrichCancelRegistry>,
    enrich_key: String,
) -> Result<(), String> {
    crate::embeddings::enrich::cancel_enrich(registry.inner(), &enrich_key);
    Ok(())
}

/// Test an embedding provider: list its advertised models and, once a model
/// has been picked, prove it with one real embed call. The model list is
/// returned whenever the provider was reached — a failed model check rides
/// along as `error` instead of discarding it (see `connection::conclude_test`).
#[tauri::command]
pub async fn test_embedding_connection(
    provider: EmbeddingProvider,
) -> Result<EmbeddingConnectionTest, String> {
    check_connection(provider).await
}

/// Run (or resume) an incremental sync: diff staged files against the table,
/// embed only new/changed rows, upsert them, and delete rows whose content is
/// gone. Emits `ac-vocab-sync` progress once per batch. Cancellable via
/// `cancel_vocab_sync` — already-upserted batches stay committed, so a
/// cancelled sync safely resumes from the diff next time.
///
/// `expected_files` is the source's settings-declared file list; any expected
/// filename absent from the staging directory fails the sync outright instead
/// of diffing against zero rows — see `run_sync`/`diff_rows`.
///
/// `rebuild` (set by the renderer when the embedding model changed since the
/// last sync) drops the table first so every row re-embeds in the new model's
/// vector space — see `run_sync`.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sync_vocab_source(
    app: AppHandle,
    registry: State<'_, SyncCancelRegistry>,
    source_id: String,
    provider: EmbeddingProvider,
    fields: Vec<VocabSourceField>,
    term_field: Option<String>,
    expected_files: Vec<String>,
    rebuild: Option<bool>,
) -> Result<SyncResult, String> {
    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        registry
            .lock()
            .map_err(|e| format!("cancel registry poisoned: {e}"))?
            .insert(source_id.clone(), cancel_flag.clone());
    }
    let result = run_sync(
        &app,
        &source_id,
        &provider,
        &fields,
        term_field.as_deref(),
        &expected_files,
        rebuild.unwrap_or(false),
        &cancel_flag,
    )
    .await;
    registry
        .lock()
        .map_err(|e| format!("cancel registry poisoned: {e}"))?
        .remove(&source_id);
    result
}

/// Which of `source_ids` have no LanceDB table in `vocab_db`. Startup
/// reconciliation probe: a settings.json carried over from another install
/// can claim `status: "synced"` for tables that live beside the old binary —
/// the renderer lands those sources as stale instead of trusting the claim.
#[tauri::command]
pub async fn vocab_missing_tables(source_ids: Vec<String>) -> Result<Vec<String>, String> {
    let db = connect_db().await?;
    let mut missing = Vec::new();
    for id in &source_ids {
        if !table_exists(&db, &table_name(id)).await? {
            missing.push(id.clone());
        }
    }
    Ok(missing)
}

/// Drop just this source's table (keeps its staged files). No-op if the table
/// doesn't exist.
#[tauri::command]
pub async fn flush_vocab_source(source_id: String) -> Result<(), String> {
    flush_source(source_id).await
}

/// Remove the whole `vocab_db` directory — every source's embedded index.
#[tauri::command]
pub fn flush_all_vocab() -> Result<(), String> {
    let dir = vocab_db_dir();
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Bounded substring search over one source's terms, for the manual
/// vocab-picker dropdown (see `ResultRow.tsx`) — a case-insensitive `contains`
/// on the term, capped so a whole vocabulary never ships into the renderer.
/// `limit` arrives from the untrusted renderer and is clamped here; an empty
/// query returns the earliest stored rows (the picker's initial window).
/// Empty vec (not an error) when the source has never been synced, matching
/// `search_similar`'s convention.
#[tauri::command]
pub async fn search_vocab_terms(
    source_id: String,
    query: String,
    limit: u32,
) -> Result<Vec<VocabTermRow>, String> {
    search_terms(source_id, query, limit.clamp(1, 200)).await
}
