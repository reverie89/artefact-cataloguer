//! Shared domain + provider-payload types for the AI module: the API-family
//! selector (with its per-format auth/endpoint knowledge), the provider/field/
//! artefact input records deserialized from the renderer, and the result
//! payload shapes returned to it.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Which API family a provider speaks. Determines both the auth header(s) and
/// the endpoint paths used for completion + models calls. Fields carrying
/// `#[serde(default)]` read older `settings.json` files that predate the key:
/// the absent key deserializes to the documented default.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Default)]
pub enum ApiFormat {
    /// OpenAI-compatible: `Authorization: Bearer <key>`, `/chat/completions`,
    /// `/models`. The default.
    #[serde(rename = "openai")]
    #[default]
    OpenAi,
    /// Anthropic: `x-api-key: <key>` + `anthropic-version`, `/v1/messages`,
    /// `/v1/models`.
    #[serde(rename = "anthropic")]
    Anthropic,
    /// Google Gemini: `x-goog-api-key: <key>`, Interactions API
    /// (`/v1beta/interactions`, `/v1beta/models`).
    #[serde(rename = "gemini")]
    Gemini,
    /// Custom gateways the user addresses by their full request URL — the
    /// provider's base URL is POSTed to verbatim (no path appended). Auth is
    /// `Authorization: Bearer <key>` or a user-typed header name carrying the
    /// key (`auth_header`). The body is user-authored (`body_kind`): a JSON
    /// message template (`body_template`) whose tokens carry the prompt
    /// (`{{input}}`) and, when the call has one, the image
    /// (`{{image}}`/`{{mime}}`), or a `multipart/form-data` form
    /// (`form_fields`, text + file rows). No model concept exists on the wire
    /// (no listing, no model field), so `endpoints` carries no models URL and
    /// `Provider.model` stays unused. The reply is auto-detected in whichever
    /// dialect the template speaks (flat `output`, OpenAI, Anthropic, or
    /// Gemini shapes); whatever the body mode, the image must have a
    /// destination — a body that cannot carry it fails loudly rather than
    /// sending a prompt without its image.
    #[serde(rename = "custom")]
    Custom,
}

/// Custom format only: what the request body is. `Json` (the default) POSTs
/// the JSON message template; `Multipart` POSTs a `multipart/form-data` form.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum CustomBodyKind {
    #[serde(rename = "json")]
    #[default]
    Json,
    #[serde(rename = "multipart")]
    Multipart,
}

/// How one custom-multipart form row is sent: as a text field (its value may
/// carry the tokens) or as a binary file part carrying the artefact image
/// (`value` unused).
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum FormFieldType {
    #[serde(rename = "text")]
    #[default]
    Text,
    #[serde(rename = "file")]
    File,
}

/// One custom-multipart form-data row, mirroring the frontend `formFields`
/// entries.
#[derive(Deserialize, Clone)]
pub struct FormField {
    pub key: String,
    #[serde(rename = "type", default)]
    pub field_type: FormFieldType,
    #[serde(default)]
    pub value: String,
}

/// How hard a thinking-capable model should reason before answering. Each API
/// family maps this onto its native effort knob in `build_completion_body`.
/// `Serialize` (lowercase, via the per-variant renames) is what lands in the
/// request JSON for the level-based formats.
#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThinkingEffort {
    #[serde(rename = "low")]
    Low,
    #[serde(rename = "medium")]
    Medium,
    #[serde(rename = "high")]
    High,
}

impl ApiFormat {
    /// Header(s) to attach for this key + format. OpenAI uses one; Anthropic
    /// additionally pins the API version. Custom resolves its auth choice:
    /// an empty `custom_header` sends Bearer, otherwise the named header
    /// carries the key (e.g. `x-api-key`).
    pub(crate) fn auth(&self, api_key: &str, custom_header: &str) -> Vec<(String, String)> {
        match self {
            ApiFormat::OpenAi => vec![("Authorization".to_string(), format!("Bearer {}", api_key))],
            ApiFormat::Anthropic => vec![
                ("x-api-key".to_string(), api_key.to_string()),
                ("anthropic-version".to_string(), "2023-06-01".to_string()),
            ],
            ApiFormat::Gemini => vec![("x-goog-api-key".to_string(), api_key.to_string())],
            ApiFormat::Custom => {
                let header = custom_header.trim();
                if header.is_empty() {
                    vec![("Authorization".to_string(), format!("Bearer {}", api_key))]
                } else {
                    vec![(header.to_string(), api_key.to_string())]
                }
            }
        }
    }

    /// (completions URL, models URL) for this format against a trimmed base.
    /// The models URL is empty for custom — those gateways have no listing,
    /// and `test_connection` refuses them before ever reading it.
    pub(crate) fn endpoints(&self, base: &str) -> (String, String) {
        match self {
            ApiFormat::OpenAi => (
                format!("{}/chat/completions", base),
                format!("{}/models", base),
            ),
            // Anthropic paths are versioned under /v1; the base is the bare host.
            ApiFormat::Anthropic => (
                format!("{}/v1/messages", base),
                format!("{}/v1/models", base),
            ),
            // Gemini uses the Interactions API; paths are versioned under /v1beta.
            ApiFormat::Gemini => (
                format!("{}/v1beta/interactions", base),
                format!("{}/v1beta/models", base),
            ),
            ApiFormat::Custom => (base.to_string(), String::new()),
        }
    }
}

/// One AI provider, mirroring the frontend `Provider` type.
#[derive(Deserialize, Clone)]
pub struct Provider {
    /// Sent by the frontend for completeness; not read on the Rust side.
    #[allow(dead_code)]
    pub name: String,
    #[serde(rename = "baseUrl")]
    pub base_url: String,
    #[serde(rename = "apiKey")]
    pub api_key: String,
    pub model: String,
    /// Optional; older providers without the field default to OpenAI format.
    #[serde(rename = "apiFormat", default)]
    pub api_format: ApiFormat,
    /// Reasoning effort for thinking-capable models; `None` sends no thinking
    /// fields.
    #[serde(rename = "thinking", default)]
    pub thinking: Option<ThinkingEffort>,
    /// Custom format only: header name carrying the API key. Empty (and every
    /// other format) = `Authorization: Bearer <key>`.
    #[serde(rename = "authHeader", default)]
    pub auth_header: String,
    /// Optional requests-per-minute cap; 0 = unpaced (see `ratelimit`).
    #[serde(rename = "requestsPerMinute", default)]
    pub requests_per_minute: u32,
    /// Custom format only: the user-typed JSON request body; the tokens
    /// `{{input}}`/`{{image}}`/`{{mime}}` are replaced (see
    /// `build_custom_body`). Empty for other formats, which build their
    /// bodies natively.
    #[serde(rename = "bodyTemplate", default)]
    pub body_template: String,
    /// Custom format only: whether the body is the JSON message template
    /// (`Json`, the default and the pre-field behavior) or a multipart form
    /// (`Multipart`).
    #[serde(rename = "bodyKind", default)]
    pub body_kind: CustomBodyKind,
    /// Custom multipart only: the form-data rows (see `FormField`).
    #[serde(rename = "formFields", default)]
    pub form_fields: Vec<FormField>,
}

/// One catalogue field the AI must populate. For open-ended fields, the model
/// answers directly in artefact analysis's `<open_field>` block. For
/// controlled-vocab fields, the model emits a field-specific `<extraction>` in
/// artefact analysis; that text is embedded and searched against
/// `vocab_source_ids` to build a candidate net, then (optionally) validation
/// validates the net against the image. The vocab list itself is never sent to
/// the LLM; `similarity` is grounded in cosine.
#[derive(Deserialize, Clone)]
pub struct FieldSpec {
    pub name: String,
    #[serde(rename = "type")]
    pub field_type: String,
    pub prompt: String,
    /// Ids of this field's vocab sources whose embedded index is ready for
    /// server-side retrieval (see `lib/ai.ts` `vocabSourceIdsForRetrieval`).
    /// Only meaningful for vocab-type fields; open-ended fields leave this empty.
    #[serde(rename = "vocabSourceIds", default)]
    pub vocab_source_ids: Vec<String>,
    /// How many distinct components the AI picks the top term for: 1 = single
    /// (only the top match), 2+ = one top match per component (validation
    /// judges the field's full net; the review UI shortlists
    /// `shortlist_count` alternates per component), 0 = unlimited.
    /// Only meaningful for vocab-type fields.
    #[serde(rename = "maxComponents", default = "default_one")]
    pub max_components: u32,
    /// Per-field retrieval-net override: candidates the embedding search
    /// returns per component before fusion. `None` = the run's global
    /// `netCount`.
    #[serde(rename = "netCount", default)]
    pub net_count: Option<usize>,
    /// Per-field shortlist override: alternates per kind in the review UI.
    /// `None` = the run's global `shortlistCount`.
    #[serde(rename = "shortlistCount", default)]
    pub shortlist_count: Option<usize>,
}

fn default_one() -> u32 {
    1
}

/// The candidate groups for one vocab field — one per distinct component of
/// the artefact (partitioned by the judge when validation is on, else split
/// from the field's `<extraction>` text). Candidates carry cosine scores (and
/// vectors, for the near-duplicate gate) so validation's picks can be stamped
/// with grounded similarity.
pub(crate) struct ResolvedVocab {
    /// Index into the `fields: Vec<FieldSpec>` passed to the resolver — which
    /// field these groups belong to.
    pub field_index: usize,
    /// One net per distinct component, cosine-ranked desc within each group.
    pub groups: Vec<ComponentNet>,
}

/// One component's candidate list: the component's own text (one partition
/// part) and its full candidate net — the whole fused pool up to the field's
/// effective net count. The validation judge sees every candidate; the review
/// UI slices each group to the field's shortlist count for alternates.
pub(crate) struct ComponentNet {
    pub extraction: String,
    pub candidates: Vec<NetCandidate>,
}

/// One candidate with its cosine score, its embedding (the vector feeds the
/// near-duplicate gate), and its context — the row's `embed_text` minus the
/// term itself, i.e. the definition/synonym/scope-note text that reached the
/// embedding. The validation prompt renders it after the term so the judge
/// can adjudicate ambiguous terms on meaning, not the label string alone.
#[derive(Clone)]
pub(crate) struct NetCandidate {
    pub term: String,
    pub score: f32,
    pub vector: Vec<f32>,
    pub context: String,
}

/// One configured artefact-file column, as seen by the artefact-analysis prompt.
/// `prompt` is the optional per-column guidance the user edits on the Artefact
/// File tab; empty means "no field-specific guidance" and is omitted from the
/// prompt (the column's value still reaches the model via the record).
#[derive(Deserialize, Clone)]
pub struct ArtefactColumnSpec {
    pub name: String,
    #[serde(default)]
    pub prompt: String,
}

/// A single artefact's source record (column → value) plus optional image path.
#[derive(Deserialize, Clone)]
pub struct ArtefactInput {
    /// e.g. { "Object Name": "Bowl", "Material": "Bronze", "Image": "<extracted path>" }
    #[serde(default)]
    pub record: Value,
    /// Absolute path to the extracted image file, if any.
    #[serde(rename = "imagePath")]
    pub image_path: Option<String>,
    /// The unified artefact-analysis prompt: persona + output-format preamble.
    /// The XML field enumeration and the `<artefact_file>` record block are
    /// appended by Rust at runtime, so this field holds only the user-editable
    /// prose.
    #[serde(rename = "artefactAnalysisSystemPrompt", default)]
    pub artefact_analysis_system_prompt: String,
    /// The partition judge's prompt: persona + component-definition preamble.
    /// The per-field component list, the `<artefact_file>` record, and the
    /// `<components>` reply contract are appended by Rust at runtime. Empty
    /// omits the preamble section (the TS side seeds the default text).
    #[serde(rename = "partitionSystemPrompt", default)]
    pub partition_system_prompt: String,
    /// The image column's prompt instruction: guidance for the internal
    /// `<image_description>` tag. Empty falls back to
    /// `prompt::IMAGE_DESCRIPTION_FALLBACK` (the fallback's single owner is
    /// `build_unified_prompt`).
    #[serde(rename = "imagePrompt", default)]
    pub image_prompt: String,
    /// The configured artefact-file columns with their optional per-column
    /// prompts. Used to seed the per-column guidance block in artefact analysis.
    #[serde(rename = "artefactColumns", default)]
    pub artefact_columns: Vec<ArtefactColumnSpec>,
}

/// One ranked suggestion returned per field. `similarity` is the cosine score
/// the embedding search assigned to the picked vocab candidate — present
/// (grounded in vector distance) for controlled-vocab fields, absent for
/// open-ended fields (never similarity-scored; the answer is taken verbatim
/// from the model's `<open_field>` reply). Serialized as `similarity`, omitted
/// from JSON entirely when `None` so open-field suggestions carry no key.
/// `picked` marks the field's recorded picks (the review row pre-selects
/// them); `picked: false` marks a shortlisted alternate — a swap choice in
/// the review dropdown that is never auto-recorded. `kind` is the component
/// group's own phrase the candidate came from (e.g. "rattan/vine binding"),
/// driving the dropdown's per-kind shading; `None` for open-ended fields.
#[derive(Serialize)]
pub struct Suggestion {
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub similarity: Option<f64>,
    pub picked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

/// Per-field suggestions: field name → ranked list.
#[derive(Serialize)]
pub struct CatalogueResult {
    #[serde(rename = "fieldResults")]
    pub field_results: std::collections::BTreeMap<String, Vec<Suggestion>>,
}

/// Result of a successful connection test: the model ids the endpoint
/// advertises (used to populate the model dropdown in the UI).
#[derive(Serialize)]
pub struct ConnectionTest {
    pub models: Vec<String>,
}

#[cfg(test)]
pub(crate) mod fixtures {
    use super::{ArtefactColumnSpec, FieldSpec};

    pub(crate) fn open_field(name: &str) -> FieldSpec {
        FieldSpec {
            name: name.to_string(),
            field_type: "open".to_string(),
            prompt: String::new(),
            vocab_source_ids: Vec::new(),
            max_components: 1,
            net_count: None,
            shortlist_count: None,
        }
    }

    pub(crate) fn vocab_field(name: &str) -> FieldSpec {
        FieldSpec {
            name: name.to_string(),
            field_type: "vocab".to_string(),
            prompt: String::new(),
            vocab_source_ids: Vec::new(),
            max_components: 1,
            net_count: None,
            shortlist_count: None,
        }
    }

    pub(crate) fn column(name: &str, prompt: &str) -> ArtefactColumnSpec {
        ArtefactColumnSpec {
            name: name.to_string(),
            prompt: prompt.to_string(),
        }
    }
}
