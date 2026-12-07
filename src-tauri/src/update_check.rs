//! Update check against the project's GitHub releases. One command answers
//! "is there a newer release than the running build", the other opens the
//! releases page in the user's browser — both so the renderer never touches
//! the network or a shell itself. The URLs are compile-time constants: the
//! renderer supplies nothing.

use serde_json::Value;
use tauri::{AppHandle, Runtime};

/// GitHub API endpoint for the latest published release.
const RELEASES_API_URL: &str =
    "https://api.github.com/repos/reverie89/artefact-cataloguer/releases/latest";

/// Releases page opened in the user's browser when the badge is clicked.
const RELEASES_PAGE_URL: &str = "https://github.com/reverie89/artefact-cataloguer/releases";

/// One-shot request budget; the check runs at startup and must not hold a
/// connection open like the chat-completions calls do.
const CHECK_TIMEOUT_SECS: u64 = 15;

/// True when `latest` is strictly newer than `current`. Both are plain
/// three-part versions; a leading `v` (GitHub tag convention) is allowed and
/// any unparseable input yields false, so a malformed tag never flags an
/// update.
fn is_newer(latest: &str, current: &str) -> bool {
    let parse = |s: &str| -> Option<semver::Version> {
        semver::Version::parse(s.trim().trim_start_matches('v')).ok()
    };
    match (parse(latest), parse(current)) {
        (Some(l), Some(c)) => l > c,
        _ => false,
    }
}

/// Compare the installed bundle version against the latest GitHub release's
/// tag. `Ok(Some(latest))` only when strictly newer; a missing release (404)
/// or any non-success status is `Ok(None)` — "no update known" is not an
/// error. Network failures are `Err` and the frontend silences them.
#[tauri::command]
pub async fn check_for_update<R: Runtime>(app: AppHandle<R>) -> Result<Option<String>, String> {
    let current = app.package_info().version.to_string();
    let client = crate::ai::shared_client()?;
    let resp = client
        .get(RELEASES_API_URL)
        .timeout(std::time::Duration::from_secs(CHECK_TIMEOUT_SECS))
        .send()
        .await
        .map_err(|e| format!("update check request failed: {e}"))?;
    if !resp.status().is_success() {
        return Ok(None);
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("update check response was not JSON: {e}"))?;
    let tag = body
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if is_newer(tag, &current) {
        Ok(Some(tag.trim().trim_start_matches('v').to_string()))
    } else {
        Ok(None)
    }
}

/// Open the releases page in the user's default browser via the opener
/// plugin. The URL is the fixed constant above; nothing renderer-supplied.
#[tauri::command]
pub async fn open_releases_page() -> Result<(), String> {
    tauri_plugin_opener::open_url(RELEASES_PAGE_URL, None::<&str>).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::is_newer;

    #[test]
    fn newer_tag_flags() {
        assert!(is_newer("v1.6.0", "1.5.0"));
        assert!(is_newer("1.5.1", "1.5.0"));
        assert!(is_newer("v2.0.0", "1.9.9"));
    }

    #[test]
    fn equal_or_older_does_not_flag() {
        assert!(!is_newer("v1.5.0", "1.5.0"));
        assert!(!is_newer("1.4.9", "1.5.0"));
    }

    #[test]
    fn unparseable_input_never_flags() {
        assert!(!is_newer("", "1.5.0"));
        assert!(!is_newer("not-a-version", "1.5.0"));
        assert!(!is_newer("v1.6", "1.5.0"));
        assert!(!is_newer("v1.6.0", ""));
    }

    #[test]
    fn v_prefix_is_stripped_on_both_sides() {
        assert!(is_newer("v1.6.0", "v1.5.0"));
    }
}
