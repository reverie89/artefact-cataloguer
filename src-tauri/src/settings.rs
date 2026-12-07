//! Persistence: a single `settings.json` next to the running binary.
//!
//! All app state that must survive a restart — the settings blob, the
//! dark-mode flag, and the zoom level — is stored together in this one file
//! under the keys the reference app used (`ac_settings`, `ac_darkMode`,
//! `ac_zoom`). No `tauri-plugin-store`, no OS app-data dir, no localStorage.
//! Provider API keys live in a sibling `.env` file — see `secrets`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io::Write;
use std::path::PathBuf;

/// The on-disk shape of the single settings file.
/// `settings` is kept as a raw JSON value so the frontend owns its schema.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct StateBundle {
    /// Same logical key as the reference: the full settings object.
    #[serde(rename = "ac_settings")]
    pub settings: Value,
    /// `"true"` / `"false"` — mirrors the reference's string storage.
    #[serde(rename = "ac_darkMode")]
    pub dark_mode: String,
    /// Stringified float, e.g. `"1.05"`.
    #[serde(rename = "ac_zoom")]
    pub zoom: String,
    /// Stringified px widths of the main screen's Source Record columns
    /// (field-name column, image pane). `default` keeps settings.json files
    /// written before these keys parseable — a hard field would fail
    /// deserialization and boot the app into a full defaults reset.
    #[serde(rename = "ac_sourceLabelW", default = "default_source_label_w")]
    pub source_label_w: String,
    #[serde(rename = "ac_imagePaneW", default = "default_image_pane_w")]
    pub image_pane_w: String,
}

fn default_source_label_w() -> String {
    "130".to_string()
}

fn default_image_pane_w() -> String {
    "210".to_string()
}

/// Resolves the directory the executable lives in.
pub fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(std::env::temp_dir)
}

fn settings_path() -> PathBuf {
    exe_dir().join("settings.json")
}

/// Read the settings file. A missing file → defaults (normal first run). A
/// *present but corrupt* file → back it up beside the binary and boot into
/// defaults, so corruption is surfaced (not silently erased) while the app
/// still always boots into a usable state.
#[tauri::command]
pub fn load_state() -> StateBundle {
    let path = settings_path();
    match fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<StateBundle>(&text) {
            Ok(mut b) => {
                // Reattach API keys from the .env file beside the binary
                // (migrating from the OS keychain or leftover plaintext on
                // first load). Keys are never persisted in settings.json.
                crate::secrets::rehydrate(&mut b.settings);
                b
            }
            Err(e) => {
                // Preserve the user's data for inspection instead of discarding it.
                let backup = path.with_extension(format!("json.corrupt-{}", epoch_timestamp()));
                let _ = fs::write(&backup, &text);
                eprintln!(
                    "[artefact] settings.json failed to parse ({e}); backed up to {} and booting into defaults",
                    backup.display()
                );
                StateBundle::default()
            }
        },
        // NotFound is the normal first run — defaults. Any other read failure
        // (permissions, locked file) still boots into defaults but says so:
        // a settings file that exists yet can't be read is a real problem.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => StateBundle::default(),
        Err(e) => {
            eprintln!("[artefact] settings.json could not be read ({e}); booting into defaults");
            StateBundle::default()
        }
    }
}

/// A best-effort UTC timestamp (epoch seconds) for naming corrupt-settings
/// backups. Uses only `std` so no time crate is pulled in for this edge case.
fn epoch_timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

/// Atomically write the full bundle back to disk (temp file + rename) so a
/// crash mid-write cannot corrupt the settings file.
#[tauri::command]
/// Async so the secret-store round-trip and the fsync'd write run on the async
/// runtime — a sync command would execute them on the main thread and freeze
/// the whole UI for the duration (the debounced saver fires this after every
/// settings change).
pub async fn save_state(mut bundle: StateBundle) -> Result<(), String> {
    let path = settings_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // Move API keys into the `.env` file and scrub them from the JSON so
    // settings.json never holds a key in cleartext. On a store failure the
    // key is left in place (graceful degradation) rather than being dropped.
    crate::secrets::scrub(&mut bundle.settings);
    let text = serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())?;

    let tmp = path.with_extension("json.tmp");
    let mut file = fs::File::create(&tmp).map_err(|e| e.to_string())?;
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);

    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

impl Default for StateBundle {
    fn default() -> Self {
        // The frontend supplies a richer default (`_DEF()`); here we only
        // emit a minimal placeholder so Rust never needs the full schema.
        Self {
            settings: serde_json::json!({}),
            dark_mode: "true".to_string(),
            zoom: "1".to_string(),
            source_label_w: default_source_label_w(),
            image_pane_w: default_image_pane_w(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundle_without_width_keys_parses_with_defaults() {
        // Older settings.json files predate ac_sourceLabelW/ac_imagePaneW; the
        // serde defaults must absorb their absence or load_state would treat
        // the whole file as corrupt and reset every setting.
        let bundle: StateBundle = serde_json::from_str(
            r#"{ "ac_settings": {}, "ac_darkMode": "false", "ac_zoom": "1.2" }"#,
        )
        .unwrap();
        assert_eq!(bundle.source_label_w, "130");
        assert_eq!(bundle.image_pane_w, "210");
        assert_eq!(bundle.zoom, "1.2");
    }

    #[test]
    fn width_keys_round_trip() {
        let bundle = StateBundle {
            settings: serde_json::json!({}),
            dark_mode: "true".to_string(),
            zoom: "1".to_string(),
            source_label_w: "260".to_string(),
            image_pane_w: "352".to_string(),
        };
        let back: StateBundle =
            serde_json::from_str(&serde_json::to_string(&bundle).unwrap()).unwrap();
        assert_eq!(back.source_label_w, "260");
        assert_eq!(back.image_pane_w, "352");
    }
}
