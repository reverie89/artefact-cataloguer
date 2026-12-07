//! Debug logging for the catalogue pipeline: redaction helpers so nothing
//! sensitive reaches the Logs Viewer, the verbose payload / stage-event
//! envelopes, and the `"ac-logs"` emitter shared by transport logging and the
//! pipeline's warning surfacing.

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Runtime};

use super::transport::APP_USER_AGENT;

/// Event name for the curated run-activity stream that powers the Logs Viewer
/// drawer. `do_completion` logs the chat-completion requests here;
/// `ai::EmbedCallLogger` logs the embeddings requests under the same contract.
const LOG_STAGE_EVENT: &str = "ac-logs";

/// Mask a secret for logging: keep the last 4 chars, hide the rest. Mirrors the
/// frontend's redaction so neither side ever logs a raw key.
fn mask_secret(s: &str) -> String {
    if s.len() <= 4 {
        "••••".to_string()
    } else {
        "•".repeat(4) + &s[s.len() - 4..]
    }
}

/// Build the header list to show in the Logs Viewer request envelope, reusing
/// the provider's auth headers as the source of truth. Any value that carries
/// the raw API key has only the key masked in place (so `Bearer <key>` becomes
/// `Bearer ••••wxyz`, not a fully obscured blob), then the shared User-Agent +
/// Accept defaults are appended. Nothing sensitive is emitted.
pub(crate) fn log_headers(auth: &[(String, String)], api_key: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = auth
        .iter()
        .map(|(name, value)| {
            let v = if value.contains(api_key) {
                value.replace(api_key, &mask_secret(api_key))
            } else {
                value.clone()
            };
            (name.clone(), v)
        })
        .collect();
    out.push(("User-Agent".to_string(), APP_USER_AGENT.to_string()));
    out.push(("Accept".to_string(), "application/json".to_string()));
    out
}

/// Produce a copy of a request body safe to emit to the Logs Viewer drawer.
///
/// Replaces inlined image payloads with compact size markers: `data:` URLs,
/// and any sufficiently long base64 run under any key — custom-format
/// templates inline the image via `{{image}}` under user-chosen keys, so
/// over-redacting a log line is cheaper than emitting image bytes. All other
/// fields — including prompt text — are passed through verbatim.
pub(crate) fn redact_body(body: &Value) -> Value {
    let mut v = body.clone();
    redact_body_in_place(&mut v);
    v
}

/// In-place companion to `redact_body`.
fn redact_body_in_place(v: &mut Value) {
    match v {
        Value::Object(map) => {
            // The data-URL shape: "url": "data:<mime>;base64,<bytes>" —
            // collapsed with byte-precision before the generic base64 rule.
            redact_string_field(map, "url", |s| s.starts_with("data:"), redact_data_url);
            for (_, child) in map.iter_mut() {
                redact_body_in_place(child);
            }
        }
        Value::Array(items) => {
            for item in items {
                redact_body_in_place(item);
            }
        }
        Value::String(s) if is_likely_base64(s) => {
            *s = format!("<redacted base64, {} bytes>", s.len());
        }
        _ => {}
    }
}

/// Replace a string field in place. The field is read immutably to decide
/// whether it needs redacting and to build the replacement (an owned `String`);
/// only then is the slot overwritten, so no borrow is held across the mutation.
fn redact_string_field(
    map: &mut serde_json::Map<String, Value>,
    key: &str,
    should_redact: impl Fn(&str) -> bool,
    replace: impl Fn(&str) -> String,
) {
    let replacement = map
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| should_redact(s))
        .map(replace);
    if let Some(r) = replacement {
        map.insert(key.to_string(), Value::String(r));
    }
}

/// Collapse a `data:<mime>;base64,<bytes>` URL to a size marker.
fn redact_data_url(url: &str) -> String {
    let bytes = url.split(',').nth(1).map(str::len).unwrap_or(0);
    format!("<redacted base64 image, {} bytes>", bytes)
}

/// Heuristic: a non-trivial run of base64 alphabet chars with no spaces.
fn is_likely_base64(s: &str) -> bool {
    s.len() > 64
        && !s.contains(' ')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
}

/// Verbose HTTP/row envelope attached to a Logs Viewer stage event. Auth
/// values are masked before emission (reusing `mask_secret`), so nothing
/// sensitive is leaked. Every field is optional; construct with
/// `..Default::default()` and set only the fields the call carries.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VerbosePayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) headers: Option<Vec<(String, String)>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) body: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "jobId")]
    pub(crate) job_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) description: Option<String>,
    /// The model that actually answered, from the response's `model` field —
    /// routed endpoints may resolve the requested model to something else.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

/// One cataloguing-pipeline stage, surfaced as a row in the Logs Viewer.
/// `stage`/`label` drive the rendered label; `status` drives the dot colour
/// (ok/busy/fail). `job_group` ties every stage of one call together so the
/// renderer can resolve earlier "busy" dots when a terminal stage lands;
/// `row_id` (the catalogue command's `job_id`, `row-<uid>`) ties every call of
/// one artefact row together for the viewer's per-record grouping without
/// touching the busy-resolution semantics.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PipelineStageEvent {
    pub(crate) stage: &'static str,
    /// Group id shared by every stage of one call (assigned before the POST,
    /// before the platform job id is known). The renderer resolves prior busy
    /// stages of the same group when a terminal stage arrives.
    pub(crate) job_group: String,
    /// Owning record's job id (`row-<uid>`), when the stage belongs to a
    /// catalogue run. Deliberately separate from `job_group`: per-call groups
    /// keep terminal stages from resolving other calls' in-flight dots.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) row_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) elapsed_ms: Option<u64>,
    pub(crate) status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) verbose: Option<VerbosePayload>,
}

/// A busy (`postSent`) event announcing one call's request envelope; the
/// caller fills the verbose method/url/headers/body. The renderer resolves
/// this dot when the terminal event of the same `job_group` lands.
pub(crate) fn busy_call_event(
    job_group: String,
    row_id: Option<String>,
    label: Option<String>,
    detail: Option<String>,
    verbose: VerbosePayload,
) -> PipelineStageEvent {
    PipelineStageEvent {
        stage: "postSent",
        job_group,
        row_id,
        status: "busy",
        label,
        detail,
        elapsed_ms: None,
        verbose: Some(verbose),
    }
}

/// A terminal event resolving one call's busy dot: `done`/`ok` on success,
/// `failed`/`fail` on error. A call whose HTTP succeeded but whose payload
/// failed to parse logs `done`/`ok` with the parse error in the verbose
/// payload — the request itself succeeded.
pub(crate) fn terminal_call_event(
    ok: bool,
    job_group: String,
    row_id: Option<String>,
    label: Option<String>,
    detail: Option<String>,
    elapsed_ms: Option<u64>,
    verbose: VerbosePayload,
) -> PipelineStageEvent {
    PipelineStageEvent {
        stage: if ok { "done" } else { "failed" },
        job_group,
        row_id,
        status: if ok { "ok" } else { "fail" },
        label,
        detail,
        elapsed_ms,
        verbose: Some(verbose),
    }
}

/// Per-record pipeline position, emitted on `"ac-catalogue-progress"` at each
/// stage start of `catalogue_artefact`. `step`/`total` are 1-based positions
/// in the run's node plan (`ai::node_plan`): the same walk the renderer's
/// Pipeline tab shows for one record, so the row counter and the tab agree.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogueProgressEvent {
    /// The catalogue command's `job_id` (`row-<uid>`).
    pub(crate) job_id: String,
    pub(crate) step: usize,
    pub(crate) total: usize,
    /// The stage that just started (`stage_plan` id: `analysis`/`parse`/
    /// `partition`/`retrieval`/`validation`), so the renderer can name nodes
    /// without duplicating the plan gates.
    pub(crate) stage: &'static str,
    /// The run's full stage sequence, in execution order — the plan itself
    /// (no `parse`; the renderer composes node names from these ids).
    pub(crate) stages: Vec<&'static str>,
}

/// Emit a pipeline-stage event to the renderer. Best-effort: a logging failure
/// must never break a provider call, so errors are swallowed. Generic over the
/// runtime so the live-pipeline probe can run the real command against a mock
/// app (production infers `R = Wry`).
pub(crate) fn log_stage<R: Runtime>(app: &AppHandle<R>, event: PipelineStageEvent) {
    let _ = app.emit(LOG_STAGE_EVENT, event);
}

/// Event name for the per-record catalogue progress stream feeding the
/// results row's `n/m` stage counter (not part of the Logs Viewer stream).
const CATALOGUE_PROGRESS_EVENT: &str = "ac-catalogue-progress";

/// Emit one catalogue progress step. Best-effort under the same rule as
/// `log_stage`: a logging failure must never break a provider call.
pub(crate) fn emit_catalogue_progress<R: Runtime>(
    app: &AppHandle<R>,
    job_id: &str,
    step: usize,
    total: usize,
    stage: &'static str,
    stages: &[&'static str],
) {
    let _ = app.emit(
        CATALOGUE_PROGRESS_EVENT,
        CatalogueProgressEvent {
            job_id: job_id.to_string(),
            step,
            total,
            stage,
            stages: stages.to_vec(),
        },
    );
}

/// Monotonic per-call group id so the renderer can tie every stage of one AI
/// call together. The job id isn't known until after the request, so this is
/// assigned up front.
pub(crate) fn next_call_group() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    format!("ac-{}", COUNTER.fetch_add(1, Ordering::Relaxed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redact_body_strips_openai_image_data_url() {
        // Realistic prompt text: contains spaces, so it is never mistaken for
        // base64 by the generic any-key rule.
        let prompt = format!("{} catalogue this artefact", "x".repeat(200));
        let body = json!({
            "model": "gpt-4o",
            "messages": [{ "role": "user", "content": [
                { "type": "text", "text": prompt },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } }
            ]}]
        });
        let redacted = redact_body(&body);
        let url = redacted["messages"][0]["content"][1]["image_url"]["url"]
            .as_str()
            .unwrap();
        assert!(url.starts_with("<redacted base64 image"));
        assert!(!url.contains("AAAA"));
        // Prompt text is passed through unchanged.
        let text = redacted["messages"][0]["content"][0]["text"]
            .as_str()
            .unwrap();
        assert_eq!(text, prompt);
    }

    #[test]
    fn redact_body_strips_anthropic_base64_source() {
        let body = json!({
            "messages": [{ "role": "user", "content": [
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "A".repeat(128) } }
            ]}]
        });
        let redacted = redact_body(&body);
        assert!(redacted["messages"][0]["content"][0]["source"]["data"]
            .as_str()
            .unwrap()
            .starts_with("<redacted base64"));
    }

    #[test]
    fn redact_body_strips_base64_under_any_key() {
        // Custom-format templates inline the image via {{image}} under
        // user-chosen keys, so the generic rule cannot rely on key names.
        let body = json!({ "image": "AQID".repeat(40), "meta": { "blob": "Zm9v".repeat(30) } });
        let redacted = redact_body(&body);
        assert!(redacted["image"]
            .as_str()
            .unwrap()
            .starts_with("<redacted base64"));
        assert!(redacted["meta"]["blob"]
            .as_str()
            .unwrap()
            .starts_with("<redacted base64"));
    }
}
