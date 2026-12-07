//! Embedding-provider protocol: request/response handling for the supported
//! API families and the batched text/image embed HTTP calls (paced and retried
//! through `ai::ratelimit`).

use base64::Engine;
use serde::Deserialize;
use serde_json::Value;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use crate::ai::{
    send_with_retry, shared_client, validated_base_url, ApiFormat, ImageData, Pacing, SendError,
    Wait,
};

use super::custom;

/// Max rows sent per `/embeddings` / `batchEmbedContents` request; the sync
/// pipeline chunks rows into requests of this size.
pub(crate) const EMBED_BATCH_SIZE: usize = 64;

/// Which API family an embedding provider speaks. Anthropic has no
/// embeddings API, so this is a subset of `ai::ApiFormat`.
#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq, Default)]
pub enum EmbeddingApiFormat {
    /// OpenAI-compatible: Bearer auth, the base URL is the embeddings
    /// endpoint and `input` is a plain string array.
    #[serde(rename = "openai")]
    #[default]
    OpenAi,
    /// Google Gemini: `x-goog-api-key`, native `batchEmbedContents`.
    #[serde(rename = "gemini")]
    Gemini,
    /// A gateway addressed by its full request URL: both calls POST to the
    /// base URL as-is, with Bearer or a typed auth header and a user-authored
    /// JSON body per call (see [`custom`]). The reply is auto-detected.
    #[serde(rename = "custom")]
    Custom,
}

/// One embedding provider, mirroring the frontend `EmbeddingProvider` type.
#[derive(Deserialize, Clone)]
pub struct EmbeddingProvider {
    #[allow(dead_code)]
    pub name: String,
    #[serde(rename = "baseUrl")]
    pub base_url: String,
    #[serde(rename = "apiKey")]
    pub api_key: String,
    pub model: String,
    #[serde(rename = "apiFormat", default)]
    pub api_format: EmbeddingApiFormat,
    /// Custom only: the header name carrying the API key; empty means Bearer.
    #[serde(rename = "authHeader", default)]
    pub auth_header: String,
    /// Optional requests-per-minute cap; 0 = unpaced (see `ai::ratelimit`).
    #[serde(rename = "requestsPerMinute", default)]
    pub requests_per_minute: u32,
    /// Custom only: the JSON body for the batched text embed.
    #[serde(rename = "textTemplate", default)]
    pub text_template: String,
    /// Custom only: the JSON body for the image embed.
    #[serde(rename = "imageTemplate", default)]
    pub image_template: String,
}

/// The wire shape of one embeddings call — built once and shared by the
/// transport ([`embed_texts`]/[`embed_image`]) and the pipeline's call
/// logging (`ai::EmbedCallLogger`), so the logged envelope cannot diverge
/// from what is actually sent.
pub(crate) struct EmbedRequest {
    pub url: String,
    /// Auth headers exactly as sent; callers mask values before logging.
    pub auth: Vec<(String, String)>,
    pub body: Value,
}

/// Request shape for a batched text embed. OpenAI-compatible: the configured
/// base URL *is* the endpoint and `input` is a plain string array. Gemini:
/// native `batchEmbedContents` with one request part per text. Custom: the
/// user-authored text template, so a defective template fails the build.
pub(crate) fn embed_texts_request(
    provider: &EmbeddingProvider,
    texts: &[String],
) -> Result<EmbedRequest, String> {
    let base = validated_base_url(&provider.base_url, "embedding base URL")?;
    Ok(match provider.api_format {
        EmbeddingApiFormat::OpenAi => EmbedRequest {
            url: base,
            auth: vec![(
                "Authorization".to_string(),
                format!("Bearer {}", provider.api_key),
            )],
            body: serde_json::json!({ "model": provider.model, "input": texts }),
        },
        EmbeddingApiFormat::Gemini => EmbedRequest {
            url: format!("{base}/v1beta/models/{}:batchEmbedContents", provider.model),
            auth: vec![("x-goog-api-key".to_string(), provider.api_key.clone())],
            body: serde_json::json!({
                "requests": texts
                    .iter()
                    .map(|t| {
                        serde_json::json!({
                            "model": format!("models/{}", provider.model),
                            "content": { "parts": [{ "text": t }] }
                        })
                    })
                    .collect::<Vec<Value>>()
            }),
        },
        EmbeddingApiFormat::Custom => EmbedRequest {
            url: base,
            auth: ApiFormat::Custom.auth(&provider.api_key, &provider.auth_header),
            body: custom::text_body(&provider.text_template, &provider.model, texts)?,
        },
    })
}

/// Request shape for an image embed. OpenAI-compatible multimodal-embeddings
/// input: each `input` element is a message-object whose `content` array
/// holds the `image_url` part (the same `content: [...]` shape chat user
/// messages use in ai.rs). A bare `{type,image_url}` element is rejected by
/// gateways that validate against the OpenAI union schema — the `content`
/// wrapper is required. Gemini uses its native `inline_data` part shape.
/// Custom: the user-authored image template.
pub(crate) fn embed_image_request(
    provider: &EmbeddingProvider,
    image: &ImageData,
) -> Result<EmbedRequest, String> {
    let base = validated_base_url(&provider.base_url, "embedding base URL")?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&image.bytes);
    Ok(match provider.api_format {
        EmbeddingApiFormat::OpenAi => EmbedRequest {
            url: base,
            auth: vec![(
                "Authorization".to_string(),
                format!("Bearer {}", provider.api_key),
            )],
            body: serde_json::json!({
                "model": provider.model,
                "input": [{ "content": [{ "type": "image_url", "image_url": { "url": format!("data:{};base64,{}", image.mime, b64) } }] }]
            }),
        },
        EmbeddingApiFormat::Gemini => EmbedRequest {
            url: format!("{base}/v1beta/models/{}:batchEmbedContents", provider.model),
            auth: vec![("x-goog-api-key".to_string(), provider.api_key.clone())],
            body: serde_json::json!({
                "requests": [{
                    "model": format!("models/{}", provider.model),
                    "content": { "parts": [{ "inline_data": { "mime_type": image.mime, "data": b64 } }] }
                }]
            }),
        },
        EmbeddingApiFormat::Custom => EmbedRequest {
            url: base,
            auth: ApiFormat::Custom.auth(&provider.api_key, &provider.auth_header),
            body: custom::image_body(&provider.image_template, &provider.model, &b64, &image.mime)?,
        },
    })
}

/// Cancellation and retry-wait reporting for one embed call; the default
/// (no cancel, no reporting) suits one-shot callers.
#[derive(Default, Clone, Copy)]
pub(crate) struct EmbedControl<'a> {
    pub cancel: Option<&'a AtomicBool>,
    pub on_wait: Option<&'a (dyn Fn(Wait) + Send + Sync)>,
}

/// Send a built [`EmbedRequest`] and return the raw response text on HTTP
/// success — the one transport path both embed calls share. Paced by the
/// provider's requests-per-minute cap and retried on 429/5xx/network failure.
async fn send_embed_request(
    provider: &EmbeddingProvider,
    client: &reqwest::Client,
    request: &EmbedRequest,
    context: &str,
    control: EmbedControl<'_>,
) -> Result<String, String> {
    let mut pacing = Pacing::new(
        &request.url,
        &provider.api_key,
        provider.requests_per_minute,
    );
    pacing.retry_timeouts = true;
    pacing.cancel = control.cancel;
    pacing.on_wait = control.on_wait;
    let reply = send_with_retry(&pacing, || {
        let mut req = client
            .post(&request.url)
            .timeout(Duration::from_secs(60))
            .json(&request.body);
        for (name, value) in &request.auth {
            req = req.header(name, value);
        }
        Ok(req)
    })
    .await
    .map_err(|e| match e {
        SendError::Cancelled => EMBED_CANCELLED.to_string(),
        SendError::Transport(m) => format!("{context} request failed: {m}"),
        SendError::Body(m) => format!("{context} response read failed: {m}"),
    })?;
    if !reply.status.is_success() {
        return Err(http_error(context, reply.status.as_u16(), &reply.text));
    }
    Ok(reply.text)
}

/// A non-success reply, named by the call that made it ("embed" or "image
/// embed") so a text-template failure reads apart from an image-template one.
fn http_error(context: &str, status: u16, body: &str) -> String {
    format!("{context} failed — HTTP {status}: {body}")
}

/// Error text of an embed call stopped by its cancel flag.
pub(crate) const EMBED_CANCELLED: &str = "cancelled";

/// Embed a batch of texts against the given provider's `/embeddings`
/// (OpenAI-shaped) or `batchEmbedContents` (Gemini-shaped) endpoint. Returns
/// one vector per input text, in the same order.
pub(crate) async fn embed_texts(
    provider: &EmbeddingProvider,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, String> {
    embed_texts_with(provider, texts, EmbedControl::default()).await
}

/// [`embed_texts`] with cancellation and retry-wait reporting.
pub(crate) async fn embed_texts_with(
    provider: &EmbeddingProvider,
    texts: &[String],
    control: EmbedControl<'_>,
) -> Result<Vec<Vec<f32>>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let client = shared_client()?;
    let request = embed_texts_request(provider, texts)?;
    let text = send_embed_request(provider, client, &request, "embed", control).await?;
    let v: Value =
        serde_json::from_str(&text).map_err(|e| format!("embed response parse failed: {e}"))?;
    match provider.api_format {
        EmbeddingApiFormat::OpenAi => openai_vectors(&v, texts.len()),
        EmbeddingApiFormat::Gemini => gemini_vectors(&v),
        EmbeddingApiFormat::Custom => custom::vectors(&v, texts.len()),
    }
}

/// Read an OpenAI embeddings reply: `data[].embedding`, each item placed by
/// its `index`. An index the reply omits stays an empty vector, so the
/// caller judges "no vector" rather than the list shifting.
pub(super) fn openai_vectors(v: &Value, expected: usize) -> Result<Vec<Vec<f32>>, String> {
    let data = v
        .get("data")
        .and_then(Value::as_array)
        .ok_or("embed response missing data")?;
    let mut out = vec![Vec::new(); expected];
    for item in data {
        let idx = item.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
        let emb = item
            .get("embedding")
            .and_then(Value::as_array)
            .ok_or("embed item missing embedding")?;
        if idx < out.len() {
            out[idx] = as_f32(emb);
        }
    }
    Ok(out)
}

/// Read a Gemini `batchEmbedContents` reply: `embeddings[].values`, one per
/// request part.
pub(super) fn gemini_vectors(v: &Value) -> Result<Vec<Vec<f32>>, String> {
    let embeddings = v
        .get("embeddings")
        .and_then(Value::as_array)
        .ok_or("embed response missing embeddings")?;
    Ok(embeddings
        .iter()
        .map(|e| {
            e.get("values")
                .and_then(Value::as_array)
                .map(|a| as_f32(a))
                .unwrap_or_default()
        })
        .collect())
}

/// One JSON number array as f32; non-numeric entries are dropped.
fn as_f32(a: &[Value]) -> Vec<f32> {
    a.iter()
        .filter_map(Value::as_f64)
        .map(|f| f as f32)
        .collect()
}

/// Embed one image against the provider's embeddings endpoint. Requires a
/// genuinely multimodal (text + image) model: the pipeline calls this
/// unconditionally whenever an artefact image exists, and a text-only model's
/// rejection surfaces as a hard row error (see `ai::resolve_vocab_fields`) —
/// there is no text-only fallback.
pub(crate) async fn embed_image(
    provider: &EmbeddingProvider,
    image: &ImageData,
) -> Result<Vec<f32>, String> {
    let client = shared_client()?;
    let request = embed_image_request(provider, image)?;
    let text = send_embed_request(
        provider,
        client,
        &request,
        "image embed",
        EmbedControl::default(),
    )
    .await?;
    let v: Value = serde_json::from_str(&text)
        .map_err(|e| format!("image embed response parse failed: {e}"))?;
    let mut vectors = match provider.api_format {
        EmbeddingApiFormat::OpenAi => openai_vectors(&v, 1)?,
        EmbeddingApiFormat::Gemini => gemini_vectors(&v)?,
        EmbeddingApiFormat::Custom => custom::vectors(&v, 1)?,
    };
    vectors
        .pop()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "image embed response missing embedding".to_string())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn provider(overrides: serde_json::Map<String, Value>) -> EmbeddingProvider {
        let mut fields = json!({
            "name": "e",
            "baseUrl": "https://gw.example/v1/embeddings",
            "apiKey": "secret",
            "model": "embed-1",
        })
        .as_object()
        .unwrap()
        .clone();
        fields.extend(overrides);
        serde_json::from_value(Value::Object(fields)).unwrap()
    }

    fn custom(overrides: serde_json::Map<String, Value>) -> EmbeddingProvider {
        let mut fields = json!({
            "apiFormat": "custom",
            "textTemplate": r#"{ "model": "{{model}}", "input": "{{input}}" }"#,
            "imageTemplate": r#"{ "model": "{{model}}", "image": "{{image}}", "mime": "{{mime}}" }"#,
        })
        .as_object()
        .unwrap()
        .clone();
        fields.extend(overrides);
        provider(fields)
    }

    #[test]
    fn http_error_names_the_failing_call() {
        assert_eq!(
            http_error("image embed", 400, "Malformed request"),
            "image embed failed — HTTP 400: Malformed request"
        );
    }

    fn obj(v: Value) -> serde_json::Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn native_providers_default_the_custom_fields() {
        let p = provider(serde_json::Map::new());
        assert_eq!(p.api_format, EmbeddingApiFormat::OpenAi);
        assert!(p.auth_header.is_empty());
        assert!(p.text_template.is_empty());
        assert!(p.image_template.is_empty());
    }

    #[test]
    fn custom_text_request_posts_the_base_url_with_the_typed_header() {
        let p = custom(obj(json!({ "authHeader": "x-api-key" })));
        let req = embed_texts_request(&p, &["bronze".to_string(), "cast".to_string()]).unwrap();
        assert_eq!(req.url, "https://gw.example/v1/embeddings");
        assert_eq!(
            req.auth,
            vec![("x-api-key".to_string(), "secret".to_string())]
        );
        assert_eq!(
            req.body,
            json!({ "model": "embed-1", "input": ["bronze", "cast"] })
        );
    }

    #[test]
    fn custom_defaults_to_bearer_auth() {
        let p = custom(serde_json::Map::new());
        let req = embed_texts_request(&p, &["bronze".to_string()]).unwrap();
        assert_eq!(
            req.auth,
            vec![("Authorization".to_string(), "Bearer secret".to_string())]
        );
    }

    #[test]
    fn custom_image_request_fills_the_image_tokens() {
        let p = custom(serde_json::Map::new());
        let req = embed_image_request(
            &p,
            &ImageData {
                bytes: vec![1, 2, 3],
                mime: "image/png".to_string(),
            },
        )
        .unwrap();
        assert_eq!(req.url, "https://gw.example/v1/embeddings");
        assert_eq!(
            req.body,
            json!({ "model": "embed-1", "image": "AQID", "mime": "image/png" })
        );
    }

    #[test]
    fn a_defective_custom_template_fails_the_request_build() {
        let p = custom(obj(
            json!({ "textTemplate": r#"{ "input": "prefix {{input}}" }"# }),
        ));
        let err = embed_texts_request(&p, &["bronze".to_string()])
            .err()
            .unwrap();
        assert!(err.starts_with("the text request must use {{input}} as a whole value"));
        assert!(embed_image_request(
            &p,
            &ImageData {
                bytes: Vec::new(),
                mime: "image/png".to_string(),
            }
        )
        .is_ok());

        let p = custom(obj(
            json!({ "imageTemplate": r#"{ "model": "{{model}}" }"# }),
        ));
        let err = embed_image_request(
            &p,
            &ImageData {
                bytes: Vec::new(),
                mime: "image/png".to_string(),
            },
        )
        .err()
        .unwrap();
        assert_eq!(
            err,
            "the image request must include {{image}} — the artefact image has nowhere to go"
        );
    }

    #[test]
    fn openai_vectors_keeps_a_missing_index_empty() {
        let reply = json!({ "data": [{ "index": 1, "embedding": [0.2] }] });
        assert_eq!(
            openai_vectors(&reply, 2).unwrap(),
            vec![Vec::<f32>::new(), vec![0.2]]
        );
        assert!(openai_vectors(&json!({}), 1).is_err());
    }
}
