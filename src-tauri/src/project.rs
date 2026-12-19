use serde::Serialize;
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    Manager, Resource, ResourceId, Window,
};
use tauri_plugin_dialog::DialogExt;

const MAX_CHUNK: usize = 1024 * 1024;

#[derive(Serialize)]
pub struct TabFile {
    name: String,
    rid: ResourceId,
    size: u64,
}

struct TabSource(Mutex<File>);
impl Resource for TabSource {}

struct TabDestination {
    path: PathBuf,
    staging: PathBuf,
    file: Mutex<Option<File>>,
}
impl Resource for TabDestination {}

impl Drop for TabDestination {
    fn drop(&mut self) {
        if let Ok(file) = self.file.get_mut() {
            drop(file.take());
        }
        let _ = fs::remove_file(&self.staging);
    }
}

fn filename(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

#[tauri::command]
pub async fn begin_tab_save(window: Window, name: String) -> Result<Option<TabFile>, String> {
    let Some(file) = window
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("NodesDevil tab", &["zip"])
        .set_title("Save Tab")
        .set_file_name(name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let mut path = file.into_path().map_err(|error| error.to_string())?;
    if path.extension().is_none() {
        path.set_extension("zip");
    }
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
    {
        return Err("Choose a tab file with a .zip extension.".into());
    }
    let staging = path.with_file_name(format!(".nodesdevil-{}.tmp", uuid::Uuid::new_v4()));
    let file = File::create_new(&staging).map_err(|error| error.to_string())?;
    let name = filename(&path);
    let rid = window.resources_table().add(TabDestination {
        path,
        staging,
        file: Mutex::new(Some(file)),
    });
    Ok(Some(TabFile { name, rid, size: 0 }))
}

#[tauri::command]
pub fn write_tab_chunk(window: Window, request: Request<'_>) -> Result<(), String> {
    let rid = request
        .headers()
        .get("x-tab-file")
        .and_then(|header| header.to_str().ok())
        .and_then(|value| value.parse::<ResourceId>().ok())
        .ok_or("Missing tab file ID")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary tab data".into());
    };
    if bytes.len() > MAX_CHUNK {
        return Err("Tab chunk is too large".into());
    }
    let target = window
        .resources_table()
        .get::<TabDestination>(rid)
        .map_err(|error| error.to_string())?;
    let mut file = target.file.lock().unwrap();
    file.as_mut()
        .ok_or("Tab file is closed")?
        .write_all(bytes)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn finish_tab_save(window: Window, rid: ResourceId) -> Result<(), String> {
    let target = window
        .resources_table()
        .take::<TabDestination>(rid)
        .map_err(|error| error.to_string())?;
    let file = target
        .file
        .lock()
        .unwrap()
        .take()
        .ok_or("Tab file is closed")?;
    file.sync_all().map_err(|error| error.to_string())?;
    drop(file);
    fs::rename(&target.staging, &target.path).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn open_tab_file(window: Window) -> Result<Option<TabFile>, String> {
    let Some(file) = window
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("NodesDevil tab or legacy project", &["zip", "txt"])
        .set_title("Import Tab")
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|error| error.to_string())?;
    let name = filename(&path);
    let extension = path.extension();
    if !extension
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip") || ext.eq_ignore_ascii_case("txt"))
    {
        return Err("Choose a .zip or .txt tab file.".into());
    }
    let file = File::open(path).map_err(|error| error.to_string())?;
    let size = file.metadata().map_err(|error| error.to_string())?.len();
    let rid = window.resources_table().add(TabSource(Mutex::new(file)));
    Ok(Some(TabFile { name, rid, size }))
}

#[tauri::command]
pub async fn read_tab_chunk(
    window: Window,
    rid: ResourceId,
    offset: u64,
    length: usize,
) -> Result<Response, String> {
    if length > MAX_CHUNK {
        return Err("Tab chunk is too large".into());
    }
    let source = window
        .resources_table()
        .get::<TabSource>(rid)
        .map_err(|error| error.to_string())?;
    let mut file = source.0.lock().unwrap();
    let mut bytes = vec![0; length];
    file.seek(SeekFrom::Start(offset))
        .and_then(|_| file.read_exact(&mut bytes))
        .map_err(|error| error.to_string())?;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub fn close_tab_file(window: Window, rid: ResourceId) -> Result<(), String> {
    let mut resources = window.resources_table();
    if resources.take::<TabSource>(rid).is_err() {
        resources
            .take::<TabDestination>(rid)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}
