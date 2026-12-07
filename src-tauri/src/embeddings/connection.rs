//! The embedding provider's connection test: one command that lists the
//! provider's advertised models and, once a model is selected, proves it with
//! a real embed call. [`check_connection`] only gathers (network); the pure
//! [`conclude_test`] turns those probes into the result, so every outcome is
//! unit-tested without a provider.

use std::time::Duration;

use serde::Serialize;

use crate::ai::{
    embeddings_root, fetch_advertised_embedding_models, shared_client, validated_base_url,
};

use super::provider::{embed_texts, EmbeddingApiFormat, EmbeddingProvider};

/// Result of a connection test. The model list is returned on every reachable
/// outcome — including a failed model check — so the picker is refreshed from
/// it; an empty `models` means no listing was available, never "no models".
#[derive(Debug, Serialize)]
pub struct EmbeddingConnectionTest {
    pub models: Vec<String>,
    /// Advertised ids that accept image input — `None` when the catalog
    /// carries no input-modality metadata (Gemini, plain OpenAI), so image
    /// capability is unknown rather than absent. The frontend filters the
    /// model dropdown to this subset and warns on text-only picks.
    #[serde(default)]
    pub image_input: Option<Vec<String>>,
    /// Why the selected model failed its check although the provider was
    /// reached. The list is still returned so another model can be picked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Ping the embedding provider: list advertised models (best-effort — some
/// gateways don't expose this) and, once a model has been picked, perform one
/// real embed call, which is both the genuine connectivity check and proof the
/// reply is a real embedding. Two-phase so the UI can bootstrap the model
/// dropdown from a first call with no model selected: called with an empty
/// `model`, this only lists models (mirrors `ai::test_connection`); called
/// again once the user has picked one, it also validates that model via a
/// real embed call. Custom providers are refused up front — their gateway has
/// no listing and the model is user-typed, so the UI never offers the test.
/// Exposed through the `test_embedding_connection` command.
pub(crate) async fn check_connection(
    provider: EmbeddingProvider,
) -> Result<EmbeddingConnectionTest, String> {
    if provider.api_format == EmbeddingApiFormat::Custom {
        return Err(
            "custom providers have no model listing — the base URL is the full request URL"
                .to_string(),
        );
    }
    let base = validated_base_url(&provider.base_url, "embedding base URL")?;
    let client = shared_client()?;
    let gemini = provider.api_format == EmbeddingApiFormat::Gemini;
    // Gemini's base is the host root; OpenAI-shaped bases point at the
    // embeddings endpoint, whose sibling /models not every gateway serves —
    // when that listing fails or comes back empty, fall back to the API
    // root's /models (still embedding-filtered).
    let (models_url, fallback_url): (String, Option<String>) = if gemini {
        (format!("{base}/v1beta/models"), None)
    } else {
        (
            format!("{base}/models"),
            embeddings_root(&base).map(|root| format!("{root}/models")),
        )
    };
    let auth: Vec<(String, String)> = if gemini {
        vec![("x-goog-api-key".to_string(), provider.api_key.clone())]
    } else {
        vec![(
            "Authorization".to_string(),
            format!("Bearer {}", provider.api_key),
        )]
    };
    let mut models = Vec::new();
    let mut image_input: Option<Vec<String>> = None;
    let mut list_error: Option<String> = None;
    // Best-effort listing: a failure here is only fatal when no model is
    // configured yet (see `conclude_test`) — with a model selected, the real
    // embed call that follows is the connectivity signal.
    match fetch_advertised_embedding_models(
        client,
        &models_url,
        &auth,
        gemini,
        Duration::from_secs(20),
    )
    .await
    {
        Ok((m, img)) => {
            models = m;
            image_input = img;
        }
        Err(e) => list_error = Some(e),
    }
    if let Some(url) = fallback_url {
        if list_error.is_some() || models.is_empty() {
            if let Ok((m, img)) = fetch_advertised_embedding_models(
                client,
                &url,
                &auth,
                false,
                Duration::from_secs(20),
            )
            .await
            {
                if !m.is_empty() {
                    models = m;
                    image_input = img;
                    list_error = None;
                }
            }
        }
    }
    let model = provider.model.trim();
    let check = if model.is_empty() {
        None
    } else {
        Some(
            embed_texts(&provider, &["connection test".to_string()])
                .await
                .map(|vectors| vectors.first().map(|v| v.len()).unwrap_or(0)),
        )
    };
    conclude_test(model, models, image_input, list_error, check)
}

/// Turn the two probes of a connection test into its result. `check` is the
/// outcome of the real embed call made with the selected model — `None` when
/// no model was selected, `Ok(dimensions)` when it returned a vector. Only
/// "no model selected and the listing failed" fails the command: with no model
/// the listing is the sole connectivity signal, so nothing can mask its
/// failure. Every other outcome is a success carrying the list; a failed model
/// check rides along as `error`, since the provider itself was reached and the
/// refreshed list is exactly what lets the user pick a working model.
pub(crate) fn conclude_test(
    model: &str,
    models: Vec<String>,
    image_input: Option<Vec<String>>,
    list_error: Option<String>,
    check: Option<Result<usize, String>>,
) -> Result<EmbeddingConnectionTest, String> {
    let Some(check) = check else {
        if let Some(err) = list_error {
            return Err(err);
        }
        return Ok(EmbeddingConnectionTest {
            models,
            image_input,
            error: None,
        });
    };
    let error = match check {
        Ok(0) => Some("embedding call returned no vector".to_string()),
        Ok(_) => None,
        // A selected model the provider doesn't advertise is almost always a
        // stale pick; when the list can adjudicate, say so instead of
        // surfacing the raw gateway error.
        Err(e) => Some(
            if !models.is_empty() && !models.iter().any(|m| m == model) {
                format!(
                "model '{model}' isn't in this provider's model list — pick one from the dropdown"
            )
            } else {
                e
            },
        ),
    };
    Ok(EmbeddingConnectionTest {
        models,
        image_input,
        error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed() -> (Vec<String>, Option<Vec<String>>) {
        (
            vec!["embed-a".to_string()],
            Some(vec!["embed-a".to_string()]),
        )
    }

    #[test]
    fn no_model_applies_the_listing() {
        let (models, image_input) = listed();
        let res = conclude_test("", models, image_input.clone(), None, None).unwrap();
        assert_eq!(res.models, vec!["embed-a"]);
        assert_eq!(res.image_input, image_input);
        assert_eq!(res.error, None);
    }

    #[test]
    fn no_model_and_a_failed_listing_is_an_error() {
        // With no model the listing is the only connectivity signal.
        let err = conclude_test("", Vec::new(), None, Some("HTTP 401: bad key".into()), None)
            .unwrap_err();
        assert_eq!(err, "HTTP 401: bad key");
    }

    #[test]
    fn a_passing_model_check_returns_the_list() {
        let (models, image_input) = listed();
        let res = conclude_test("embed-a", models, image_input, None, Some(Ok(2048))).unwrap();
        assert_eq!(res.error, None);
        assert_eq!(res.models, vec!["embed-a"]);
    }

    #[test]
    fn a_failed_model_check_still_returns_the_list() {
        // The provider was reached and listed its models; only the selected
        // model failed, so the list must still reach the picker.
        let (models, image_input) = listed();
        let res = conclude_test(
            "embed-a",
            models,
            image_input,
            None,
            Some(Err("HTTP 404: no endpoints".into())),
        )
        .unwrap();
        assert_eq!(res.error.as_deref(), Some("HTTP 404: no endpoints"));
        assert_eq!(res.models, vec!["embed-a"]);
    }

    #[test]
    fn a_stale_pick_is_named_and_the_list_returned() {
        let (models, image_input) = listed();
        let res = conclude_test(
            "gone-model",
            models,
            image_input,
            None,
            Some(Err("HTTP 404: unknown model".into())),
        )
        .unwrap();
        assert_eq!(
            res.error.as_deref(),
            Some("model 'gone-model' isn't in this provider's model list — pick one from the dropdown")
        );
        assert_eq!(res.models, vec!["embed-a"]);
    }

    #[test]
    fn a_failed_check_without_a_listing_still_succeeds_with_the_error() {
        // Nothing was listed, so there is no list to adjudicate the pick.
        let res = conclude_test(
            "embed-a",
            Vec::new(),
            None,
            None,
            Some(Err("HTTP 500".into())),
        )
        .unwrap();
        assert_eq!(res.error.as_deref(), Some("HTTP 500"));
        assert!(res.models.is_empty());
    }

    #[test]
    fn an_empty_vector_fails_the_check() {
        let (models, image_input) = listed();
        let res = conclude_test("embed-a", models, image_input, None, Some(Ok(0))).unwrap();
        assert_eq!(
            res.error.as_deref(),
            Some("embedding call returned no vector")
        );
        assert_eq!(res.models, vec!["embed-a"]);
    }
}
