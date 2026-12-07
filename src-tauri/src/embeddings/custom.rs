//! The custom embedding family's request and reply handling: two user-authored
//! JSON templates (batched texts, one image) and auto-detection of the reply.
//! Pure — no transport — so every rule is unit-tested without a provider.

use serde_json::Value;

use crate::ai::{substitute_tokens, CUSTOM_IMAGE_TOKEN, CUSTOM_INPUT_TOKEN, CUSTOM_MIME_TOKEN};

use super::provider::{gemini_vectors, openai_vectors};

/// Replaced with the typed model wherever it appears in a template.
pub(crate) const CUSTOM_MODEL_TOKEN: &str = "{{model}}";

/// Materialize the text request from its template. `{{model}}` is substituted
/// in place; `{{input}}` must be the whole value of one string and becomes
/// the batch as a JSON array, so vocab sync keeps its batch size. The image
/// tokens are rejected — this call carries texts only.
pub(crate) fn text_body(template: &str, model: &str, texts: &[String]) -> Result<Value, String> {
    if template.contains(CUSTOM_IMAGE_TOKEN) || template.contains(CUSTOM_MIME_TOKEN) {
        return Err(
            "the text request carries texts only — remove the image tokens {{image}} and {{mime}} from it"
                .to_string(),
        );
    }
    let mut body = parse_template(template, "text request")?;
    let batch = Value::Array(texts.iter().cloned().map(Value::String).collect());
    let mut seen_input = false;
    fill_input(&mut body, &batch, &mut seen_input)?;
    if !seen_input {
        return Err(format!(
            "the text request must include {CUSTOM_INPUT_TOKEN} — it carries the batch of texts"
        ));
    }
    substitute_tokens(&mut body, &[(CUSTOM_MODEL_TOKEN, model)]);
    Ok(body)
}

/// Replace every whole-value `{{input}}` string with the batch. An
/// `{{input}}` inside a longer string has no room for an array, so it is
/// refused rather than stringified.
fn fill_input(v: &mut Value, batch: &Value, seen: &mut bool) -> Result<(), String> {
    match v {
        Value::String(s) if s == CUSTOM_INPUT_TOKEN => {
            *v = batch.clone();
            *seen = true;
        }
        Value::String(s) if s.contains(CUSTOM_INPUT_TOKEN) => {
            return Err(format!(
                "the text request must use {CUSTOM_INPUT_TOKEN} as a whole value — it becomes the batch as a JSON array"
            ));
        }
        Value::Array(items) => {
            for item in items {
                fill_input(item, batch, seen)?;
            }
        }
        Value::Object(map) => {
            for value in map.values_mut() {
                fill_input(value, batch, seen)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Materialize the image request from its template: `{{model}}`, `{{image}}`
/// (raw base64) and `{{mime}}` are substituted in place. The body must carry
/// the image token — it is the only destination the artefact image has — and
/// `{{input}}` is rejected, as this call carries no text.
pub(crate) fn image_body(
    template: &str,
    model: &str,
    image_b64: &str,
    mime: &str,
) -> Result<Value, String> {
    if template.contains(CUSTOM_INPUT_TOKEN) {
        return Err(
            "the image request can't use {{input}} — it carries an image, not texts".to_string(),
        );
    }
    let mut body = parse_template(template, "image request")?;
    let seen = substitute_tokens(
        &mut body,
        &[
            (CUSTOM_MODEL_TOKEN, model),
            (CUSTOM_IMAGE_TOKEN, image_b64),
            (CUSTOM_MIME_TOKEN, mime),
        ],
    );
    if !seen.contains(&CUSTOM_IMAGE_TOKEN) {
        return Err(format!(
            "the image request must include {CUSTOM_IMAGE_TOKEN} — the artefact image has nowhere to go"
        ));
    }
    Ok(body)
}

fn parse_template(template: &str, what: &str) -> Result<Value, String> {
    if template.trim().is_empty() {
        return Err(format!(
            "custom embedding provider has no {what} — set it on the provider card"
        ));
    }
    serde_json::from_str(template).map_err(|e| format!("the {what} is not valid JSON: {e}"))
}

/// Read a custom reply in whichever shape the gateway speaks: the OpenAI
/// shape (`data[].embedding`), the Gemini shape (`embeddings[].values`), a
/// bare vector, an array of vectors, or either under an `embedding` key. The
/// count must match `expected`, and no vector may be empty.
pub(crate) fn vectors(v: &Value, expected: usize) -> Result<Vec<Vec<f32>>, String> {
    let data = v.get("data").and_then(Value::as_array);
    let embeddings = v.get("embeddings").and_then(Value::as_array);
    let (out, count) = match (data, embeddings) {
        (Some(items), _) if carries(items, "embedding") => {
            (openai_vectors(v, expected)?, items.len())
        }
        (_, Some(items)) if carries(items, "values") => (gemini_vectors(v)?, items.len()),
        _ => flat_vectors(v)?,
    };
    if count != expected {
        Err(format!(
            "custom embedding reply carried {count} vector(s) for {expected} input(s)"
        ))
    } else if out.iter().any(Vec::is_empty) {
        Err("custom embedding reply carried an empty vector".to_string())
    } else {
        Ok(out)
    }
}

fn carries(items: &[Value], key: &str) -> bool {
    items.iter().any(|item| item.get(key).is_some())
}

/// A bare vector or array of vectors, at the top level or under `embedding`,
/// with its count.
fn flat_vectors(v: &Value) -> Result<(Vec<Vec<f32>>, usize), String> {
    let flat = v.get("embedding").unwrap_or(v);
    let parsed = vector_list(flat).or_else(|| vector(flat).map(|single| vec![single]));
    parsed
        .map(|list| {
            let count = list.len();
            (list, count)
        })
        .ok_or_else(|| {
            format!(
                "custom embedding reply isn't a recognized shape — expected data[].embedding, embeddings[].values or a bare vector; got {}",
                describe(v)
            )
        })
}

/// A non-empty JSON array of numbers.
fn vector(x: &Value) -> Option<Vec<f32>> {
    let items = x.as_array()?;
    if items.is_empty() || !items.iter().all(Value::is_number) {
        return None;
    }
    Some(
        items
            .iter()
            .filter_map(Value::as_f64)
            .map(|f| f as f32)
            .collect(),
    )
}

/// A non-empty JSON array of vectors.
fn vector_list(x: &Value) -> Option<Vec<Vec<f32>>> {
    let items = x.as_array()?;
    if items.is_empty() {
        return None;
    }
    items.iter().map(vector).collect()
}

/// Short, log-safe description of an unrecognized reply: object keys or the
/// first characters of a string (an HTML error page), never a whole body.
fn describe(v: &Value) -> String {
    match v {
        Value::Object(map) if map.is_empty() => "an empty object".to_string(),
        Value::Object(map) => format!(
            "an object with keys {}",
            map.keys()
                .map(|k| format!("'{k}'"))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Array(_) => "an array".to_string(),
        Value::String(s) => {
            let head: String = s.chars().take(80).collect();
            format!("a string: '{head}'")
        }
        Value::Number(n) => format!("the number {n}"),
        Value::Bool(b) => format!("the boolean {b}"),
        Value::Null => "null".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn texts() -> Vec<String> {
        vec!["bronze".to_string(), "cast".to_string()]
    }

    #[test]
    fn text_body_substitutes_the_model_and_the_batch() {
        let template = r#"{ "model": "{{model}}", "input": "{{input}}" }"#;
        let body = text_body(template, "embed-1", &texts()).unwrap();
        assert_eq!(
            body,
            json!({ "model": "embed-1", "input": ["bronze", "cast"] })
        );
    }

    #[test]
    fn text_body_fills_a_nested_input() {
        let template = r#"{ "model": "{{model}}", "body": { "texts": ["{{input}}"] } }"#;
        let body = text_body(template, "embed-1", &texts()).unwrap();
        assert_eq!(
            body,
            json!({ "model": "embed-1", "body": { "texts": [["bronze", "cast"]] } })
        );
    }

    #[test]
    fn text_body_rejects_input_inside_a_longer_string() {
        let template = r#"{ "model": "{{model}}", "input": "texts: {{input}}" }"#;
        let err = text_body(template, "embed-1", &texts()).unwrap_err();
        assert_eq!(
            err,
            "the text request must use {{input}} as a whole value — it becomes the batch as a JSON array"
        );
    }

    #[test]
    fn text_body_rejects_the_image_tokens() {
        let err = text_body(
            r#"{ "input": "{{input}}", "image": "{{image}}" }"#,
            "m",
            &texts(),
        )
        .unwrap_err();
        assert_eq!(
            err,
            "the text request carries texts only — remove the image tokens {{image}} and {{mime}} from it"
        );
        assert!(text_body(
            r#"{ "input": "{{input}}", "type": "{{mime}}" }"#,
            "m",
            &texts()
        )
        .is_err());
    }

    #[test]
    fn text_body_names_a_missing_input_token() {
        let err = text_body(r#"{ "model": "{{model}}" }"#, "m", &texts()).unwrap_err();
        assert_eq!(
            err,
            "the text request must include {{input}} — it carries the batch of texts"
        );
    }

    #[test]
    fn text_body_names_an_empty_or_invalid_template() {
        assert_eq!(
            text_body("  ", "m", &texts()).unwrap_err(),
            "custom embedding provider has no text request — set it on the provider card"
        );
        assert!(text_body("{ not json", "m", &texts())
            .unwrap_err()
            .starts_with("the text request is not valid JSON:"));
    }

    #[test]
    fn image_body_substitutes_model_image_and_mime() {
        let template = r#"{ "model": "{{model}}", "image": "data:{{mime}};base64,{{image}}" }"#;
        let body = image_body(template, "embed-1", "QUJD", "image/png").unwrap();
        assert_eq!(
            body,
            json!({ "model": "embed-1", "image": "data:image/png;base64,QUJD" })
        );
    }

    #[test]
    fn image_body_requires_the_image_token() {
        let err = image_body(r#"{ "model": "{{model}}" }"#, "m", "QUJD", "image/png").unwrap_err();
        assert_eq!(
            err,
            "the image request must include {{image}} — the artefact image has nowhere to go"
        );
    }

    #[test]
    fn image_body_rejects_the_input_token() {
        let err = image_body(
            r#"{ "image": "{{image}}", "input": "{{input}}" }"#,
            "m",
            "QUJD",
            "image/png",
        )
        .unwrap_err();
        assert_eq!(
            err,
            "the image request can't use {{input}} — it carries an image, not texts"
        );
    }

    #[test]
    fn image_body_names_an_invalid_template() {
        assert!(image_body("{", "m", "QUJD", "image/png")
            .unwrap_err()
            .starts_with("the image request is not valid JSON:"));
    }

    #[test]
    fn vectors_reads_the_openai_shape_in_index_order() {
        let reply = json!({ "data": [
            { "index": 1, "embedding": [0.2, 0.2] },
            { "index": 0, "embedding": [0.1, 0.1] }
        ] });
        assert_eq!(
            vectors(&reply, 2).unwrap(),
            vec![vec![0.1, 0.1], vec![0.2, 0.2]]
        );
    }

    #[test]
    fn vectors_reads_the_gemini_shape() {
        let reply = json!({ "embeddings": [{ "values": [0.1] }, { "values": [0.2] }] });
        assert_eq!(vectors(&reply, 2).unwrap(), vec![vec![0.1], vec![0.2]]);
    }

    #[test]
    fn vectors_reads_a_bare_vector_for_one_input() {
        assert_eq!(
            vectors(&json!([0.1, 0.2]), 1).unwrap(),
            vec![vec![0.1, 0.2]]
        );
    }

    #[test]
    fn vectors_reads_an_array_of_vectors() {
        let reply = json!([[0.1], [0.2]]);
        assert_eq!(vectors(&reply, 2).unwrap(), vec![vec![0.1], vec![0.2]]);
    }

    #[test]
    fn vectors_reads_shapes_under_an_embedding_key() {
        assert_eq!(
            vectors(&json!({ "embedding": [0.1, 0.2] }), 1).unwrap(),
            vec![vec![0.1, 0.2]]
        );
        assert_eq!(
            vectors(&json!({ "embedding": [[0.1], [0.2]] }), 2).unwrap(),
            vec![vec![0.1], vec![0.2]]
        );
    }

    #[test]
    fn vectors_rejects_a_count_mismatch() {
        let reply = json!({ "data": [{ "index": 0, "embedding": [0.1] }] });
        assert_eq!(
            vectors(&reply, 2).unwrap_err(),
            "custom embedding reply carried 1 vector(s) for 2 input(s)"
        );
    }

    #[test]
    fn vectors_rejects_an_empty_vector() {
        let reply = json!({ "embeddings": [{ "values": [] }] });
        assert_eq!(
            vectors(&reply, 1).unwrap_err(),
            "custom embedding reply carried an empty vector"
        );
    }

    #[test]
    fn vectors_names_an_unrecognized_shape() {
        let reply = json!({ "usage": { "tokens": 3 }, "model": "x" });
        let err = vectors(&reply, 1).unwrap_err();
        assert!(
            err.starts_with(
                "custom embedding reply isn't a recognized shape — expected data[].embedding, embeddings[].values or a bare vector; got an object with keys "
            ),
            "{err}"
        );
        assert!(err.contains("'model'") && err.contains("'usage'"), "{err}");
        assert!(vectors(&json!("<html>gateway error</html>"), 1)
            .unwrap_err()
            .ends_with("got a string: '<html>gateway error</html>'"));
    }
}
