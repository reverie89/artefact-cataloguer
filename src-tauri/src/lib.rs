//! Artefact Cataloguer — Tauri backend. All file paths resolve relative to
//! the running binary (the exe's directory) so settings, secrets and temp
//! images live beside the app. The renderer is untrusted: it reaches the
//! filesystem, secrets, the vector store and all provider HTTP only through
//! the commands registered here.

mod ai;
mod embeddings;
mod images;
mod paths;
mod secrets;
mod settings;
mod update_check;
mod vocab_files;

// `Manager` is only needed for the dev-only devtools call below; keep the
// import so the trait is in scope when that code is compiled in.
#[allow(unused_imports)]
use tauri::Manager;
use tauri_plugin_fs::FsExt;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Wipe any leftover temp images from a previous run before the UI starts.
    if let Err(e) = images::cleanup_temp() {
        eprintln!("[artefact] startup temp cleanup failed: {e}");
    }

    // Rename any pre-rename `vocab_*` LanceDB tables so existing installs
    // match the bare-id table naming. Non-fatal: a skipped rename just means
    // that source re-syncs into a fresh table under the new name.
    if let Err(e) = embeddings::migrate_legacy_table_names(&embeddings::vocab_db_dir()) {
        eprintln!("[artefact] vocab table migration failed: {e}");
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .manage(ai::default_registry())
        .manage(embeddings::default_sync_registry())
        .manage(embeddings::default_enrich_registry())
        .setup(|app| {
            #[cfg(debug_assertions)]
            {
                if let Some(win) = app.get_webview_window("main") {
                    win.open_devtools();
                }
            }

            // Grant the real scratch dir to the asset protocol at runtime. The
            // static `$EXEDIR/tmp/**` scope can miss the canonicalized request
            // path on Windows (the `\\?\` verbatim prefix `canonicalize` adds),
            // which makes extracted images 403 in the webview. Adding the
            // resolved directory directly sidesteps that mismatch in dev and
            // packaged builds alike.
            let scratch = images::temp_app_dir();
            if let Err(e) = std::fs::create_dir_all(&scratch) {
                eprintln!("[artefact] scratch dir creation failed: {e}");
            }
            if let Err(e) = app.asset_protocol_scope().allow_directory(&scratch, true) {
                // Without this grant every extracted image 403s in the webview.
                eprintln!("[artefact] asset-protocol scope grant failed: {e}");
            }

            // The export embeds images via fs read_file, whose static
            // `$EXEDIR/tmp/**` scope rejects the same scratch paths the asset
            // protocol accepts ("forbidden path"). Grant the resolved
            // directory at runtime — the same mechanism the save dialog uses
            // to admit user-chosen targets. `scratch` was just created, so
            // canonicalize gives the shape the scope matcher compares against.
            let resolved = std::fs::canonicalize(&scratch).unwrap_or(scratch);
            if let Err(e) = app.fs_scope().allow_directory(&resolved, true) {
                // Without this grant image embedding into exports fails.
                eprintln!("[artefact] fs scope grant failed: {e}");
            }

            // In release builds `app` is otherwise unused.
            let _ = &app;
            Ok(())
        })
        .on_window_event(|window, event| {
            // App quit: tear down the temp image directory beside the exe.
            if let tauri::WindowEvent::Destroyed = event {
                if let Err(e) = images::cleanup_temp() {
                    eprintln!("[artefact] quit temp cleanup failed: {e}");
                }
                // Touch `window` so the parameter isn't flagged unused in
                // configurations where the match arm does nothing else.
                let _ = window.label();
            }
        })
        .invoke_handler(tauri::generate_handler![
            settings::load_state,
            settings::save_state,
            images::extract_images,
            ai::catalogue_artefact,
            ai::cancel_catalogue,
            ai::build_artefact_analysis_prompt_preview,
            ai::build_partition_prompt_preview,
            ai::test_connection,
            embeddings::test_embedding_connection,
            embeddings::sync_vocab_source,
            embeddings::vocab_missing_tables,
            embeddings::cancel_vocab_sync,
            embeddings::flush_vocab_source,
            embeddings::flush_all_vocab,
            embeddings::search_vocab_terms,
            embeddings::enrich_vocab_file,
            embeddings::cancel_vocab_enrich,
            vocab_files::stage_vocab_file,
            vocab_files::remove_vocab_file,
            vocab_files::read_vocab_file,
            vocab_files::write_vocab_file_csv,
            vocab_files::write_vocab_file_xlsx,
            vocab_files::delete_vocab_source,
            update_check::check_for_update,
            update_check::open_releases_page,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Artefact Cataloguer");
}
