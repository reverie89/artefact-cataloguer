//! HTTP transport primitives shared across the AI pipeline and `embeddings`:
//! the browser-envelope reqwest client with its redirect policy, its UA
//! constant, the request timeout, base-URL validation / model-id munging
//! helpers, the status/body error check, and the advertised-models listing
//! used by both connection tests.

use super::completion::{
    build_completion_body, parse_completion_content, CompletionBody, ImageData, MultipartPart, Turn,
};
use super::logging::{
    busy_call_event, log_headers, log_stage, next_call_group, redact_body, terminal_call_event,
    VerbosePayload,
};
use super::ratelimit::Reply;
use crate::ai::{send_with_retry, Pacing, Provider, SendError};
use serde_json::Value;
use std::net::IpAddr;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Runtime};

/// Shared chat-completions request timeout (also the effective cap on how long
/// a catalogue row can stay in-flight before failing).
pub(crate) const TIMEOUT_SECS: u64 = 120;

/// Trim any trailing slash off a base URL. The trimming half of
/// `validated_base_url`; also reused by `embeddings_root` on already-validated
/// bases.
fn trim_trailing_slash(s: &str) -> String {
    let t = s.trim_end_matches('/');
    if t.is_empty() {
        s.to_string()
    } else {
        t.to_string()
    }
}

/// Validate a renderer-supplied provider base URL before it becomes a request
/// URL — the gate on where API keys may be sent. settings.json is
/// hand-editable and the renderer is untrusted, so every call site routes the
/// base through here: it must parse as http/https, must not carry embedded
/// `user:pass` credentials, and plain `http` is allowed only for localhost and
/// private LAN addresses (`plain_http_allowed`) — public hosts require
/// `https`, so a hijacked or shared settings file cannot ship the API key in
/// plaintext. Redirects are held to the same rule by `redirect_policy`.
pub(crate) fn validated_base_url(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = trim_trailing_slash(raw.trim());
    let url = reqwest::Url::parse(&trimmed)
        .map_err(|_| format!("invalid {label}: could not be parsed as a URL"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(format!(
            "invalid {label}: only http:// and https:// addresses are allowed"
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(format!(
            "invalid {label}: embedded user:pass credentials are not allowed"
        ));
    }
    if url.host_str().map_or(true, str::is_empty) {
        return Err(format!("invalid {label}: the address has no host"));
    }
    if url.scheme() == "http" && !plain_http_allowed(&url) {
        return Err(format!(
            "invalid {label}: use https:// — plain http is allowed only for localhost and LAN addresses"
        ));
    }
    Ok(trimmed)
}

/// True when a plain-http (unencrypted) request to `url` stays on the local
/// machine or a private LAN address: `localhost` names, IPv4 loopback /
/// link-local / RFC1918 private ranges, or IPv6 loopback / link-local /
/// unique-local. Domain names other than `localhost` resolve elsewhere, so
/// they always require `https`.
fn plain_http_allowed(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    let host = unbracketed.strip_suffix('.').unwrap_or(unbracketed);
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => {
            ip.is_loopback()
                || (ip.segments()[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (ip.segments()[0] & 0xfe00) == 0xfc00 // unique-local fc00::/7
        }
        Err(_) => false,
    }
}

/// True when a request (initial or redirected) may proceed to `url`: any
/// https host, or plain http to a localhost/LAN address. The decision shared
/// by `validated_base_url` and `redirect_policy`.
fn redirect_target_allowed(url: &reqwest::Url) -> bool {
    match url.scheme() {
        "https" => true,
        "http" => plain_http_allowed(url),
        _ => false,
    }
}

/// Redirect rule for the shared client: a hop may never leave the set the
/// base-URL rule would accept — no https→http downgrades, no plain-http hops
/// to public hosts. Without it, reqwest's default follows up to 10 redirects
/// and a compromised or malicious allowed host could bounce the API key to an
/// attacker over plaintext.
fn redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            attempt.error("too many redirects")
        } else if redirect_target_allowed(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error(
                "redirect left the allowed addresses (https, or plain http to localhost/LAN)",
            )
        }
    })
}

/// `User-Agent` string presented to API gateways. Some gateways (notably
/// government / WAF-fronted ones) reject the default `reqwest/*` UA with
/// HTTP 403 even when the API key is valid. Posing as a
/// legitimate Edge (Chromium) browser satisfies bot/UA filters that would
/// otherwise block a non-browser client. Keep it in sync with a current stable
/// Edge release; bump the Chrome/Edge versions periodically.
pub(crate) const APP_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";

/// The process-wide shared `reqwest::Client` with a browser-friendly request
/// envelope: a real `User-Agent` and a default `Accept: application/json`. All
/// call sites (do_completion, test_connection, embeddings) go through here so
/// the envelope never drifts and the connection pool is reused — a fresh
/// client per request would pay DNS+TCP+TLS on every call (≈5 per catalogued
/// row). Carries no client-level timeout: each request applies its own via
/// `RequestBuilder::timeout`, keeping the chat / embed / connection-test
/// budgets at their call sites. A build failure is cached so later calls fail
/// the same way instead of rebuilding.
pub(crate) fn shared_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            let mut headers = reqwest::header::HeaderMap::new();
            headers.insert(
                reqwest::header::ACCEPT,
                reqwest::header::HeaderValue::from_static("application/json"),
            );
            reqwest::Client::builder()
                .user_agent(APP_USER_AGENT)
                .default_headers(headers)
                .redirect(redirect_policy())
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| e.clone())
}

/// Drop a leading `models/` from a Gemini model name so the value matches the
/// bare id the Interactions request body expects (e.g. `models/gemini-3.5-flash`
/// → `gemini-3.5-flash`).
pub(crate) fn strip_models_prefix(name: &str) -> String {
    name.strip_prefix("models/").unwrap_or(name).to_string()
}

/// API root for an embeddings-style base URL: strips a trailing `/embeddings`
/// or `/embed` (after slash-trim). `None` when the base carries no such suffix,
/// so callers can skip a redundant fallback fetch to the same root.
pub(crate) fn embeddings_root(base: &str) -> Option<String> {
    let trimmed = trim_trailing_slash(base);
    let root = trimmed
        .strip_suffix("/embeddings")
        .or_else(|| trimmed.strip_suffix("/embed"))
        .map(str::to_string)?;
    if root.is_empty() {
        None
    } else {
        Some(root)
    }
}

/// Read a response body as text, mapping a non-success status to the shared
/// `HTTP <code>: <body>` error. `read_label` prefixes the body-read failure
/// wording so each call site keeps its existing message (e.g. "embed response
/// read failed"). The renderer's `vocabSyncErrorHint` matches the
/// `HTTP <code>:` wording.
pub(crate) async fn response_text_checked(
    resp: reqwest::Response,
    read_label: &str,
) -> Result<String, String> {
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("{read_label}: {e}"))?;
    if !status.is_success() {
        return Err(format!("HTTP {}: {}", status.as_u16(), text));
    }
    Ok(text)
}

/// GET a provider's `/models` endpoint and return the raw payload text. The
/// shared transport behind the two `fetch_advertised_*` wrappers. `timeout`
/// applies to the single request (the shared client carries none).
async fn fetch_models_text(
    client: &reqwest::Client,
    models_url: &str,
    auth: &[(String, String)],
    timeout: Duration,
) -> Result<String, String> {
    let mut req = client.get(models_url).timeout(timeout);
    for (name, value) in auth {
        req = req.header(name.as_str(), value.as_str());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    response_text_checked(resp, "response body read failed").await
}

/// GET a provider's `/models` endpoint and return the advertised model ids,
/// sorted. Consumed by `ai::test_connection`; the parse/filter lives in the
/// pure [`parse_advertised_models`] so it stays unit-testable.
pub(crate) async fn fetch_advertised_models(
    client: &reqwest::Client,
    models_url: &str,
    auth: &[(String, String)],
    gemini: bool,
    embedding_only: bool,
    timeout: Duration,
) -> Result<Vec<String>, String> {
    let text = fetch_models_text(client, models_url, auth, timeout).await?;
    parse_advertised_models(&text, gemini, embedding_only)
}

/// GET a provider's `/models` endpoint for the embeddings picker: the
/// embedding-filtered ids plus, when the catalog advertises input modalities,
/// the subset that accepts image input (see
/// [`parse_advertised_embedding_models`]). Consumed by
/// `embeddings::check_connection`.
pub(crate) async fn fetch_advertised_embedding_models(
    client: &reqwest::Client,
    models_url: &str,
    auth: &[(String, String)],
    gemini: bool,
    timeout: Duration,
) -> Result<(Vec<String>, Option<Vec<String>>), String> {
    let text = fetch_models_text(client, models_url, auth, timeout).await?;
    parse_advertised_embedding_models(&text, gemini)
}

/// Pure parse + optional embedding filter over an advertised-models payload.
/// With `embedding_only`, an OpenAI-shaped entry is kept when its
/// `architecture.output_modalities` contains `"embeddings"` (gateway metadata
/// — catches ids like `gte-base`/`e5-*` that don't say so) or its id contains
/// "embed"; Gemini ids are matched by name alone. If the filter would empty a
/// non-empty list (e.g. Voyage, whose whole catalog is embeddings but whose
/// ids say nothing), the unfiltered list is returned so the picker never goes
/// blank.
pub(crate) fn parse_advertised_models(
    text: &str,
    gemini: bool,
    embedding_only: bool,
) -> Result<Vec<String>, String> {
    let v = serde_json::from_str::<Value>(text)
        .map_err(|e| format!("model listing was not valid JSON: {e}"))?;
    let raw = raw_catalog_entries(&v, gemini);
    let mut models: Vec<String> = if !embedding_only {
        raw.iter().map(|(id, _)| id.clone()).collect()
    } else {
        embedding_filtered_ids(&raw, gemini)
    };
    models.sort();
    Ok(models)
}

/// Pure parse of an advertised-models payload for the embeddings picker: the
/// embedding-filtered ids as in [`parse_advertised_models`], plus the sorted
/// subset that accepts image input. The subset is `None` when no entry in the
/// catalog carries `architecture.input_modalities` (Gemini, plain OpenAI) —
/// image capability is then unknown, and the frontend must neither filter the
/// picker nor warn on it. Inside a metadata-bearing catalog an entry without
/// the field counts as text-only.
pub(crate) fn parse_advertised_embedding_models(
    text: &str,
    gemini: bool,
) -> Result<(Vec<String>, Option<Vec<String>>), String> {
    let v = serde_json::from_str::<Value>(text)
        .map_err(|e| format!("model listing was not valid JSON: {e}"))?;
    let raw = raw_catalog_entries(&v, gemini);
    let mut models = embedding_filtered_ids(&raw, gemini);
    models.sort();
    let image_input = if gemini || raw.is_empty() {
        None
    } else if raw.iter().any(|(_, m)| input_modalities(m).is_some()) {
        let mut ids: Vec<String> = raw
            .iter()
            .filter(|(id, m)| is_embedding_model(id, m, false) && advertises_image_input(m))
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        Some(ids)
    } else {
        None
    };
    Ok((models, image_input))
}

/// `(id, entry)` pairs of one advertised-models payload: Gemini answers
/// `{"models":[{"name":"models/<id>"}]}` (prefix stripped so values match the
/// id the request body expects); OpenAI-shaped APIs (OpenAI, Anthropic,
/// OpenRouter) answer `{"data":[{"id":"..."}]}`. A JSON parse failure yields
/// an empty list — listing is best-effort across gateways.
fn raw_catalog_entries(v: &Value, gemini: bool) -> Vec<(String, &Value)> {
    if gemini {
        v.get("models")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        m.get("name")
                            .and_then(Value::as_str)
                            .map(|n| (strip_models_prefix(n), m))
                    })
                    .collect()
            })
            .unwrap_or_default()
    } else {
        v.get("data")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        m.get("id")
                            .and_then(Value::as_str)
                            .map(|id| (id.to_string(), m))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// The embedding-filtered ids of one catalog, with the
/// list-can't-go-blank fallback from [`parse_advertised_models`].
fn embedding_filtered_ids(raw: &[(String, &Value)], gemini: bool) -> Vec<String> {
    let kept: Vec<String> = raw
        .iter()
        .filter(|(id, m)| is_embedding_model(id, m, gemini))
        .map(|(id, _)| id.clone())
        .collect();
    if kept.is_empty() && !raw.is_empty() {
        raw.iter().map(|(id, _)| id.clone()).collect()
    } else {
        kept
    }
}

/// One entry's advertised `architecture.input_modalities`, when present.
fn input_modalities(entry: &Value) -> Option<&Vec<Value>> {
    entry
        .get("architecture")
        .and_then(|a| a.get("input_modalities"))
        .and_then(Value::as_array)
}

/// True when the entry advertises `"image"` among its input modalities.
fn advertises_image_input(entry: &Value) -> bool {
    input_modalities(entry).is_some_and(|mods| {
        mods.iter()
            .filter_map(Value::as_str)
            .any(|s| s.eq_ignore_ascii_case("image"))
    })
}

/// Embedding-capability signal for one advertised-models entry: an id that
/// names itself an embedding model, or (OpenAI-shaped gateways only) advertised
/// embeddings output modality.
fn is_embedding_model(id: &str, entry: &Value, gemini: bool) -> bool {
    if id.to_lowercase().contains("embed") {
        return true;
    }
    if gemini {
        return false;
    }
    entry
        .get("architecture")
        .and_then(|a| a.get("output_modalities"))
        .and_then(Value::as_array)
        .is_some_and(|mods| {
            mods.iter()
                .filter_map(Value::as_str)
                .any(|s| s.eq_ignore_ascii_case("embeddings"))
        })
}

// --- Chat-completions round trip (transport half) ---
// `do_completion` owns the HTTP call and the boundary logging around it; the
// request body it sends and the answer it extracts are `completion`'s pure
// halves. The `logging` builders emit the call's stage events.

/// One-line description of a multipart form for the boundary log: field
/// names and sizes only — the image bytes never reach the log.
pub(super) fn multipart_log_body(image: &ImageData, parts: &[MultipartPart]) -> String {
    let fields = parts
        .iter()
        .map(|p| match p {
            MultipartPart::Text { key, value } => format!("{key}=<text {} chars>", value.len()),
            MultipartPart::File { key } => {
                format!("{key}=<file {} {}B>", image.mime, image.bytes.len())
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!("<multipart: {fields}>")
}

/// File-name extension for the multipart file part, from the image mime.
pub(super) fn mime_ext(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "bin",
    }
}

/// Generic over the runtime so the live-pipeline probe can run the real
/// command against a mock app (production infers `R = Wry`).
pub(crate) async fn do_completion<R: Runtime>(
    app: &AppHandle<R>,
    provider: &Provider,
    label: &str,
    row_id: &str,
    turns: &[Turn],
) -> Result<(String, String), String> {
    let base = validated_base_url(&provider.base_url, "base URL")?;
    let (url, _models_url) = provider.api_format.endpoints(&base);

    // Body construction is isolated in `build_completion_body`; this function
    // owns only transport + boundary logging.
    let body: CompletionBody = build_completion_body(provider, turns)?;
    let auth = provider
        .api_format
        .auth(&provider.api_key, &provider.auth_header);

    // One group id per call so the renderer resolves the in-flight "busy" dot
    // (request sent) when the terminal stage lands. The label identifies which
    // pipeline step this call belongs to ("Artefact Analysis" / "Cataloguing").
    let job_group = next_call_group();
    log_stage(
        app,
        busy_call_event(
            job_group.clone(),
            Some(row_id.to_string()),
            (!label.is_empty()).then(|| label.to_string()),
            Some(url.clone()),
            VerbosePayload {
                method: Some("POST".to_string()),
                url: Some(url.clone()),
                headers: Some(log_headers(&auth, &provider.api_key)),
                body: Some(match &body {
                    CompletionBody::Json(v) => redact_body(v),
                    CompletionBody::Multipart { image, parts } => {
                        Value::String(multipart_log_body(image, parts))
                    }
                }),
                ..Default::default()
            },
        ),
    );

    let client = shared_client()?;
    let pacing = Pacing::new(&url, &provider.api_key, provider.requests_per_minute);

    let started = Instant::now();
    let reply = send_with_retry(&pacing, || {
        let mut req = client.post(&url).timeout(Duration::from_secs(TIMEOUT_SECS));
        match &body {
            CompletionBody::Json(v) => req = req.json(v),
            CompletionBody::Multipart { image, parts } => {
                let mut form = reqwest::multipart::Form::new();
                for part in parts {
                    form = match part {
                        MultipartPart::Text { key, value } => form.text(key.clone(), value.clone()),
                        MultipartPart::File { key } => form.part(
                            key.clone(),
                            reqwest::multipart::Part::bytes(image.bytes.clone())
                                .file_name(format!("image.{}", mime_ext(&image.mime)))
                                .mime_str(&image.mime)
                                .map_err(|e| {
                                    format!("invalid image mime type {}: {e}", image.mime)
                                })?,
                        ),
                    };
                }
                req = req.multipart(form);
            }
        }
        for (name, value) in &auth {
            req = req.header(name, value);
        }
        Ok(req)
    })
    .await;
    let Reply { status, text } = match reply {
        Ok(r) => r,
        Err(SendError::Body(e)) => return Err(e),
        Err(SendError::Cancelled) => return Err("cancelled".to_string()),
        Err(SendError::Transport(e)) => {
            let message = format!("request failed: {e}");
            log_stage(
                app,
                terminal_call_event(
                    false,
                    job_group.clone(),
                    Some(row_id.to_string()),
                    None,
                    Some("transport error".to_string()),
                    Some(started.elapsed().as_millis() as u64),
                    VerbosePayload {
                        method: Some("POST".to_string()),
                        url: Some(url.clone()),
                        error: Some(message.clone()),
                        ..Default::default()
                    },
                ),
            );
            return Err(message);
        }
    };
    let elapsed = started.elapsed().as_millis() as u64;
    if !status.is_success() {
        log_stage(
            app,
            terminal_call_event(
                false,
                job_group.clone(),
                Some(row_id.to_string()),
                None,
                Some(format!("HTTP {}", status.as_u16())),
                Some(elapsed),
                VerbosePayload {
                    method: Some("POST".to_string()),
                    url: Some(url.clone()),
                    status: Some(status.as_u16()),
                    error: Some(text.clone()),
                    ..Default::default()
                },
            ),
        );
        return Err(format!("HTTP {}: {}", status.as_u16(), text));
    }

    // Parse JSON first so the log description can show the extracted model text
    // rather than a raw 500-char JSON blob.
    let v: Value = serde_json::from_str(&text).map_err(|e| {
        let msg = format!("bad JSON response: {e}");
        log_stage(
            app,
            terminal_call_event(
                true,
                job_group.clone(),
                Some(row_id.to_string()),
                None,
                Some(format!("HTTP {} ({}ms)", status.as_u16(), elapsed)),
                Some(elapsed),
                VerbosePayload {
                    method: Some("POST".to_string()),
                    url: Some(url.clone()),
                    status: Some(status.as_u16()),
                    description: Some(text.clone()),
                    error: Some(msg.clone()),
                    ..Default::default()
                },
            ),
        );
        msg
    })?;

    let content = match parse_completion_content(provider.api_format, &v) {
        Ok(c) => c,
        Err(e) => {
            log_stage(
                app,
                terminal_call_event(
                    true,
                    job_group.clone(),
                    Some(row_id.to_string()),
                    None,
                    Some(format!("HTTP {} ({}ms)", status.as_u16(), elapsed)),
                    Some(elapsed),
                    VerbosePayload {
                        method: Some("POST".to_string()),
                        url: Some(url.clone()),
                        status: Some(status.as_u16()),
                        description: Some(text.clone()),
                        error: Some(e.clone()),
                        ..Default::default()
                    },
                ),
            );
            return Err(e);
        }
    };

    // Surface which model actually answered — routed endpoints may resolve
    // the requested model to something else, and the response `model` field
    // reveals it.
    let selected_model = v["model"].as_str().map(str::to_string);
    let detail = match &selected_model {
        Some(m) => format!("HTTP {} ({}ms) via {}", status.as_u16(), elapsed, m),
        None => format!("HTTP {} ({}ms)", status.as_u16(), elapsed),
    };

    log_stage(
        app,
        terminal_call_event(
            true,
            job_group.clone(),
            Some(row_id.to_string()),
            None,
            Some(detail),
            Some(elapsed),
            VerbosePayload {
                method: Some("POST".to_string()),
                url: Some(url.clone()),
                status: Some(status.as_u16()),
                description: Some(content.trim().to_string()),
                model: selected_model,
                ..Default::default()
            },
        ),
    );

    Ok((content, job_group))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mime_ext_maps_the_image_mimes() {
        assert_eq!(mime_ext("image/jpeg"), "jpg");
        assert_eq!(mime_ext("image/png"), "png");
        assert_eq!(mime_ext("image/tiff"), "bin");
    }

    #[test]
    fn embedding_filter_keeps_metadata_and_name_matches_drops_chat_models() {
        // OpenRouter-shaped catalog: one embedding model by metadata whose id
        // says nothing (`gte-base`), one by id (`text-embedding-*`), one chat
        // model.
        let text = r#"{"data":[
            {"id":"thenlper/gte-base","architecture":{"output_modalities":["embeddings"]}},
            {"id":"openai/text-embedding-3-small","architecture":{"output_modalities":["text"]}},
            {"id":"openai/gpt-4o","architecture":{"output_modalities":["text"]}}
        ]}"#;
        assert_eq!(
            parse_advertised_models(text, false, true).unwrap(),
            vec!["openai/text-embedding-3-small", "thenlper/gte-base"]
        );
    }

    #[test]
    fn embedding_parse_reports_image_input_subset_when_metadata_present() {
        // OpenRouter-shaped: a text-only embedding model (kept by metadata,
        // excluded from the image subset), an image-capable one, and a chat
        // model with image input that is no embedding model at all.
        let text = r#"{"data":[
            {"id":"qwen/qwen3-embedding-8b","architecture":{"output_modalities":["embeddings"],"input_modalities":["text"]}},
            {"id":"voyageai/voyage-multimodal-3.5","architecture":{"output_modalities":["embeddings"],"input_modalities":["text","image"]}},
            {"id":"openai/gpt-4o","architecture":{"output_modalities":["text"],"input_modalities":["text","image"]}}
        ]}"#;
        let (models, image) = parse_advertised_embedding_models(text, false).unwrap();
        assert_eq!(
            models,
            vec!["qwen/qwen3-embedding-8b", "voyageai/voyage-multimodal-3.5"]
        );
        assert_eq!(
            image,
            Some(vec!["voyageai/voyage-multimodal-3.5".to_string()])
        );
    }

    #[test]
    fn embedding_parse_image_input_unknown_without_metadata() {
        // Plain OpenAI-shaped /models: no architecture block at all, so image
        // capability is unknown rather than "none".
        let text = r#"{"data":[{"id":"text-embedding-3-large"},{"id":"text-embedding-3-small"}]}"#;
        let (models, image) = parse_advertised_embedding_models(text, false).unwrap();
        assert_eq!(
            models,
            vec!["text-embedding-3-large", "text-embedding-3-small"]
        );
        assert_eq!(image, None);
    }

    #[test]
    fn embedding_parse_image_input_unknown_for_gemini() {
        let text = r#"{"models":[{"name":"models/gemini-embedding-001"}]}"#;
        let (_, image) = parse_advertised_embedding_models(text, true).unwrap();
        assert_eq!(image, None);
    }

    #[test]
    fn embedding_parse_missing_input_modalities_counts_as_text_only() {
        // Metadata-bearing catalog where one entry omits input_modalities: it
        // must not leak into the image-capable subset.
        let text = r#"{"data":[
            {"id":"a/no-mods","architecture":{"output_modalities":["embeddings"]}},
            {"id":"c/image-embed","architecture":{"output_modalities":["embeddings"],"input_modalities":["image"]}}
        ]}"#;
        let (_, image) = parse_advertised_embedding_models(text, false).unwrap();
        assert_eq!(image, Some(vec!["c/image-embed".to_string()]));
    }

    #[test]
    fn embedding_filter_falls_back_to_raw_list_when_nothing_matches() {
        // Voyage-style catalog: every id is an embedding model but none carries
        // either signal — an empty picker would be worse than the full list.
        let text = r#"{"data":[{"id":"voyage-3"},{"id":"voyage-code-3"}]}"#;
        assert_eq!(
            parse_advertised_models(text, false, true).unwrap(),
            vec!["voyage-3", "voyage-code-3"]
        );
    }

    #[test]
    fn embedding_filter_off_returns_every_model() {
        let text = r#"{"data":[{"id":"b"},{"id":"a"}]}"#;
        assert_eq!(
            parse_advertised_models(text, false, false).unwrap(),
            vec!["a", "b"]
        );
    }

    #[test]
    fn non_json_listing_is_an_error_not_an_empty_list() {
        // A gateway answering HTML (a login page, a proxy error) must not read
        // as a successful connection with zero models.
        assert!(parse_advertised_models("<html>502</html>", false, false).is_err());
        assert!(parse_advertised_embedding_models("not json", false).is_err());
    }

    #[test]
    fn gemini_arm_filters_embedding_models_by_name() {
        let text = r#"{"models":[
            {"name":"models/gemini-embedding-001"},
            {"name":"models/gemini-2.5-flash"},
            {"name":"models/text-embedding-004"}
        ]}"#;
        assert_eq!(
            parse_advertised_models(text, true, true).unwrap(),
            vec!["gemini-embedding-001", "text-embedding-004"]
        );
    }

    #[test]
    fn embeddings_root_strips_embeddings_and_embed_suffixes() {
        assert_eq!(
            embeddings_root("https://openrouter.ai/api/v1/embeddings").as_deref(),
            Some("https://openrouter.ai/api/v1")
        );
        assert_eq!(
            embeddings_root("https://tei.example/v1/embed/").as_deref(),
            Some("https://tei.example/v1")
        );
    }

    #[test]
    fn embeddings_root_is_none_without_a_known_suffix() {
        // A root already: the fallback would re-fetch the same URL, so none.
        assert_eq!(embeddings_root("https://openrouter.ai/api/v1"), None);
        assert_eq!(embeddings_root("https://x/embedding"), None);
        assert_eq!(embeddings_root("/embeddings"), None);
    }

    #[test]
    fn validated_base_url_accepts_https_and_trims() {
        assert_eq!(
            validated_base_url("https://api.openai.com/v1/", "base URL").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            validated_base_url("  https://gateway.example  ", "base URL").unwrap(),
            "https://gateway.example"
        );
    }

    #[test]
    fn validated_base_url_allows_plain_http_on_loopback_and_lan() {
        for raw in [
            "http://localhost:11434",
            "http://127.0.0.1:8080",
            "http://[::1]:11434",
            "http://192.168.1.50:8000",
            "http://10.0.0.5",
            "http://172.16.0.9",
            "http://169.254.1.2",
            "http://[fd00::5]:8000",
        ] {
            assert!(
                validated_base_url(raw, "base URL").is_ok(),
                "{raw} should pass"
            );
        }
    }

    #[test]
    fn validated_base_url_rejects_public_plain_http() {
        for raw in ["http://example.com", "http://8.8.8.8"] {
            let err = validated_base_url(raw, "base URL").unwrap_err();
            assert!(err.contains("https://"), "{raw}: {err}");
        }
    }

    #[test]
    fn validated_base_url_rejects_schemes_credentials_and_garbage() {
        for raw in [
            "ftp://example.com",
            "localhost:11434", // parses as scheme "localhost" — no usable host
            "https://user:pass@api.example.com",
            "not a url",
        ] {
            assert!(
                validated_base_url(raw, "base URL").is_err(),
                "{raw} should fail"
            );
        }
    }

    #[test]
    fn redirect_target_allowed_holds_redirects_to_the_base_url_rule() {
        let https = "https://api.openai.com/v1".parse::<reqwest::Url>().unwrap();
        let lan = "http://localhost:11434".parse::<reqwest::Url>().unwrap();
        let public = "http://example.com".parse::<reqwest::Url>().unwrap();
        let other = "ftp://example.com".parse::<reqwest::Url>().unwrap();
        assert!(redirect_target_allowed(&https));
        assert!(redirect_target_allowed(&lan));
        assert!(!redirect_target_allowed(&public));
        assert!(!redirect_target_allowed(&other));
    }
}
