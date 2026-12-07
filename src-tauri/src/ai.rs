//! Cataloguing via the active AI provider, run from Rust so API keys never
//! reach the renderer and all model egress stays server-side. The pipeline's
//! normative shape is docs/architecture/pipeline.md.
//!
//! Layout: [`types`] shared payload types · [`transport`] HTTP envelope ·
//! [`logging`] Logs Viewer redaction + stage events · [`prompt`] prompt
//! construction · [`completion`] chat-completions round trip · [`response`]
//! XML-contract parsers. Commands, cancellation and this doc stay here as the
//! facade.

mod completion;
mod logging;
mod prompt;
mod ratelimit;
mod response;
mod selection;
mod transport;
mod types;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Runtime, State};
use tokio::sync::oneshot;

// Items consumed by sibling modules (`embeddings`, `lib.rs`) are re-exported
// here so external paths like `crate::ai::shared_client` stay valid.
pub(crate) use completion::{
    substitute_tokens, ImageData, Turn, TurnRole, CUSTOM_IMAGE_TOKEN, CUSTOM_INPUT_TOKEN,
    CUSTOM_MIME_TOKEN,
};
pub(crate) use ratelimit::{send_with_retry, Pacing, SendError, Wait};
pub(crate) use transport::do_completion;
pub(crate) use transport::{
    embeddings_root, fetch_advertised_embedding_models, fetch_advertised_models, shared_client,
    validated_base_url,
};
pub use types::{
    ApiFormat, ArtefactColumnSpec, ArtefactInput, CatalogueResult, ConnectionTest, FieldSpec,
    Provider, Suggestion,
};
pub(crate) use types::{ComponentNet, NetCandidate, ResolvedVocab};

use logging::{
    busy_call_event, emit_catalogue_progress, log_headers, log_stage, next_call_group, redact_body,
    terminal_call_event, VerbosePayload,
};
pub(crate) use prompt::xml_escape_text;
use prompt::{build_partition_prompt, build_unified_prompt, build_validation_prompt};
pub(crate) use response::{extract_tag_block, for_each_tag_block, strip_code_fence, tag_attr};
use response::{
    looks_like_unrecognized_response, parse_partition_response, parse_unified_response,
    parse_validation_response,
};
use selection::{
    assign_group_winners, candidate_kinds, cap_validated_picks, cosine_sim, dedupe_near_duplicates,
    effective_net, effective_shortlist, fuse_by_max_cosine, merge_kind_specializations,
    resolved_group_kinds, sort_by_score_desc, split_components, suggestions_with_alternates,
    NEAR_DUP_THRESHOLD,
};

/// Sentinel error string the renderer recognises as a cancellation (vs. a real
/// transport/provider failure). Kept short and unlikely to collide so a genuine
/// provider error quoting it can't masquerade as a cancel.
pub const CANCEL_ERROR: &str = "__ac_cancelled__";

/// In-flight cancellation handles, keyed by the per-call job id the renderer
/// supplies (`"row-<uid>"`, one outstanding call per row at most). Registered
/// in `catalogue_artefact` and fired by `cancel_catalogue`. Arc<Mutex<...>> so
/// it can be shared through Tauri's `State` without `Send`/lifetime issues.
pub type CancelRegistry = Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>;

/// Construct the empty registry; managed by the Tauri app in `lib.rs`.
pub fn default_registry() -> CancelRegistry {
    Arc::new(Mutex::new(HashMap::new()))
}

/// Cancel an in-flight `catalogue_artefact` call by job id. Idempotent: a job
/// that already finished (or was never registered) is a no-op. Firing the
/// oneshot makes the matching `select!` in `catalogue_artefact` drop the
/// reqwest future, closing the socket — a real transport-level abort, not just
/// a renderer-side status flip.
#[tauri::command]
pub async fn cancel_catalogue(
    cancel_registry: State<'_, CancelRegistry>,
    job_id: String,
) -> Result<(), String> {
    let tx = {
        cancel_registry
            .lock()
            .map_err(|e| format!("cancel registry poisoned: {e}"))?
            .remove(&job_id)
    };
    // A send error means the receiver was already dropped (call finished); the
    // cancel is moot but still successful from the caller's perspective.
    let _ = tx.map(|tx| tx.send(()));
    Ok(())
}

/// Default candidate count the embedding search returns per vocab field before
/// validation (the "net"). User-configurable via `Settings.vocabNetCount`,
/// overridable per field (`FieldSpec.netCount`). Kept generous so validation
/// has a wide net to reject from — recall is retrieval's job, picking is the
/// judge's, and a stingy net starves the judge of true positives ranked just
/// outside it.
const DEFAULT_VOCAB_NET_COUNT: usize = 50;
/// Default alternates per kind in the review UI. User-configurable via
/// `Settings.vocabShortlistCount`, overridable per field
/// (`FieldSpec.shortlistCount`).
const DEFAULT_VOCAB_SHORTLIST_COUNT: usize = 3;

/// Per-call logging + progress context threaded into `resolve_vocab_fields`,
/// which otherwise has no handle on the app. Gives the embeddings transport
/// the same boundary logging `do_completion` gives the chat calls: a progress
/// tick plus a busy event carrying the request envelope (body redacted) per
/// call start, and one terminal event carrying the outcome — each under its
/// own `next_call_group()` group so the renderer resolves the in-flight dot
/// when the terminal lands.
struct EmbedCallLogger<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    row_id: &'a str,
    /// The stage plan rides the event payload (the renderer names its nodes
    /// after it); the node plan numbers the tick.
    stages: &'a [&'static str],
    /// The run's node plan; both embed calls tick the `retrieval` node's
    /// position in it (the two calls share one flow node).
    nodes: &'a [&'static str],
}

impl<R: Runtime> EmbedCallLogger<'_, R> {
    /// Emit one embeddings call's progress tick and busy event. Returns the
    /// group id the matching [`Self::terminal`] event must carry. Both embed
    /// calls tick the same `retrieval` node, so only the log label
    /// distinguishes them here.
    fn busy(
        &self,
        label: &str,
        request: &crate::embeddings::EmbedRequest,
        api_key: &str,
    ) -> String {
        emit_catalogue_progress(
            self.app,
            self.row_id,
            node_slot(self.nodes, "retrieval"),
            self.nodes.len(),
            "retrieval",
            self.stages,
        );
        let job_group = next_call_group();
        log_stage(
            self.app,
            busy_call_event(
                job_group.clone(),
                Some(self.row_id.to_string()),
                Some(label.to_string()),
                Some(request.url.clone()),
                VerbosePayload {
                    method: Some("POST".to_string()),
                    url: Some(request.url.clone()),
                    headers: Some(log_headers(&request.auth, api_key)),
                    body: Some(redact_body(&request.body)),
                    ..Default::default()
                },
            ),
        );
        job_group
    }

    /// Emit one embeddings call's terminal event: `outcome`'s description on
    /// success, its error string on failure. Embeddings responses carry no
    /// parsed HTTP status here, so success is conveyed by the event status
    /// alone (the transport errors on anything non-2xx).
    fn terminal(&self, job_group: &str, started: Instant, outcome: &Result<String, String>) {
        let elapsed = started.elapsed().as_millis() as u64;
        let (status, description, error) = match outcome {
            Ok(d) => ("ok", Some(d.clone()), None),
            Err(e) => ("fail", None, Some(e.clone())),
        };
        log_stage(
            self.app,
            terminal_call_event(
                status == "ok",
                job_group.to_string(),
                Some(self.row_id.to_string()),
                None,
                Some(match outcome {
                    Ok(d) => format!("{d} ({elapsed}ms)"),
                    Err(e) => e.clone(),
                }),
                Some(elapsed),
                VerbosePayload {
                    method: Some("POST".to_string()),
                    description,
                    error,
                    ..Default::default()
                },
            ),
        );
    }
}

/// Resolve every controlled-vocabulary field via per-field embedding search.
///
/// Each **distinct component** text is embedded in one batched call and
/// searched against that field's LanceDB tables. Results across
/// sources/modalities are fused by **max cosine similarity**,
/// and each component's full fused pool — up to the field's effective net —
/// becomes its candidate group: validation judges every candidate, and the
/// review UI slices each group to the field's shortlist for alternates. No
/// thesaurus tiebreak — candidate ranking is the embedding's alone, and final
/// selection is validation's (then the post-validation cap + gate).
///
/// Component sources: the judge's partition (`components`) when it produced a
/// list for the field, else the field's `<extraction>` split on semicolons
/// (`split_components`; single-component fields never split). Near-identical
/// components (mutual cosine ≥ `NEAR_DUP_THRESHOLD`) are merged before
/// searching, first kept. Best-effort on the *search* leg (a missing LanceDB
/// table leaves the field with an empty group, surfaced as "no match"), but
/// the two embedding calls are hard failures: a failed `embed_texts` aborts
/// the whole row (no candidates possible), and — since embedding providers
/// must be multimodal — a failed `embed_image` also aborts the row
/// rather than silently degrading to text-only. A field with no usable
/// components yields no groups and warns downstream.
/// Read a row's artefact image, or hard-fail with a named row error: the
/// image is a mandatory pipeline input (the import gate guarantees the column
/// resolves), so a row arriving without its extracted path is a data problem
/// the user must fix — never a silent text-only degradation. The renderer is
/// untrusted, so the absolute image path is validated to lie inside the image
/// scratch dir before it is read.
fn read_row_image(image_path: Option<&str>) -> Result<ImageData, String> {
    match image_path {
        Some(p) if !p.is_empty() => {
            let resolved = crate::images::validate_scratch_path(p)?;
            let bytes = std::fs::read(&resolved).map_err(|e| format!("read image failed: {e}"))?;
            Ok(ImageData {
                bytes,
                mime: guess_mime(p),
            })
        }
        _ => Err("no image on this row — the Image column's cell is empty; attach the photo and retry the row".to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn resolve_vocab_fields<R: Runtime>(
    embedding_provider: &crate::embeddings::EmbeddingProvider,
    fields: &[FieldSpec],
    components: &HashMap<String, Vec<String>>,
    extractions: &HashMap<String, String>,
    image: Option<&ImageData>,
    net_count: usize,
    logger: &EmbedCallLogger<'_, R>,
) -> Result<(Vec<ResolvedVocab>, Vec<String>), String> {
    let mut warnings: Vec<String> = Vec::new();
    let mut out: Vec<ResolvedVocab> = Vec::new();
    // Collect the per-field component texts to embed in ONE batched call.
    // (i, field, components) for vocab fields with sources; fields with no
    // usable components record empty groups so they surface as "no match".
    let to_embed: Vec<(usize, &FieldSpec, Vec<String>)> = fields
        .iter()
        .enumerate()
        .filter(|(_, f)| f.field_type == "vocab" && !f.vocab_source_ids.is_empty())
        .filter_map(|(i, f)| {
            let comps = match components.get(&f.name) {
                Some(list) if !list.is_empty() => list.clone(),
                _ => {
                    let extraction = extractions.get(&f.name).cloned().unwrap_or_default();
                    split_components(f, &extraction)
                }
            };
            let comps: Vec<String> = comps.into_iter().filter(|c| !c.trim().is_empty()).collect();
            if comps.is_empty() {
                out.push(ResolvedVocab {
                    field_index: i,
                    groups: Vec::new(),
                });
                None
            } else {
                Some((i, f, comps))
            }
        })
        .collect();
    if to_embed.is_empty() {
        return Ok((out, warnings));
    }

    // One batched embedding of all component texts. A failure here means no
    // vocab candidates are possible — propagate as a hard row failure. A
    // request that can't even be built (a defective custom template) fails
    // before anything is logged, as `do_completion` does.
    let texts: Vec<String> = to_embed
        .iter()
        .flat_map(|(_, _, c)| c.iter().cloned())
        .collect();
    let texts_request = crate::embeddings::embed_texts_request(embedding_provider, &texts)
        .map_err(|e| format!("per-component embedding failed: {e}"))?;
    let texts_group = logger.busy("Embed Texts", &texts_request, &embedding_provider.api_key);
    let started = Instant::now();
    let text_vectors = crate::embeddings::embed_texts(embedding_provider, &texts)
        .await
        .map_err(|e| format!("per-component embedding failed: {e}"));
    logger.terminal(
        &texts_group,
        started,
        &text_vectors
            .as_ref()
            .map(|v| format!("{} vectors", v.len()))
            .map_err(|e| e.clone()),
    );
    let text_vectors = text_vectors?;
    if text_vectors.is_empty() {
        return Err("per-component embedding returned no vectors".to_string());
    }

    // Image embedding is mandatory when an image is present (providers are
    // multimodal). Transient failures are retried inside the transport; any
    // remaining failure hard-fails this row so the user sees the problem
    // instead of silently getting text-only retrieval.
    let image_vector = match image {
        Some(img) => {
            let image_request = crate::embeddings::embed_image_request(embedding_provider, img)
                .map_err(|e| format!("image embedding failed: {e}"))?;
            let image_group =
                logger.busy("Embed Image", &image_request, &embedding_provider.api_key);
            let started = Instant::now();
            let result = crate::embeddings::embed_image(embedding_provider, img).await;
            logger.terminal(
                &image_group,
                started,
                &result
                    .as_ref()
                    .map(|_| "1 image vector".to_string())
                    .map_err(|e| e.clone()),
            );
            Some(result.map_err(|e| {
                format!(
                    "image embedding failed: {} — the active embedding model must accept \
                     image input; pick a multimodal embedding model",
                    e
                )
            })?)
        }
        None => None,
    };

    // Walk the flattened component vectors in embedding order, merging
    // near-identical components (first kept) and searching each survivor.
    // Each field searches with its own effective net (per-field override, else
    // the run's global).
    let mut group_lists: Vec<Vec<ComponentNet>> = to_embed
        .iter()
        .map(|(_, _, comps)| Vec::with_capacity(comps.len()))
        .collect();
    let field_nets: Vec<usize> = to_embed
        .iter()
        .map(|(_, field, _)| effective_net(field, net_count))
        .collect();
    // The image vector is row-constant, so its search results per source are
    // identical for every component — search each unique source once, at the
    // widest net any binding field asks for, and fuse the same hits into every
    // group that binds it (text searches stay per-component; each component is
    // a distinct vector).
    let mut image_net: HashMap<String, usize> = HashMap::new();
    for ((_, field, _), &net) in to_embed.iter().zip(&field_nets) {
        for source_id in &field.vocab_source_ids {
            image_net
                .entry(source_id.clone())
                .and_modify(|n| *n = (*n).max(net))
                .or_insert(net);
        }
    }
    let mut image_hits: HashMap<String, Vec<crate::embeddings::CandidateTerm>> = HashMap::new();
    let mut flat = 0usize;
    for (ti, (_, field, comps)) in to_embed.iter().enumerate() {
        // Embedding-space merge: two judge components that are the same text
        // in vector space are one component; keep the first.
        let mut kept: Vec<(usize, &[f32])> = Vec::new();
        for (ci, vector) in text_vectors.iter().skip(flat).take(comps.len()).enumerate() {
            if kept
                .iter()
                .any(|(_, kv)| cosine_sim(kv, vector) >= NEAR_DUP_THRESHOLD)
            {
                warnings.push(format!(
                    "{}: merged near-identical component \"{}\" into an earlier one",
                    field.name, comps[ci]
                ));
                continue;
            }
            kept.push((ci, vector));
        }
        let net = field_nets[ti];
        for (ci, vector) in &kept {
            // Fused best cosine per candidate, keyed by lowercased term so the
            // same term surfacing from multiple sources/modalities merges at
            // its highest score.
            let mut fused: HashMap<String, NetCandidate> = HashMap::new();
            for source_id in &field.vocab_source_ids {
                // A failed search silently shrinks that source's candidates —
                // surface it rather than dropping it.
                match crate::embeddings::search_similar(source_id, vector, net).await {
                    Ok(hits) => fuse_by_max_cosine(&mut fused, &hits),
                    Err(e) => warnings.push(format!(
                        "{}: text search against source {source_id} failed ({e}); its candidates are missing from this component's net",
                        field.name
                    )),
                }
                if let Some(iv) = &image_vector {
                    let hits = match image_hits.get(source_id) {
                        Some(hits) => hits.clone(),
                        None => {
                            let search_net = image_net.get(source_id).copied().unwrap_or(net);
                            match crate::embeddings::search_similar(source_id, iv, search_net).await
                            {
                                Ok(hits) => {
                                    image_hits.insert(source_id.clone(), hits.clone());
                                    hits
                                }
                                Err(e) => {
                                    warnings.push(format!(
                                        "image search against source {source_id} failed ({e}); its candidates are missing"
                                    ));
                                    Vec::new()
                                }
                            }
                        }
                    };
                    if !hits.is_empty() {
                        fuse_by_max_cosine(&mut fused, &hits);
                    }
                }
            }
            let mut ranked: Vec<NetCandidate> = fused.into_values().collect();
            // Sort by cosine desc (stable on equal). No thesaurus tiebreak —
            // validation owns final selection, and the user's per-field prompt
            // guides it.
            sort_by_score_desc(&mut ranked, |c| c.score);
            // The group keeps the FULL net: the judge rejects from the whole
            // pool; only the review UI's alternates slice to the shortlist.
            ranked.truncate(net);
            group_lists[ti].push(ComponentNet {
                extraction: comps[*ci].clone(),
                candidates: ranked,
            });
        }
        flat += comps.len();
    }
    for ((i, _, _), groups) in to_embed.iter().zip(group_lists) {
        out.push(ResolvedVocab {
            field_index: *i,
            groups,
        });
    }
    Ok((out, warnings))
}

/// The provider calls `catalogue_artefact` will make, in execution order — the
/// gate authority for the whole run. Partition: the `!multi_specs` block (the
/// judge runs for multi-component fields, always); the embed calls: the
/// `has_vocab` + provider match, the image embed additionally gated on an
/// image being present; validation: the validation block, which additionally
/// requires a non-empty candidate set at runtime — one of the cases (with
/// `embed_texts` skipped when no field yields components) where the run makes
/// fewer calls than planned and the counter stops one short while the row
/// completes.
fn call_plan(fields: &[FieldSpec], has_embedding: bool, has_image: bool) -> Vec<&'static str> {
    let has_vocab = fields
        .iter()
        .any(|f| f.field_type == "vocab" && !f.vocab_source_ids.is_empty());
    let has_multi = fields
        .iter()
        .any(|f| f.field_type == "vocab" && f.max_components != 1);
    let mut plan = vec!["analysis"];
    if has_multi {
        plan.push("partition");
    }
    if has_vocab && has_embedding {
        plan.push("embed_texts");
        if has_image {
            plan.push("embed_image");
        }
    }
    if has_vocab && has_embedding {
        plan.push("validation");
    }
    plan
}

/// The stage sequence the renderer names its flow-chart nodes after: the call
/// plan folded to stage ids (the two embed calls → `retrieval`) — derived
/// from [`call_plan`], never re-deciding its gates.
fn stage_plan(fields: &[FieldSpec], has_embedding: bool, has_image: bool) -> Vec<&'static str> {
    let mut stages: Vec<&'static str> = Vec::new();
    for call in call_plan(fields, has_embedding, has_image) {
        let stage = match call {
            "embed_texts" | "embed_image" => "retrieval",
            s => s,
        };
        if stages.last() != Some(&stage) {
            stages.push(stage);
        }
    }
    stages
}

/// The run's node sequence for the row counter: [`stage_plan`] with `parse`
/// inserted after `analysis` — the same walk the Pipeline tab shows for one
/// record (its import and complete nodes bracket the run). Step numbers are
/// dense 1-based positions here, so the counter never gaps or regresses.
fn node_plan(stages: &[&'static str]) -> Vec<&'static str> {
    let mut nodes: Vec<&'static str> = Vec::with_capacity(stages.len() + 1);
    for stage in stages {
        nodes.push(stage);
        if *stage == "analysis" {
            nodes.push("parse");
        }
    }
    nodes
}

/// 1-based position of a stage id in the node plan.
fn node_slot(nodes: &[&'static str], stage: &str) -> usize {
    nodes
        .iter()
        .position(|&s| s == stage)
        .expect("unknown stage id")
        + 1
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn catalogue_artefact<R: Runtime>(
    app: AppHandle<R>,
    cancel_registry: State<'_, CancelRegistry>,
    job_id: String,
    provider: Provider,
    fields: Vec<FieldSpec>,
    artefact: ArtefactInput,
    embedding_provider: Option<crate::embeddings::EmbeddingProvider>,
    // Candidates the embedding search returns per vocab field before
    // validation. Frontend sends `netCount`; Tauri maps camelCase → snake_case.
    // An `Option<T>` command param is optional by default (absent → `None`),
    // so no `#[serde(default)]` is needed (that attribute is only valid on
    // struct fields, not function parameters).
    net_count: Option<usize>,
    // Final picks per vocab field after validation. Frontend sends
    // `shortlistCount`.
    shortlist_count: Option<usize>,
) -> Result<CatalogueResult, String> {
    let net_count = net_count.unwrap_or(DEFAULT_VOCAB_NET_COUNT).max(1);
    let shortlist_count = shortlist_count
        .unwrap_or(DEFAULT_VOCAB_SHORTLIST_COUNT)
        .clamp(1, net_count);

    // Read the image once; both transports consume the same bytes. The image
    // is a mandatory input: the import gate guarantees the column resolves and
    // the renderer sends every row's extracted path, so a row arriving here
    // without one is a data problem the user must fix — a named row error, not
    // a silent text-only degradation. The renderer is untrusted, so the
    // absolute image path is validated to lie inside the image scratch dir
    // before it is read.
    let image = read_row_image(artefact.image_path.as_deref())?;
    // Always Some from here on (the read hard-fails the missing case); kept
    // as an Option so the downstream call sites — which also serve tests and
    // paths built before the mandate — read unchanged.
    let image = Some(image);

    // Register this call's cancel signal before starting any work so a
    // cancel that arrives the instant the pipeline begins can't race past the
    // registration. A stale sender under this key (only possible if a previous
    // call for the same job was dropped without being removed) is replaced and
    // dropped — its receiver is already gone.
    let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
    {
        let mut map = cancel_registry
            .lock()
            .map_err(|e| format!("cancel registry poisoned: {e}"))?;
        map.insert(job_id.clone(), cancel_tx);
    }
    // Drop-guard: whatever path we take out of this function, the entry must be
    // removed or a later cancel for the same job id finds a dead sender.
    struct CancelGuard<'a> {
        registry: &'a CancelRegistry,
        job_id: String,
    }
    impl Drop for CancelGuard<'_> {
        fn drop(&mut self) {
            if let Ok(mut map) = self.registry.lock() {
                map.remove(&self.job_id);
            }
        }
    }
    let _guard = CancelGuard {
        registry: &cancel_registry,
        job_id: job_id.clone(),
    };

    // The whole per-row pipeline races the cancel signal as one unit, so
    // Stop/Cancel works the same whether a row is mid-artefact-analysis,
    // mid-embed, or mid-validation. Dropping the future on cancel aborts its
    // in-flight reqwest request (the client closes the connection on drop).
    let app_for_pipeline = app.clone();
    // The call plan is the gate authority for one run; the stage plan (the
    // renderer's named flow nodes) folds it; the node plan numbers the row
    // counter's walk through those nodes. Bound once so every progress event
    // carries the same plan.
    let has_image = image.is_some();
    let stages = stage_plan(&fields, embedding_provider.is_some(), has_image);
    let nodes = node_plan(&stages);
    let job_id_for_events = job_id.clone();
    let pipeline = async move {
        emit_catalogue_progress(
            &app_for_pipeline,
            &job_id_for_events,
            node_slot(&nodes, "analysis"),
            nodes.len(),
            "analysis",
            &stages,
        );
        // --- Artefact analysis: unified prompt (image attached here, once) ---
        // Reused verbatim as the first turn of the validation thread so the
        // model keeps the image, the persona, and the <artefact_file> record
        // in context while validating candidates.
        let unified_prompt = build_unified_prompt(
            &artefact.artefact_analysis_system_prompt,
            &artefact.image_prompt,
            &artefact.artefact_columns,
            &fields,
            &artefact.record,
        );
        let turns1 = vec![Turn {
            role: TurnRole::User,
            text: unified_prompt.clone(),
            image: image.clone(),
        }];

        // --- Partition (multi-component fields) ---
        // One focused AI call names each multi-component field's distinct
        // components. Quota-free by construction: the prompt builder never
        // sees `max_components`, so the model can't pad to a number it wasn't
        // shown — the post-validation cut enforces the cap instead. Any
        // failure (or a field the judge didn't answer) falls back to the
        // extraction's semicolon split, with a warning for traceability.
        //
        // The judge's prompt needs only the image + record — never analysis
        // output — so it runs concurrently with artefact analysis (`join!`),
        // hiding one full vision round-trip. Both futures ride the pipeline's
        // single cancel race; Stop drops both in-flight requests.
        let multi_specs: Vec<FieldSpec> = fields
            .iter()
            .filter(|f| f.field_type == "vocab" && f.max_components != 1)
            .cloned()
            .collect();
        let partition_fut = async {
            if multi_specs.is_empty() {
                return (HashMap::new(), Vec::new());
            }
            let partition_prompt = build_partition_prompt(
                &artefact.partition_system_prompt,
                &multi_specs,
                &artefact.record,
            );
            let turns2 = vec![Turn {
                role: TurnRole::User,
                text: partition_prompt,
                image: image.clone(),
            }];
            match do_completion(
                &app_for_pipeline,
                &provider,
                "Component Partition",
                &job_id_for_events,
                &turns2,
            )
            .await
            {
                Ok((partition_content, _partition_group)) => {
                    parse_partition_response(&partition_content, &multi_specs)
                }
                Err(e) => (
                    HashMap::new(),
                    vec![format!(
                        "Component partition failed: {e} — falling back to the extraction split"
                    )],
                ),
            }
        };
        let analysis_fut = do_completion(
            &app_for_pipeline,
            &provider,
            "Artefact Analysis",
            &job_id_for_events,
            &turns1,
        );
        let (analysis_res, (components_by_field, partition_warnings)) =
            tokio::join!(analysis_fut, partition_fut);
        let (content1, _analysis_group) = analysis_res?;

        // Parse tick before parsing, and the partition tick here rather than
        // at the judge's call start: that call races analysis (the join above),
        // so a tick at its start would pin the counter on partition for the
        // whole analysis round-trip. Ticking both after the reply keeps the
        // counter's node walk in order.
        emit_catalogue_progress(
            &app_for_pipeline,
            &job_id_for_events,
            node_slot(&nodes, "parse"),
            nodes.len(),
            "parse",
            &stages,
        );
        let parsed = parse_unified_response(&content1, &fields);
        if !multi_specs.is_empty() {
            emit_catalogue_progress(
                &app_for_pipeline,
                &job_id_for_events,
                node_slot(&nodes, "partition"),
                nodes.len(),
                "partition",
                &stages,
            );
        }

        // Fail loudly when artefact analysis ignored the contract entirely. A 200
        // with no <image_description>/<extraction>/<open_field> is the signature
        // of a wrong model (free-router landing on a moderation model like
        // "User Safety: safe", or a non-instruct model). Surfacing it as a hard,
        // named error beats silent empty fields + vague per-field warnings, and
        // lets the renderer's fail-fast path stop the run instead of dragging
        // every remaining row through it.
        if looks_like_unrecognized_response(&content1) {
            return Err(format!(
                "Artefact analysis returned an unrecognized response (no XML tags). \
                 The configured model {:?} may not be vision- or instruction-capable — \
                 check the active provider's model (avoid free/auto routers and \
                 moderation models). Response was: {:?}",
                provider.model,
                content1.chars().take(200).collect::<String>()
            ));
        }

        // --- Embedding: per-component text → candidate group ---
        // Only when there's at least one vocab field with a usable source AND an
        // embedding provider. Otherwise validation is pointless and is skipped.
        let has_vocab = fields
            .iter()
            .any(|f| f.field_type == "vocab" && !f.vocab_source_ids.is_empty());
        let (resolved_vocab, resolve_warnings): (Vec<ResolvedVocab>, Vec<String>) = if has_vocab {
            match embedding_provider.as_ref() {
                Some(ep) => {
                    let logger = EmbedCallLogger {
                        app: &app_for_pipeline,
                        row_id: &job_id_for_events,
                        stages: &stages,
                        nodes: &nodes,
                    };
                    resolve_vocab_fields(
                        ep,
                        &fields,
                        &components_by_field,
                        &parsed.extractions,
                        image.as_ref(),
                        net_count,
                        &logger,
                    )
                    .await?
                }
                None => (Vec::new(), Vec::new()),
            }
        } else {
            (Vec::new(), Vec::new())
        };

        // --- Validation, threaded & trimmed from artefact analysis ---
        // The assistant turn replays a TRIMMED artefact-analysis answer:
        // image_description + extractions only. The <open_field> answers are
        // irrelevant to vocab validation and would only add tokens. The image
        // is re-sent via the replayed artefact-analysis user turn because
        // vision-grounded disambiguation is validation's purpose; this is the
        // bulk of the token cost and is a deliberate, one-line-reversible
        // decision.
        let mut vocab_suggestions: HashMap<String, Vec<Suggestion>> = HashMap::new();
        let mut vocab_warnings: Vec<String> = Vec::new();
        if has_vocab && !resolved_vocab.is_empty() {
            // Build the per-field group references for the prompt. No cap
            // here: the perceiver sees every component group the judge (or
            // the fallback split) produced — the max_components cut applies
            // to its validated picks afterwards.
            let shortlist_refs: Vec<(usize, &FieldSpec, &str, &[ComponentNet])> = resolved_vocab
                .iter()
                .filter_map(|rv| {
                    let field = fields.get(rv.field_index)?;
                    let extracted = parsed
                        .extractions
                        .get(&field.name)
                        .map(String::as_str)
                        .unwrap_or("");
                    Some((rv.field_index, field, extracted, rv.groups.as_slice()))
                })
                .collect();
            if !shortlist_refs.is_empty() {
                emit_catalogue_progress(
                    &app_for_pipeline,
                    &job_id_for_events,
                    node_slot(&nodes, "validation"),
                    nodes.len(),
                    "validation",
                    &stages,
                );
                let validation_prompt = build_validation_prompt(&shortlist_refs);
                let trimmed_assistant = trim_for_validation(&content1);
                let turns3 = vec![
                    Turn {
                        role: TurnRole::User,
                        text: unified_prompt,
                        image: image.clone(),
                    },
                    Turn {
                        role: TurnRole::Assistant,
                        text: trimmed_assistant,
                        image: None,
                    },
                    Turn {
                        role: TurnRole::User,
                        text: validation_prompt,
                        image: None,
                    },
                ];
                let (validation_content, _validation_group) = do_completion(
                    &app_for_pipeline,
                    &provider,
                    "Vocab Validation",
                    &job_id_for_events,
                    &turns3,
                )
                .await?;

                // Map field name (lowercased) → candidate terms, for the
                // hallucination guard in the parser.
                let mut field_candidates: HashMap<String, Vec<String>> = HashMap::new();
                for (_, field, _, groups) in &shortlist_refs {
                    field_candidates.insert(
                        field.name.to_ascii_lowercase(),
                        groups
                            .iter()
                            .flat_map(|g| g.candidates.iter().map(|c| c.term.clone()))
                            .collect(),
                    );
                }
                let (picks_by_field, mut pick_warnings) =
                    parse_validation_response(&validation_content, &field_candidates);
                vocab_warnings.append(&mut pick_warnings);

                // Map each pick to its component group (the first group
                // containing the term; a term surfacing in two groups can
                // only be picked once), one winner per group — the higher
                // cosine wins when the model picks twice from one group.
                // Then the post-validation cut (`max_components`, logged) and
                // the near-duplicate gate (logged) produce the record.
                for rv in &resolved_vocab {
                    let Some(field) = fields.get(rv.field_index) else {
                        continue;
                    };
                    let picks = picks_by_field
                        .get(&field.name.to_ascii_lowercase())
                        .cloned()
                        .unwrap_or_default();
                    let winners = assign_group_winners(&rv.groups, &picks);
                    // Winner term → the kind (group phrase) it was assigned to.
                    let winner_kinds: HashMap<String, String> = winners
                        .iter()
                        .enumerate()
                        .filter_map(|(gi, w)| {
                            w.as_ref().map(|c| {
                                (
                                    c.term.to_ascii_lowercase(),
                                    rv.groups[gi].extraction.clone(),
                                )
                            })
                        })
                        .collect();
                    let picked: Vec<NetCandidate> = winners.iter().flatten().cloned().collect();
                    let (mut picked, fold) =
                        merge_kind_specializations(picked, &field.name, &mut vocab_warnings);
                    picked = cap_validated_picks(
                        picked,
                        field.max_components,
                        &field.name,
                        &mut vocab_warnings,
                    );
                    picked = dedupe_near_duplicates(picked, &field.name, &mut vocab_warnings);
                    // Kinds shown = kinds recorded (see `resolved_group_kinds`).
                    let recorded: HashSet<String> =
                        picked.iter().map(|c| c.term.to_ascii_lowercase()).collect();
                    let group_kinds =
                        resolved_group_kinds(&winners, &rv.groups, &winner_kinds, &fold, &recorded);
                    let cand_kinds = candidate_kinds(
                        &picked,
                        &rv.groups,
                        &group_kinds,
                        &winner_kinds,
                        &recorded,
                    );
                    let shortlist = effective_shortlist(
                        field,
                        shortlist_count,
                        effective_net(field, net_count),
                    );
                    let sugs =
                        suggestions_with_alternates(picked, &rv.groups, &cand_kinds, shortlist);
                    if sugs.is_empty() {
                        vocab_warnings.push(format!(
                            "{}: no candidates matched after validation",
                            field.name
                        ));
                    }
                    vocab_suggestions.insert(field.name.clone(), sugs);
                }
            }
        }

        let mut all_warnings = parsed.warnings.clone();
        all_warnings.extend(partition_warnings);
        all_warnings.extend(resolve_warnings);
        all_warnings.extend(vocab_warnings);
        // Merge: open fields (similarity absent) + vocab fields (cosine).
        let mut field_results = std::collections::BTreeMap::new();
        for f in &fields {
            if f.field_type == "vocab" {
                field_results.insert(
                    f.name.clone(),
                    vocab_suggestions.remove(&f.name).unwrap_or_default(),
                );
            } else {
                let val = parsed.open_values.get(&f.name).cloned().unwrap_or_default();
                let sugs = if val.is_empty() {
                    Vec::new()
                } else {
                    vec![Suggestion {
                        value: val,
                        similarity: None,
                        picked: true,
                        kind: None,
                    }]
                };
                field_results.insert(f.name.clone(), sugs);
            }
        }
        Ok::<_, String>((CatalogueResult { field_results }, all_warnings))
    };
    let (result, warnings) = tokio::select! {
        biased;
        _ = cancel_rx => return Err(CANCEL_ERROR.to_string()),
        result = pipeline => result?,
    };

    // Surface parse/validation warnings as a soft "done/ok" log entry rather
    // than failing the whole request, since other fields likely parsed fine.
    if !warnings.is_empty() {
        log_stage(
            &app,
            terminal_call_event(
                true,
                String::new(),
                Some(job_id.clone()),
                Some("field parse warnings".to_string()),
                Some(warnings.join("; ")),
                None,
                VerbosePayload::default(),
            ),
        );
    }

    Ok(result)
}

/// Trim artefact analysis's XML answer down to just the parts validation needs:
/// the `<image_description>` and every `<extraction>` block. `<open_field>`
/// answers are dropped (irrelevant to vocab validation). Falls back to the full
/// answer if parsing yields nothing, so validation always has *some* assistant
/// context.
fn trim_for_validation(content1: &str) -> String {
    let body = strip_code_fence(content1);
    let mut out = Vec::new();
    if let Some(desc) = extract_tag_block(body, "image_description") {
        out.push(format!("<image_description>{desc}</image_description>"));
    }
    for_each_tag_block(body, "extraction", |open_text, inner| {
        out.push(format!("{open_text}{inner}</extraction>"));
    });
    if out.is_empty() {
        content1.to_string()
    } else {
        out.join("\n\n")
    }
}

/// Assemble the unified artefact-analysis prompt exactly as `catalogue_artefact`
/// would send it as its first user turn, without making any network call. Used
/// by the Artefact File tab's prompt preview. The row's source values are
/// produced at parse time, so the record is shown as a placeholder; the image
/// attaches as a separate content block in real runs.
#[tauri::command]
pub fn build_artefact_analysis_prompt_preview(
    columns: Vec<ArtefactColumnSpec>,
    fields: Vec<FieldSpec>,
    artefact: ArtefactInput,
) -> String {
    build_unified_prompt(
        &artefact.artefact_analysis_system_prompt,
        &artefact.image_prompt,
        &columns,
        &fields,
        &artefact.record,
    )
}

/// Assemble the partition judge's prompt exactly as `catalogue_artefact` would
/// send it, without making any network call. Used by the Cataloguing Fields
/// tab's prompt preview. The caller passes only the multi-component vocab
/// fields — the judge never sees single-component or open fields. The row's
/// source values are produced at parse time, so the record is shown as a
/// placeholder; the image attaches as a separate content block in real runs.
#[tauri::command]
pub fn build_partition_prompt_preview(fields: Vec<FieldSpec>, artefact: ArtefactInput) -> String {
    build_partition_prompt(&artefact.partition_system_prompt, &fields, &artefact.record)
}

/// Ping the provider to validate the URL + key. Hits the format-appropriate
/// `/models` endpoint (cheap GET) and returns the advertised model ids so the
/// UI can populate its model dropdown. Custom formats are refused up front:
/// their gateways have no listing (the model is user-typed), and the UI never
/// offers the test for them.
#[tauri::command]
pub async fn test_connection(provider: Provider) -> Result<ConnectionTest, String> {
    if provider.api_format == ApiFormat::Custom {
        return Err(
            "custom providers have no model listing — the base URL is the full request URL"
                .to_string(),
        );
    }
    let base = validated_base_url(&provider.base_url, "base URL")?;
    let (_completions, models_url) = provider.api_format.endpoints(&base);

    let client = shared_client()?;
    let auth = provider
        .api_format
        .auth(&provider.api_key, &provider.auth_header);
    let models = fetch_advertised_models(
        client,
        &models_url,
        &auth,
        provider.api_format == ApiFormat::Gemini,
        false,
        Duration::from_secs(20),
    )
    .await?;

    Ok(ConnectionTest { models })
}

fn guess_mime(path: &str) -> String {
    let lower = path.to_lowercase();
    if lower.ends_with(".png") {
        "image/png".to_string()
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg".to_string()
    } else if lower.ends_with(".gif") {
        "image/gif".to_string()
    } else if lower.ends_with(".webp") {
        "image/webp".to_string()
    } else {
        // Reachable only for a scratch file the extractor didn't write — say
        // so instead of silently claiming png.
        eprintln!("[artefact] unknown image extension, sending as image/png: {path}");
        "image/png".to_string()
    }
}

// Live, ignored-by-default end-to-end probe (see `ai_probe.rs`).
#[cfg(test)]
mod ai_probe;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::types::fixtures::vocab_field;

    #[test]
    fn read_row_image_hard_fails_a_row_without_a_path() {
        // The image is a mandatory input: the named error must say what to do,
        // not degrade to a text-only run.
        let err = read_row_image(None).unwrap_err();
        assert!(err.contains("no image on this row"), "got: {err}");
        let err = read_row_image(Some("")).unwrap_err();
        assert!(err.contains("no image on this row"), "got: {err}");
        // A path outside the image scratch dir is still rejected (untrusted
        // renderer), with the scratch-path error — not the missing-image one.
        assert!(read_row_image(Some("/etc/passwd")).is_err());
    }

    #[test]
    fn trim_for_validation_drops_open_field_keeps_description_and_extractions() {
        let content1 = r#"<image_description>A bowl.</image_description>
<extraction field="Material">bronze</extraction>
<open_field field="Date/Period">8th c.</open_field>"#;
        let trimmed = trim_for_validation(content1);
        assert!(trimmed.contains("<image_description>A bowl.</image_description>"));
        assert!(trimmed.contains("<extraction field=\"Material\">bronze</extraction>"));
        // Open-field answers are irrelevant to validation and must be dropped.
        assert!(!trimmed.contains("8th c."));
    }
    #[test]
    fn stage_plan_mirrors_the_pipeline_gates() {
        use crate::ai::types::fixtures::open_field;
        let sourced = |name: &str| {
            let mut f = vocab_field(name);
            f.vocab_source_ids = vec!["src".to_string()];
            f
        };
        let multi = |name: &str| {
            let mut f = sourced(name);
            f.max_components = 3;
            f
        };

        // Open fields only: analysis alone.
        assert_eq!(stage_plan(&[open_field("Name")], false, true), ["analysis"]);
        // A vocab field without synced sources is invisible to the plan.
        assert_eq!(
            stage_plan(&[vocab_field("Colour")], true, true),
            ["analysis"]
        );
        // Vocab + embeddings: analysis + retrieval + validation (single-
        // component field, so no partition call).
        assert_eq!(
            stage_plan(&[sourced("Material")], true, true),
            ["analysis", "retrieval", "validation"]
        );
        // No embedding provider: partition still runs for multi-component
        // fields; retrieval/validation cannot.
        let mut unsourced_multi = vocab_field("Object Type");
        unsourced_multi.max_components = 3;
        assert_eq!(
            stage_plan(&[unsourced_multi], false, true),
            ["analysis", "partition"]
        );
        // Everything present: all four stages in execution order.
        assert_eq!(
            stage_plan(&[open_field("Name"), multi("Object Type")], true, true),
            ["analysis", "partition", "retrieval", "validation"]
        );
    }

    #[test]
    fn call_plan_numbers_every_provider_call() {
        use crate::ai::types::fixtures::open_field;
        let sourced = |name: &str| {
            let mut f = vocab_field(name);
            f.vocab_source_ids = vec!["src".to_string()];
            f
        };
        let multi = |name: &str| {
            let mut f = sourced(name);
            f.max_components = 3;
            f
        };
        let all_on = [open_field("Name"), multi("Object Type")];

        // Everything present + image: five calls, slot order = execution order.
        assert_eq!(
            call_plan(&all_on, true, true),
            [
                "analysis",
                "partition",
                "embed_texts",
                "embed_image",
                "validation"
            ]
        );
        // No image: the image embed drops out of the plan, the rest keep
        // their order.
        assert_eq!(
            call_plan(&all_on, true, false),
            ["analysis", "partition", "embed_texts", "validation"]
        );
        // Single-component vocab only: partition drops out, a numbered gap at
        // slot 2, no renumbering.
        assert_eq!(
            call_plan(&[open_field("Name"), sourced("Material")], true, true),
            ["analysis", "embed_texts", "embed_image", "validation"]
        );
        // No embedding provider: only the chat calls the gates allow.
        assert_eq!(call_plan(&all_on, false, true), ["analysis", "partition"]);
    }

    #[test]
    fn node_plan_walks_the_run_nodes() {
        // Full plan: five run nodes — the walk the results row counter shows,
        // parse slotted after analysis.
        let full = node_plan(&["analysis", "partition", "retrieval", "validation"]);
        assert_eq!(
            full,
            ["analysis", "parse", "partition", "retrieval", "validation"]
        );
        assert_eq!(node_slot(&full, "parse"), 2);
        // Minimal plan: analysis + parse only.
        assert_eq!(node_plan(&["analysis"]), ["analysis", "parse"]);
        // Dense positions: no gaps when a stage is off the plan (the row
        // counter's total matches the walk, unlike the Pipeline tab's fixed
        // call-slot numbering).
        let sparse = node_plan(&["analysis", "retrieval", "validation"]);
        assert_eq!(sparse, ["analysis", "parse", "retrieval", "validation"]);
        assert_eq!(node_slot(&sparse, "retrieval"), 3);
        assert_eq!(node_slot(&sparse, "validation"), 4);
    }
}
