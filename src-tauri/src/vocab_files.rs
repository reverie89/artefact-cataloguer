//! Vocabulary-source file staging: uploaded files are persisted **beside the
//! binary** (unlike the scratch-wiped `tmp/artefact-cataloguer/` used for
//! extracted images, this directory survives restarts, since incremental sync
//! needs to re-diff against the same bytes later, and the Settings UI's
//! Download button reads them back). Layout:
//! `<exe_dir>/vocab_files/<sourceId>/<filename>`.
//!
//! Also owns header/column detection (reading just the first row of a newly
//! staged file) and the streaming per-file row parse consumed by
//! `embeddings::sync_vocab_source`.

use calamine::{open_workbook_auto, Reader, Sheets};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::BufReader;
use std::path::{Path, PathBuf};

use crate::paths::validate_path_segment;
use crate::settings::exe_dir;

const VOCAB_FILES_DIR: &str = "vocab_files";

/// A source's field config, mirroring the frontend `VocabSourceField` — sent
/// down from Settings on every sync so `embed_text` reflects the user's
/// current Include-for-AI choices.
#[derive(Deserialize, Clone)]
pub struct VocabSourceField {
    pub name: String,
    #[serde(rename = "includeForAI")]
    pub include_for_ai: bool,
}

/// Metadata returned after staging one file, including every column detected
/// from its header row (the frontend lets the user pick which one is used
/// for ingestion — see `VocabSource.ingestionField` in app/types.ts).
#[derive(Serialize)]
pub struct StagedVocabFile {
    pub id: String,
    pub filename: String,
    #[serde(rename = "addedDate")]
    pub added_date: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    #[serde(rename = "detectedFields")]
    pub detected_fields: Vec<String>,
    /// This file's own row count, for `VocabSourceFile.rowCountLast` — known
    /// immediately at staging since a full parse is cheap enough to do here
    /// too (mirrors `diff_rows`' per-file "found" tally in embeddings.rs).
    #[serde(rename = "rowCount")]
    pub row_count: usize,
}

/// One fully-parsed row from a source file, ready for hashing/embedding.
/// `columns` holds every column except whichever one is currently the term
/// (ingestion) column, in file order.
pub struct ParsedRow {
    pub term: String,
    pub columns: Vec<(String, String)>,
    pub source_file: String,
}

/// One file's strict parse for sync: the rows sync can embed, plus the count
/// of records that fail the parse rule's term requirement — content but no
/// term value. Sync embeds none of them and refuses the whole source while
/// any exist, mirroring the editor banner's condition exactly (one rule: the
/// banner shows ⟺ sync refuses).
pub struct ParsedFile {
    pub rows: Vec<ParsedRow>,
    pub no_term_records: usize,
}

pub fn vocab_files_dir() -> PathBuf {
    exe_dir().join(VOCAB_FILES_DIR)
}

pub fn source_dir(source_id: &str) -> Result<PathBuf, String> {
    let id = validate_path_segment(source_id, "source id")?;
    Ok(vocab_files_dir().join(id))
}

fn file_path(source_id: &str, filename: &str) -> Result<PathBuf, String> {
    let dir = source_dir(source_id)?;
    let name = validate_path_segment(filename, "filename")?;
    Ok(dir.join(name))
}

/// Header-row heuristic shared by both format readers: the first row counts
/// as a header only when its first cell carries no digit (a label, not data)
/// — mirrors the original parseVocabFile heuristic.
fn looks_like_header(first: Option<&str>) -> bool {
    first.is_some_and(|c| !c.chars().any(|ch| ch.is_ascii_digit()))
}

/// Open a staged workbook for reading. The reader's own error names neither
/// the file nor a remedy ("Cannot detect file format"), so this carries both.
fn open_workbook(path: &Path) -> Result<Sheets<BufReader<File>>, String> {
    open_workbook_auto(path).map_err(|e| {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
        format!("\"{name}\" is not a readable spreadsheet ({e}) — export it as .xlsx or .csv and re-upload")
    })
}

/// Detect header columns from one file (first row only — cheap even for a
/// large file). Returns every detected column, including whichever one ends
/// up used as the term/ingestion column — the frontend lets the user pick
/// that role from the full list rather than it being implicitly column 0.
fn detect_fields(path: &Path) -> Result<Vec<String>, String> {
    let lower = path.to_string_lossy().to_lowercase();
    if lower.ends_with(".csv") {
        let mut rdr = csv::ReaderBuilder::new()
            .has_headers(false)
            .from_path(path)
            .map_err(|e| format!("read header failed: {e}"))?;
        let mut iter = rdr.records();
        let Some(first) = iter.next() else {
            return Ok(Vec::new());
        };
        let first = first.map_err(|e| format!("read header failed: {e}"))?;
        if !looks_like_header(first.iter().next()) {
            return Ok(Vec::new());
        }
        Ok(
            header_row_cells(first.iter().map(|s| s.trim().to_string()).collect())
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect(),
        )
    } else {
        let mut wb = open_workbook(path)?;
        let sheet_name = wb
            .sheet_names()
            .first()
            .cloned()
            .ok_or("workbook has no sheets")?;
        let range = wb
            .worksheet_range(&sheet_name)
            .map_err(|e| format!("read sheet failed: {e}"))?;
        let Some(first) = range.rows().next() else {
            return Ok(Vec::new());
        };
        if !looks_like_header(first.first().map(|c| c.to_string()).as_deref()) {
            return Ok(Vec::new());
        }
        Ok(header_row_cells(
            first
                .iter()
                .map(|c| c.to_string().trim().to_string())
                .collect(),
        )
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect())
    }
}

/// Stream-parse one source file into rows. Called by `embeddings::sync_vocab_source`
/// for every staged file. `filename` is recorded on each row as `source_file`
/// so removing a file later can prune exactly the rows it contributed.
///
/// Note: rows are collected into a `Vec` rather than streamed batch-by-batch —
/// not a hard memory bound for an extreme (many-million-row) single file. If
/// profiling shows this matters in practice, switch to a chunked fold that
/// hashes/classifies/embeds in batches without collecting the whole file first.
///
/// `term_field` names which detected header column supplies `ParsedRow.term`.
/// Strict: a file is refused — naming the file and the problem — when the
/// field is unset, absent from its headers, or the file has no header row.
/// An empty file is still `Ok` (nothing to embed). Refusing here is what
/// keeps "sync" from ever embedding the wrong column: the frontend gates the
/// buttons, this is the trusted-process backstop.
pub fn parse_source_file(
    path: &Path,
    filename: &str,
    term_field: Option<&str>,
) -> Result<ParsedFile, String> {
    let lower = path.to_string_lossy().to_lowercase();
    let mut parsed = ParsedFile {
        rows: Vec::new(),
        no_term_records: 0,
    };
    let term_index_of = |headers: &[String]| -> Result<usize, String> {
        resolve_term_index(headers, term_field).ok_or_else(
            || match (headers.is_empty(), term_field) {
                (true, _) => format!(
                    "\"{filename}\": no header row — add one and re-upload; sync needs a named Term column"
                ),
                (false, None) => format!(
                    "\"{filename}\": no Term role is assigned — pick the Term column in the vocabulary source first"
                ),
                (false, Some(t)) => format!(
                    "\"{filename}\": no \"{t}\" column — assign the Term role to a column this file contains"
                ),
            },
        )
    };
    if lower.ends_with(".csv") {
        let mut rdr = csv::ReaderBuilder::new()
            .has_headers(false)
            .flexible(true)
            .from_path(path)
            .map_err(|e| format!("read failed: {e}"))?;
        let mut records = rdr.records();
        let Some(first) = records.next() else {
            return Ok(parsed);
        };
        let first = first.map_err(|e| format!("read failed: {e}"))?;
        let header_row = looks_like_header(first.iter().next());
        let headers: Vec<String> = if header_row {
            header_row_cells(first.iter().map(|s| s.trim().to_string()).collect())
        } else {
            Vec::new()
        };
        let term_index = term_index_of(&headers)?;
        if !header_row {
            push_row(
                &mut parsed.rows,
                &mut parsed.no_term_records,
                first.iter().map(|s| s.trim().to_string()).collect(),
                &headers,
                term_index,
                filename,
            );
        }
        for rec in records {
            let rec = rec.map_err(|e| format!("read failed: {e}"))?;
            push_row(
                &mut parsed.rows,
                &mut parsed.no_term_records,
                rec.iter().map(|s| s.trim().to_string()).collect(),
                &headers,
                term_index,
                filename,
            );
        }
    } else {
        let mut wb = open_workbook(path)?;
        let sheet_name = wb
            .sheet_names()
            .first()
            .cloned()
            .ok_or("workbook has no sheets")?;
        let range = wb
            .worksheet_range(&sheet_name)
            .map_err(|e| format!("read sheet failed: {e}"))?;
        let mut iter = range.rows();
        let Some(first) = iter.next() else {
            return Ok(parsed);
        };
        let header_row = looks_like_header(first.first().map(|c| c.to_string()).as_deref());
        let headers: Vec<String> = if header_row {
            header_row_cells(
                first
                    .iter()
                    .map(|c| c.to_string().trim().to_string())
                    .collect(),
            )
        } else {
            Vec::new()
        };
        let term_index = term_index_of(&headers)?;
        if !header_row {
            push_row(
                &mut parsed.rows,
                &mut parsed.no_term_records,
                first
                    .iter()
                    .map(|c| c.to_string().trim().to_string())
                    .collect(),
                &headers,
                term_index,
                filename,
            );
        }
        for rec in iter {
            push_row(
                &mut parsed.rows,
                &mut parsed.no_term_records,
                rec.iter()
                    .map(|c| c.to_string().trim().to_string())
                    .collect(),
                &headers,
                term_index,
                filename,
            );
        }
    }
    Ok(parsed)
}

/// Resolve which column index holds the term: the index of `term_field` in
/// `headers`, or None when unset or absent. There is no positional fallback:
/// the sync parser refuses (a silent first-column pick could embed the wrong
/// column), while the editor read goes permissive (see `read_rows_passes`).
fn resolve_term_index(headers: &[String], term_field: Option<&str>) -> Option<usize> {
    term_field.and_then(|t| headers.iter().position(|h| h == t))
}

/// A header record as column names: cell 0 goes through `first_header_cell`
/// (BOM/quote stripping), the rest as-is — the caller's reader trims cells.
/// The one header-row rule, shared by the csv and workbook branches of both
/// parse entry points.
fn header_row_cells(mut cells: Vec<String>) -> Vec<String> {
    if let Some(first) = cells.first_mut() {
        *first = first_header_cell(first);
    }
    cells
}

/// Push one parsed row built from `cells` (the row's string values in file
/// order) — the parse rule for sync: fully-blank records are dropped
/// (padding never survives a parse), records whose term cell is empty or
/// trims to nothing increment `no_term_records` (sync refuses on them — see
/// [`ParsedFile`]), and every other record is recorded as `(header, value)`
/// pairs in file order.
fn push_row(
    rows: &mut Vec<ParsedRow>,
    no_term_records: &mut usize,
    cells: Vec<String>,
    headers: &[String],
    term_index: usize,
    filename: &str,
) {
    if is_fully_blank(&cells) {
        return;
    }
    let term = cells.get(term_index).cloned().unwrap_or_default();
    if term.trim().is_empty() {
        *no_term_records += 1;
        return;
    }
    let columns = headers
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != term_index)
        .filter_map(|(i, name)| cells.get(i).map(|val| (name.clone(), val.clone())))
        .collect();
    rows.push(ParsedRow {
        term,
        columns,
        source_file: filename.to_string(),
    });
}

/// Rewrite one staged `.csv` in place without fully-empty records (every
/// cell blank — the padding rows spreadsheet exporters append to the used
/// range). Atomic by temp-file + rename; returns how many records were
/// dropped (0 = file left byte-identical). Path-based core so tests can
/// drive it against temp files instead of the real staging dir.
fn drop_fully_empty_records(path: &Path) -> Result<usize, String> {
    let mut rdr = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_path(path)
        .map_err(|e| format!("read failed: {e}"))?;
    let mut kept: Vec<Vec<String>> = Vec::new();
    let mut dropped = 0usize;
    for rec in rdr.records() {
        let rec = rec.map_err(|e| format!("read failed: {e}"))?;
        let cells: Vec<String> = rec.iter().map(|s| s.trim().to_string()).collect();
        if cells.iter().all(|c| c.is_empty()) {
            dropped += 1;
        } else {
            kept.push(cells);
        }
    }
    if dropped > 0 {
        write_csv_rows(path, &kept)?;
    }
    Ok(dropped)
}

/// Persist one uploaded file's bytes, detect its header columns, and count its
/// data rows (a full parse — cheap for vocab-list-sized files, and it's the
/// only way to know "rows ready for sync" before the user actually syncs).
/// For `.csv` uploads, fully-blank records are dropped from the staged bytes
/// right at upload — the boundary application of the parse rule (see
/// [`is_fully_blank`]): one-time hygiene so fresh files never carry padding,
/// while the editor read and sync's parse enforce the same rule everywhere
/// else.
#[tauri::command]
pub async fn stage_vocab_file(
    source_id: String,
    filename: String,
    bytes: Vec<u8>,
) -> Result<StagedVocabFile, String> {
    let dir = source_dir(&source_id)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = validate_path_segment(&filename, "filename")?;
    if !name.to_lowercase().ends_with(".csv")
        && !name.to_lowercase().ends_with(".xlsx")
        && !name.to_lowercase().ends_with(".xls")
    {
        return Err("only .csv, .xlsx, .xls files are accepted".to_string());
    }
    let path = dir.join(&name);
    fs::write(&path, &bytes).map_err(|e| format!("write failed: {e}"))?;
    if name.to_lowercase().ends_with(".csv") {
        drop_fully_empty_records(&path)?;
    }
    let detected_fields = detect_fields(&path)?;
    // The source's configured ingestion column isn't known at staging time
    // (it lives in frontend settings, sent only on sync) — the permissive
    // read counts every record with content as a preview number.
    let row_count = read_rows(&path, usize::MAX, None)?.rows.len();
    Ok(StagedVocabFile {
        id: name.clone(),
        filename: name,
        added_date: today_date(),
        // Post-drop size — the staged bytes on disk are what Download and the
        // editor's write-through produce, so the record reflects reality.
        size_bytes: path
            .metadata()
            .map(|m| m.len())
            .unwrap_or(bytes.len() as u64),
        detected_fields,
        row_count,
    })
}

#[tauri::command]
pub fn remove_vocab_file(source_id: String, filename: String) -> Result<(), String> {
    let path = file_path(&source_id, &filename)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// One staged file's content for the editable table: the header row (when
/// the file has one per the shared heuristic) plus up to `limit` data rows.
/// The parse rule (shared with import and sync's parse — see
/// [`is_fully_blank`]): fully-blank records are dropped uncounted; with a
/// term column resolving, records with content but an empty term value are
/// kept flagged `"no-term"` and counted in `skipped_records` (sync refuses
/// while any exist — the editor must be able to see and fix them); without
/// one, every content record is kept un-flagged. Duplicate-term records
/// always compose first, `"no-term"` records next, so the table surfaces
/// them at the top.
#[derive(Serialize, Debug, PartialEq)]
pub struct VocabFileContents {
    pub headers: Vec<String>,
    pub rows: Vec<VocabRow>,
    /// Every real data record in the file (fully-blank padding excluded),
    /// counted during the read — the honest total even when `rows` was
    /// truncated by the limit.
    #[serde(rename = "totalRecords")]
    pub total_records: usize,
    /// Records with a non-empty term value — the rows sync can embed.
    #[serde(rename = "usableRecords")]
    pub usable_records: usize,
    /// Records with content but no term value — returned flagged, and sync
    /// refuses until they are filled or deleted.
    #[serde(rename = "skippedRecords")]
    pub skipped_records: usize,
    /// Records beyond a term's first occurrence under the
    /// `trim().to_lowercase()` key — sync refuses until each term appears
    /// once.
    #[serde(rename = "duplicateRecords")]
    pub duplicate_records: usize,
}

/// The parse rule's tallies plus the written size — what the editor write
/// commands return so the renderer's banner tracks the exact bytes on disk.
#[derive(Serialize, Debug, PartialEq)]
pub struct VocabCounts {
    #[serde(rename = "totalRecords")]
    pub total_records: usize,
    #[serde(rename = "usableRecords")]
    pub usable_records: usize,
    #[serde(rename = "skippedRecords")]
    pub skipped_records: usize,
    #[serde(rename = "duplicateRecords")]
    pub duplicate_records: usize,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
}

/// One returned row: its cells in file order plus its problem status — `""`
/// unique, `"loser"` a repeated term that sync does not accept (a later row
/// carries the same term), `"winner"` that last occurrence, `"no-term"` a
/// record with content but no term value.
#[derive(Serialize, Debug, PartialEq)]
pub struct VocabRow {
    pub cells: Vec<String>,
    pub dup: String,
}

/// Whether every cell of a record is empty — the padding rows spreadsheet
/// exporters append to the used range. The parse rule shared by import
/// ([`drop_fully_empty_records`]), the editor read ([`read_rows_passes`])
/// and sync's parse ([`push_row`]): no fully-blank record survives a parse.
fn is_fully_blank(cells: &[String]) -> bool {
    cells.iter().all(|c| c.is_empty())
}

/// The first cell of a header row, with a leading UTF-8 BOM stripped — BOM
/// exports would otherwise put "\u{feff}ID" into the field config, and every
/// exact-match against it (roles, ingestion) would silently miss.
fn first_header_cell(raw: &str) -> String {
    raw.trim_start_matches('\u{feff}').trim().to_string()
}

/// Read one staged file's content for the editor. Values are trimmed like
/// `parse_source_file` so the table shows exactly what sync sees; problem
/// records (duplicate terms, no term value) are returned flagged and compose
/// first — see [`VocabFileContents`]. Async: a full-file parse can take real
/// time on large workbooks, and a sync command would run it on the main
/// thread — freezing the whole UI. `limit` caps the returned rows (renderer
/// passes its edit cap) so the IPC payload and renderer heap stay bounded on
/// million-row exports.
#[tauri::command]
pub async fn read_vocab_file(
    source_id: String,
    filename: String,
    term_column: Option<String>,
    limit: Option<usize>,
) -> Result<VocabFileContents, String> {
    read_rows(
        &file_path(&source_id, &filename)?,
        limit.unwrap_or(usize::MAX),
        term_column.as_deref(),
    )
}

/// Path-core of [`read_vocab_file`] — takes a path so tests can drive it
/// against temp files instead of the real staging dir. `limit` bounds the
/// returned rows (the counts still walk every record). `reopen` re-opens the
/// record iterator per pass.
fn read_rows(
    path: &Path,
    limit: usize,
    term_column: Option<&str>,
) -> Result<VocabFileContents, String> {
    let lower = path.to_string_lossy().to_lowercase();
    if lower.ends_with(".csv") {
        read_rows_passes(|| csv_records(path), limit, term_column)
    } else {
        read_rows_passes(|| xlsx_records(path), limit, term_column)
    }
}

/// Open one staged `.csv` as an owning iterator of trimmed cell rows
/// (`into_records` — the reader is consumed, so the iterator streams without
/// borrowing).
fn csv_records(path: &Path) -> Result<impl Iterator<Item = Vec<String>>, String> {
    let rdr = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_path(path)
        .map_err(|e| format!("read failed: {e}"))?;
    Ok(rdr
        .into_records()
        .filter_map(|rec| rec.ok())
        .map(|rec| rec.iter().map(|s| s.trim().to_string()).collect::<Vec<_>>()))
}

/// Open one staged `.xlsx`/`.xls` (first sheet) as an iterator of trimmed
/// cell rows. Calamine's sheet range is materialized to owned strings up
/// front (its row view borrows), so this is a collect — bounded by the
/// workbook's real row count, and runs off the main thread.
fn xlsx_records(path: &Path) -> Result<impl Iterator<Item = Vec<String>>, String> {
    let mut wb = open_workbook_auto(path).map_err(|e| format!("open workbook failed: {e}"))?;
    let sheet_name = wb
        .sheet_names()
        .first()
        .cloned()
        .ok_or("workbook has no sheets")?;
    let range = wb
        .worksheet_range(&sheet_name)
        .map_err(|e| format!("read sheet failed: {e}"))?;
    let rows: Vec<Vec<String>> = range
        .rows()
        .map(|row| {
            row.iter()
                .map(|c| c.to_string().trim().to_string())
                .collect()
        })
        .collect();
    Ok(rows.into_iter())
}

/// Shared two-pass core (see [`read_rows`]). `reopen` re-opens the record
/// iterator fresh for each pass — both the csv and the calamine readers feed
/// it unchanged. Generic over the iterator item type stays `Vec<String>`
/// (trimmed cells) so the header/term logic is written once. The parse rule
/// lives on [`is_fully_blank`] and [`VocabFileContents`]; when no term column
/// resolves (unset, or a sibling file's column this one lacks) the read goes
/// permissive: every content record is kept, un-flagged — the editor still
/// shows the file while sync refuses it outright.
fn read_rows_passes<R, F>(
    reopen: F,
    limit: usize,
    term_column: Option<&str>,
) -> Result<VocabFileContents, String>
where
    F: Fn() -> Result<R, String>,
    R: Iterator<Item = Vec<String>>,
{
    // --- Pass A: totals + term-key occurrence counts ------------------------
    let mut headers = Vec::new();
    let mut total_records = 0usize;
    let mut skipped_records = 0usize;
    let mut key_counts: HashMap<String, u32> = HashMap::new();
    {
        let records = reopen()?;
        for (i, cells) in records.enumerate() {
            if i == 0 && looks_like_header(cells.first().map(String::as_str)) {
                headers = header_row_cells(cells);
                continue;
            }
            if is_fully_blank(&cells) {
                continue;
            }
            total_records += 1;
            if let Some(term_index) = resolve_term_index(&headers, term_column) {
                let term = cells.get(term_index).cloned().unwrap_or_default();
                if term.trim().is_empty() {
                    skipped_records += 1;
                } else {
                    *key_counts.entry(term.trim().to_lowercase()).or_insert(0) += 1;
                }
            }
        }
    }
    let term_index = resolve_term_index(&headers, term_column);
    let usable_records = match term_index {
        Some(_) => key_counts.values().map(|c| *c as usize).sum(),
        None => total_records,
    };
    let duplicate_records: usize = key_counts
        .values()
        .filter(|c| **c > 1)
        .map(|c| *c as usize - 1)
        .sum();

    // --- Pass B: compose the returned rows ----------------------------------
    // Losers = every occurrence of a duplicated key except the last. Problem
    // records compose first — duplicates (loser then winner), then no-term —
    // so the table surfaces them at the top (saving keeps that order); the
    // remaining quota fills with the earliest unique records. Each bucket is
    // capped by its share of `limit`, so over-limit truncation keeps the
    // problem records whole.
    let mut dup_rows: Vec<VocabRow> = Vec::new();
    let mut no_term_rows: Vec<VocabRow> = Vec::new();
    let mut rows: Vec<VocabRow> = Vec::new();
    let mut seen: HashMap<String, u32> = HashMap::new();
    {
        let records = reopen()?;
        for (i, cells) in records.enumerate() {
            // Same header rule as pass A — the header row must not become a
            // data row here (its "Term" value would be a key pass A never
            // counted).
            if i == 0 && looks_like_header(cells.first().map(String::as_str)) {
                continue;
            }
            if is_fully_blank(&cells) {
                continue;
            }
            let dup = match term_index {
                Some(term_index) => {
                    let term = cells.get(term_index).cloned().unwrap_or_default();
                    let key = term.trim().to_lowercase();
                    if key.is_empty() {
                        "no-term"
                    } else {
                        let count = key_counts[&key];
                        if count > 1 {
                            let ordinal = seen.entry(key.clone()).or_insert(0);
                            *ordinal += 1;
                            if *ordinal < count {
                                "loser"
                            } else {
                                "winner"
                            }
                        } else {
                            ""
                        }
                    }
                }
                None => "",
            };
            let row = VocabRow {
                cells,
                dup: dup.to_string(),
            };
            match dup {
                "no-term" => {
                    if dup_rows.len() + no_term_rows.len() < limit {
                        no_term_rows.push(row);
                    }
                }
                "" => {
                    if dup_rows.len() + no_term_rows.len() + rows.len() < limit {
                        rows.push(row);
                    }
                }
                _ => {
                    if dup_rows.len() < limit {
                        dup_rows.push(row);
                    }
                }
            }
        }
    }
    let mut composed = std::mem::take(&mut dup_rows);
    composed.append(&mut no_term_rows);
    composed.append(&mut rows);
    // The per-bucket caps bound memory during the walk (records arrive in
    // file order, so a bucket can admit early against stale counts); the
    // final truncate is the real `limit` — problem records keep priority.
    composed.truncate(limit);
    rows = composed;
    Ok(VocabFileContents {
        headers,
        rows,
        total_records,
        usable_records,
        skipped_records,
        duplicate_records,
    })
}

/// Overwrite one staged `.csv` with the editor's rows (header row included
/// when the file has one). Atomic by temp-file + rename, so a failed or
/// cancelled write can never truncate the staged file. The returned counts
/// re-apply the parse rule to the exact payload written — computed here, the
/// single authority, so the renderer's banner tracks the bytes on disk and
/// "the banner shows" and "sync refuses" can never diverge.
#[tauri::command]
pub async fn write_vocab_file_csv(
    source_id: String,
    filename: String,
    rows: Vec<Vec<String>>,
    term_column: Option<String>,
) -> Result<VocabCounts, String> {
    let path = file_path(&source_id, &filename)?;
    if !path.to_string_lossy().to_lowercase().ends_with(".csv") {
        return Err("write_vocab_file_csv is only for .csv files".to_string());
    }
    let counts = count_written_rows(&rows, term_column.as_deref());
    let size_bytes = write_csv_rows(&path, &rows)?;
    Ok(VocabCounts {
        size_bytes,
        ..counts
    })
}

/// The write path's count core: strip the header row (same heuristic as
/// every parse) and tally the parse rule over the data rows.
fn count_written_rows(rows: &[Vec<String>], term_column: Option<&str>) -> VocabCounts {
    let header = rows
        .first()
        .is_some_and(|r| looks_like_header(r.first().map(String::as_str)));
    let headers: Vec<String> = if header { rows[0].clone() } else { Vec::new() };
    let data = if header { &rows[1..] } else { rows };
    count_rows(data, resolve_term_index(&headers, term_column))
}

/// The parse rule's tallies over in-memory rows — shared by
/// [`count_written_rows`] so the editor read and the write commands answer
/// identically. Fully-blank rows are dropped before counting (see
/// [`is_fully_blank`]); with a term column, records whose term cell is empty
/// or trims to nothing count as skipped; repeated `trim().to_lowercase()`
/// terms beyond the first count as duplicates.
fn count_rows(rows: &[Vec<String>], term_index: Option<usize>) -> VocabCounts {
    let mut key_counts: HashMap<String, u32> = HashMap::new();
    let mut total_records = 0usize;
    let mut skipped_records = 0usize;
    for cells in rows {
        if is_fully_blank(cells) {
            continue;
        }
        total_records += 1;
        if let Some(i) = term_index {
            let term = cells.get(i).cloned().unwrap_or_default();
            if term.trim().is_empty() {
                skipped_records += 1;
            } else {
                *key_counts.entry(term.trim().to_lowercase()).or_insert(0) += 1;
            }
        }
    }
    let usable_records = match term_index {
        Some(_) => key_counts.values().map(|c| *c as usize).sum(),
        None => total_records,
    };
    let duplicate_records: usize = key_counts
        .values()
        .filter(|c| **c > 1)
        .map(|c| *c as usize - 1)
        .sum();
    VocabCounts {
        total_records,
        usable_records,
        skipped_records,
        duplicate_records,
        size_bytes: 0,
    }
}

/// Path-core of [`write_vocab_file_csv`] — temp-file + rename so a failed or
/// cancelled write can never truncate the staged file.
fn write_csv_rows(path: &Path, rows: &[Vec<String>]) -> Result<u64, String> {
    let tmp = path.with_extension("csv.tmp");
    {
        let mut w = csv::Writer::from_path(&tmp).map_err(|e| format!("write failed: {e}"))?;
        for row in rows {
            w.write_record(row)
                .map_err(|e| format!("write failed: {e}"))?;
        }
        w.flush().map_err(|e| format!("write failed: {e}"))?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("replace failed: {e}"))?;
    path.metadata().map(|m| m.len()).map_err(|e| e.to_string())
}

/// Overwrite one staged `.xlsx` with ExcelJS-written bytes (the renderer
/// serializes; Rust stores atomically). `rows` is the same payload the bytes
/// were built from, carried so the returned counts re-apply the parse rule
/// without re-opening the workbook — see [`write_vocab_file_csv`].
#[tauri::command]
pub async fn write_vocab_file_xlsx(
    source_id: String,
    filename: String,
    bytes: Vec<u8>,
    rows: Vec<Vec<String>>,
    term_column: Option<String>,
) -> Result<VocabCounts, String> {
    let path = file_path(&source_id, &filename)?;
    if !path.to_string_lossy().to_lowercase().ends_with(".xlsx") {
        return Err("write_vocab_file_xlsx is only for .xlsx files".to_string());
    }
    if bytes.is_empty() {
        return Err("refusing to write an empty workbook".to_string());
    }
    let mut counts = count_written_rows(&rows, term_column.as_deref());
    counts.size_bytes = bytes.len() as u64;
    let tmp = path.with_extension("xlsx.tmp");
    fs::write(&tmp, &bytes).map_err(|e| format!("write failed: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("replace failed: {e}"))?;
    Ok(counts)
}

/// Remove a source's whole file directory and drop its LanceDB table (a
/// missing table is not an error — deleting a never-synced source is normal).
#[tauri::command]
pub async fn delete_vocab_source(source_id: String) -> Result<(), String> {
    let dir = source_dir(&source_id)?;
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    crate::embeddings::drop_table_best_effort(&source_id).await;
    Ok(())
}

/// List every file under a source's staging directory, as `(filename, path)`
/// pairs sorted for deterministic diffs. A raw directory listing — what sync
/// may parse is narrowed by [`declared_files`].
pub fn list_source_files(source_id: &str) -> Result<Vec<(String, PathBuf)>, String> {
    let dir = source_dir(source_id)?;
    if !dir.exists() {
        return Ok(Vec::new());
    }
    list_dir_files(&dir)
}

/// Path-core of [`list_source_files`], so tests can drive it against a
/// temporary directory instead of the real staging dir.
fn list_dir_files(dir: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.is_file() {
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                out.push((name.to_string(), path));
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// Narrow a staging directory's listing to the files the source declares in
/// settings — the only ones that hold its data. Anything else in the
/// directory (a save's temp file, an Office lock file) is debris and must
/// never be parsed as source data. A declared file missing from the listing
/// stays missing; that is [`find_missing_staged`]'s check.
pub fn declared_files(
    files: Vec<(String, PathBuf)>,
    expected: &[String],
) -> Vec<(String, PathBuf)> {
    files
        .into_iter()
        .filter(|(name, _)| expected.iter().any(|e| e == name))
        .collect()
}

/// Which of `expected` filenames are absent from `staged`. `expected` is the
/// source's settings-declared file list, the only record that survives a
/// settings.json moved to a fresh install — without it, a missing staging
/// directory reads as "no files", the diff sees zero rows, and the sync
/// either no-ops "successfully" or (table present, files gone) deletes every
/// embedded row.
pub fn find_missing_staged(expected: &[String], staged: &[String]) -> Vec<String> {
    let have: HashSet<&str> = staged.iter().map(|s| s.as_str()).collect();
    expected
        .iter()
        .filter(|e| !have.contains(e.as_str()))
        .cloned()
        .collect()
}

fn today_date() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Days since epoch → a plain Y-M-D via civil_from_days (Howard Hinnant's
    // algorithm), avoiding a chrono dependency for this one display field.
    let days = (secs / 86400) as i64;
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::{
        count_written_rows, declared_files, drop_fully_empty_records, find_missing_staged,
        list_dir_files, parse_source_file, read_rows, write_csv_rows,
    };
    use std::fs;
    #[test]
    fn missing_lists_only_expected_files_absent_from_staging() {
        let missing = find_missing_staged(
            &["a.csv".into(), "b.xlsx".into(), "c.csv".into()],
            &["b.xlsx".into(), "extra.csv".into(), "c.csv".into()],
        );
        assert_eq!(missing, vec!["a.csv".to_string()]);
    }

    #[test]
    fn nothing_missing_when_staging_covers_expectations() {
        assert!(find_missing_staged(&["a.csv".into()], &["a.csv".into()]).is_empty());
    }

    #[test]
    fn empty_expectations_never_report_missing() {
        assert!(find_missing_staged(&[], &[]).is_empty());
    }

    /// Sync parses only what the source declares. A staging directory
    /// accumulates debris beside the real files — a save's temp file, an
    /// Office lock file — and feeding one to the workbook reader failed the
    /// whole sync with "Cannot detect file format".
    #[test]
    fn only_the_declared_files_are_source_data() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_declared_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.csv"), "Term\nsilver\n").unwrap();
        fs::write(dir.join("a.csv.tmp"), "Term\nsilver\n").unwrap();
        fs::write(dir.join("~$a.xlsx"), "locked").unwrap();

        let listed = list_dir_files(&dir).expect("list");
        assert_eq!(listed.len(), 3, "the raw listing sees everything");
        let files = declared_files(listed, &["a.csv".to_string()]);
        assert_eq!(
            files
                .iter()
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>(),
            ["a.csv"]
        );
        assert_eq!(
            parse_source_file(&files[0].1, "a.csv", Some("Term"))
                .expect("parse")
                .rows
                .len(),
            1
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// A declared file the reader cannot open fails by name, with a remedy —
    /// the reader's "Cannot detect file format" alone named neither.
    #[test]
    fn an_unreadable_workbook_is_reported_by_name_with_a_remedy() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_unreadable_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("export.xls");
        fs::write(&path, "<table><tr><td>not a workbook</td></tr></table>").unwrap();

        let err = parse_source_file(&path, "export.xls", Some("Term"))
            .err()
            .expect("not a workbook");
        assert!(
            err.contains("\"export.xls\" is not a readable spreadsheet"),
            "{err}"
        );
        assert!(
            err.contains("export it as .xlsx or .csv and re-upload"),
            "{err}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// No positional term fallback: sync refuses, naming the file and the
    /// problem, rather than silently embedding the first column.
    #[test]
    fn parse_refuses_when_no_term_role_is_assigned() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_strict_none_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("list.csv");
        fs::write(&path, "Term,Note\nsilver,x\n").unwrap();
        let err = parse_source_file(&path, "list.csv", None)
            .err()
            .expect("refused");
        assert!(err.contains("\"list.csv\""), "{err}");
        assert!(err.contains("no Term role is assigned"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_refuses_when_the_term_column_is_absent_from_the_file() {
        let dir =
            std::env::temp_dir().join(format!("ac_vocab_strict_absent_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("other.csv");
        fs::write(&path, "Label,Note\nmetal,x\n").unwrap();
        let err = parse_source_file(&path, "other.csv", Some("Term"))
            .err()
            .expect("refused");
        assert!(err.contains("\"other.csv\""), "{err}");
        assert!(err.contains("no \"Term\" column"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_refuses_a_headerless_file() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_strict_bare_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("raw.csv");
        // First cell carries a digit → not a header by the shared heuristic.
        fs::write(&path, "1,knife\n").unwrap();
        let err = parse_source_file(&path, "raw.csv", Some("term"))
            .err()
            .expect("refused");
        assert!(err.contains("\"raw.csv\""), "{err}");
        assert!(err.contains("no header row"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_succeeds_when_the_term_column_resolves() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_strict_ok_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("list.csv");
        fs::write(&path, "Note,Term\nx,silver\ny,\nz,bronze\n").unwrap();
        let parsed = parse_source_file(&path, "list.csv", Some("Term")).expect("parsed");
        assert_eq!(parsed.rows.len(), 2, "the no-term record is not embedded");
        assert_eq!(parsed.rows[0].term, "silver");
        assert_eq!(parsed.no_term_records, 1, "the no-term record is counted");
        let _ = fs::remove_dir_all(&dir);
    }

    /// A term that is only whitespace counts as no term — the trim().to_lowercase()
    /// key it would produce is empty, so sync could never embed it.
    #[test]
    fn parse_counts_a_whitespace_term_as_no_term() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_strict_ws_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("list.csv");
        fs::write(&path, "Note,Term\nx,silver\ny,   \n").unwrap();
        let parsed = parse_source_file(&path, "list.csv", Some("Term")).expect("parsed");
        assert_eq!(parsed.rows.len(), 1);
        assert_eq!(parsed.no_term_records, 1);
        let _ = fs::remove_dir_all(&dir);
    }

    /// An empty file still parses to no rows — nothing to refuse.
    #[test]
    fn parse_accepts_an_empty_file() {
        let dir =
            std::env::temp_dir().join(format!("ac_vocab_strict_empty_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("empty.csv");
        fs::write(&path, "").unwrap();
        assert_eq!(
            parse_source_file(&path, "empty.csv", Some("Term"))
                .expect("ok")
                .rows
                .len(),
            0
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// Permissive editor read: with no term column resolving, every content
    /// record is kept un-flagged, and fully-blank padding is dropped
    /// uncounted (the parse rule).
    #[test]
    fn read_rows_without_a_term_column_keeps_every_content_record() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_permissive_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("odd.csv");
        // The first column is empty on two records — the fallback used to
        // treat column 0 as the term and drop both. The last line trims to a
        // fully-blank record and must vanish.
        fs::write(&path, "Note,Term\nx,silver\n,gold\n,y\n,   \n").unwrap();
        let contents = read_rows(&path, usize::MAX, None).expect("read");
        assert_eq!(contents.headers, vec!["Note", "Term"]);
        assert_eq!(
            contents
                .rows
                .iter()
                .map(|r| r.cells[1].as_str())
                .collect::<Vec<_>>(),
            ["silver", "gold", "y"]
        );
        assert!(contents.rows.iter().all(|r| r.dup.is_empty()));
        assert_eq!(contents.total_records, 3);
        assert_eq!(contents.usable_records, 3);
        assert_eq!(contents.skipped_records, 0, "padding is dropped uncounted");
        assert_eq!(contents.duplicate_records, 0);
        // An absent name still reads permissively (a sibling file's column).
        let absent = read_rows(&path, usize::MAX, Some("Missing")).expect("read");
        assert_eq!(absent.rows.len(), 3);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Editor round-trip: read → write → read must be identity for a headed
    /// CSV (header row + data rows), including quoting of messy cells.
    /// The editor's load contract: `limit` truncates the returned rows while
    /// the counters still describe every record — the renderer never holds a
    /// million-row table. And a BOM-prefixed export must not glue \u{feff}
    /// onto the first header name.
    /// The problem-surfacing contract: duplicate pairs are flagged
    /// loser/winner, real no-term records are returned flagged `"no-term"`,
    /// both compose ahead of the unique records, and fully-blank padding is
    /// dropped uncounted (the parse rule).
    #[test]
    fn read_rows_flags_duplicates_and_skips_empty_terms() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_rt_dup_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("dup.csv");
        let body = "ID,Field Name,Term,Thesaurus\r\n\
            1,g,ceremonial staffs,A\r\n\
            2,g,wood blocks (printing blocks),B\r\n\
            ,,,\r\n\
            5,g,,A\r\n\
            3,g,ceremonial staffs,A\r\n\
            4,g,drum,C\r\n";
        fs::write(&path, body).unwrap();

        let full = read_rows(&path, usize::MAX, Some("Term")).expect("read");
        assert_eq!(full.total_records, 5, "the blank record is not counted");
        assert_eq!(full.usable_records, 4);
        assert_eq!(full.skipped_records, 1);
        assert_eq!(full.duplicate_records, 1);
        // Problem records compose first: the duplicate pair (loser then the
        // last occurrence), then the no-term record, then the earliest
        // unique records in file order.
        assert_eq!(
            full.rows
                .iter()
                .map(|r| (r.cells[2].as_str(), r.dup.as_str()))
                .collect::<Vec<_>>(),
            [
                ("ceremonial staffs", "loser"),
                ("ceremonial staffs", "winner"),
                ("", "no-term"),
                ("wood blocks (printing blocks)", ""),
                ("drum", ""),
            ]
        );

        // Over-limit: duplicates compose first (loser then winner), then the
        // no-term record, then the earliest unique records fill the rest.
        let limited = read_rows(&path, 3, Some("Term")).expect("read");
        assert_eq!(
            limited
                .rows
                .iter()
                .map(|r| (r.cells[2].as_str(), r.dup.as_str()))
                .collect::<Vec<_>>(),
            [
                ("ceremonial staffs", "loser"),
                ("ceremonial staffs", "winner"),
                ("", "no-term"),
            ]
        );
        assert_eq!(limited.usable_records, 4);
        let _ = fs::remove_dir_all(&dir);
    }

    /// The write path's fresh counts apply the same parse rule as the read:
    /// padding dropped uncounted, no-term records counted, repeated terms
    /// beyond the first counted as duplicates — so the renderer's banner
    /// tracks the exact bytes it just wrote.
    #[test]
    fn count_written_rows_applies_the_parse_rule() {
        let rows = vec![
            vec!["ID".into(), "Term".into()],
            vec!["1".into(), "staffs".into()],
            vec!["2".into(), "staffs".into()],
            vec!["3".into(), String::new()],
            vec![String::new(), String::new()],
            vec!["4".into(), "drum".into()],
            vec!["5".into(), "   ".into()],
        ];
        let counts = count_written_rows(&rows, Some("Term"));
        assert_eq!(counts.total_records, 5, "the blank row is not counted");
        assert_eq!(counts.usable_records, 3);
        assert_eq!(counts.skipped_records, 2, "empty and whitespace-only terms");
        assert_eq!(counts.duplicate_records, 1);
        // No term column resolving: permissive — content records count.
        let permissive = count_written_rows(&rows, Some("Missing"));
        assert_eq!(permissive.total_records, 5);
        assert_eq!(permissive.usable_records, 5);
        assert_eq!(permissive.skipped_records, 0);
        assert_eq!(permissive.duplicate_records, 0);
    }

    /// Staging compaction: fully-empty padding records are dropped from the
    /// staged CSV at upload; a rerun on clean bytes changes nothing.
    #[test]
    fn drop_fully_empty_records_compacts_padding_and_keeps_clean_files() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_rt_drop_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("padded.csv");
        let body = "ID,Field Name,Term,Thesaurus\r\n\
            313787,ObjObjectWorkTypeVgr,35mm cameras,Getty AAT\r\n\
            ,,,\r\n\
            ,,\r\n\
            302851,ObjObjectWorkTypeVgr,78 rpm records,Getty AAT\r\n\
            ,,,\r\n";
        fs::write(&path, body).unwrap();
        assert_eq!(drop_fully_empty_records(&path).unwrap(), 3);
        let compacted = fs::read(&path).unwrap();
        // The csv writer normalizes to LF terminators on rewrite.
        assert_eq!(
            String::from_utf8_lossy(&compacted),
            "ID,Field Name,Term,Thesaurus\n\
             313787,ObjObjectWorkTypeVgr,35mm cameras,Getty AAT\n\
             302851,ObjObjectWorkTypeVgr,78 rpm records,Getty AAT\n"
        );
        // A rerun on already-clean bytes drops nothing and leaves the file
        // byte-identical.
        assert_eq!(drop_fully_empty_records(&path).unwrap(), 0);
        assert_eq!(fs::read(&path).unwrap(), compacted);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_rows_counts_all_and_truncates_and_strips_bom() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_rt_lim_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("big.csv");
        let mut body = String::from("\u{feff}ID,Field Name,Term,Thesaurus\r\n");
        for i in 0..200 {
            body.push_str(&format!("{i},grp,term {i},NHB\r\n"));
        }
        fs::write(&path, &body).unwrap();
        let limited = read_rows(&path, 10, Some("Term")).expect("read");
        assert_eq!(limited.headers.first().map(String::as_str), Some("ID"));
        assert_eq!(limited.rows.len(), 10);
        assert_eq!(limited.total_records, 200);
        assert_eq!(limited.usable_records, 200);
        assert_eq!(limited.skipped_records, 0);
        let full = read_rows(&path, usize::MAX, Some("Term")).expect("read");
        assert_eq!(full.rows.len(), 200);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn csv_editor_round_trip_preserves_headers_and_quoted_cells() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_rt_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("list.csv");
        let headers = vec!["Term".to_string(), "Note, tricky".to_string()];
        let rows = vec![
            vec!["kris".to_string(), "a dagger; \"wavy\"".to_string()],
            vec!["bowl".to_string(), String::new()],
        ];
        let written = write_csv_rows(&path, &[headers.clone(), rows[0].clone(), rows[1].clone()])
            .expect("write");
        assert!(written > 0);

        let read_back = read_rows(&path, usize::MAX, None).expect("read");
        assert_eq!(read_back.headers, headers);
        assert_eq!(
            read_back
                .rows
                .iter()
                .map(|r| r.cells.clone())
                .collect::<Vec<_>>(),
            rows
        );
        assert_eq!(read_back.total_records, rows.len());
        assert_eq!(read_back.usable_records, rows.len());
        assert_eq!(read_back.skipped_records, 0);
        assert_eq!(read_back.duplicate_records, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A headerless CSV round-trips as data-only: no phantom header row is
    /// invented on read, and the write emits exactly the data rows.
    #[test]
    fn csv_headerless_round_trip_stays_headerless() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_rt_hl_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("raw.csv");
        // First cell carries a digit → not a header by the shared heuristic.
        fs::write(&path, "1,knife\n2,blade\n").unwrap();
        let contents = read_rows(&path, usize::MAX, None).expect("read");
        assert!(contents.headers.is_empty());
        assert_eq!(
            contents
                .rows
                .iter()
                .map(|r| r.cells.clone())
                .collect::<Vec<_>>(),
            vec![vec!["1", "knife"], vec!["2", "blade"]]
        );
        assert_eq!(contents.total_records, 2);
        let plain: Vec<Vec<String>> = contents.rows.iter().map(|r| r.cells.clone()).collect();
        write_csv_rows(&path, &plain).expect("write");
        let again = read_rows(&path, usize::MAX, None).expect("re-read");
        assert_eq!(again, contents);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A failed write keeps the original bytes — the temp+rename discipline.
    #[test]
    fn csv_write_failure_keeps_the_original_bytes() {
        let dir = std::env::temp_dir().join(format!("ac_vocab_rt_fail_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("keep.csv");
        fs::write(&path, "Term\nkris\n").unwrap();
        // A directory squatting on the temp path makes the writer fail.
        fs::create_dir_all(dir.join("keep.csv.tmp")).unwrap();
        assert!(write_csv_rows(&path, &[vec!["x".into()]]).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"Term\nkris\n");
        let _ = fs::remove_dir_all(&dir);
    }
}
