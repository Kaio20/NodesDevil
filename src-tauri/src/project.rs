use serde::Serialize;
use std::{
    fs,
    io::{self, Write},
    path::Path,
};
use tauri::Window;
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder};

#[derive(Serialize)]
pub struct ProjectFile {
    name: String,
    text: String,
}

fn project_dialog(window: &Window) -> FileDialogBuilder<tauri::Wry> {
    window
        .dialog()
        .file()
        .set_parent(window)
        .add_filter("NodesDevil project", &["txt"])
}

fn project_filename(path: &Path) -> Result<String, String> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"))
    {
        return Err("Choose a project file with a .txt extension.".into());
    }
    Ok(path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned())
}

fn write_project(path: &Path, text: &str) -> io::Result<()> {
    let staging = path.with_file_name(format!(".nodesdevil-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = fs::File::create_new(&staging)?;
    let written = file
        .write_all(text.as_bytes())
        .and_then(|_| file.sync_all());
    drop(file);
    let result = written.and_then(|_| fs::rename(&staging, path));
    if result.is_err() {
        let _ = fs::remove_file(staging);
    }
    result
}

#[tauri::command]
pub async fn save_project(
    window: Window,
    name: String,
    text: String,
) -> Result<Option<String>, String> {
    let Some(file) = project_dialog(&window)
        .set_title("Save Project")
        .set_file_name(name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|error| error.to_string())?;
    let name = project_filename(&path)?;
    write_project(&path, &text).map_err(|error| error.to_string())?;
    Ok(Some(name))
}

#[tauri::command]
pub async fn open_project(window: Window) -> Result<Option<ProjectFile>, String> {
    let Some(file) = project_dialog(&window)
        .set_title("Load Project")
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|error| error.to_string())?;
    let name = project_filename(&path)?;
    let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
    Ok(Some(ProjectFile { name, text }))
}
