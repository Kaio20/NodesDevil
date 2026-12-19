#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod media;
mod project;
#[cfg(windows)]
mod output;

use std::path::PathBuf;
use tauri::{Manager, WebviewWindowBuilder};

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let root = std::env::var_os("NODESDEVIL_DATA_DIR")
                .map(PathBuf::from)
                .unwrap_or(app.path().app_local_data_dir()?);
            let root = if root.is_absolute() {
                root
            } else {
                std::env::current_dir()?.join(root)
            };
            let library = media::Library::open(root.clone())?;
            for directory in ["library", "prepared"] {
                app.asset_protocol_scope()
                    .allow_directory(root.join(directory), false)?;
            }
            app.manage(library);
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .ok_or("Missing main window configuration")?;
            let main = WebviewWindowBuilder::from_config(app, config)?;
            #[cfg(windows)]
            let main = {
                let handle = app.handle().clone();
                main.on_new_window(move |url, features| output::open(&handle, url, features))
            };
            main.build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<media::Library>().cancel_active();
                #[cfg(windows)]
                if let Some(output) = window.get_webview_window(output::LABEL) {
                    let _ = output.destroy();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            project::save_project,
            project::open_project,
            media::media_library,
            media::begin_media_import,
            media::write_media_chunk,
            media::finish_media_import,
            media::cancel_media_import,
            media::prepare_media,
            media::cancel_media_preparation,
        ])
        .run(tauri::generate_context!())
        .expect("could not start NodesDevil");
}
