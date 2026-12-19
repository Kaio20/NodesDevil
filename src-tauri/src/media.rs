use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

const MAX_CHUNK: usize = 1024 * 1024;

pub struct Library {
    root: PathBuf,
    import_lock: Mutex<()>,
    preparation: Mutex<Option<Preparation>>,
}

struct Preparation {
    key: String,
    cancelled: bool,
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Encoder {
    Nvenc,
    Cpu,
}

fn extension_allowed(ext: &str) -> bool {
    matches!(
        ext,
        "mp4"
            | "m4v"
            | "mov"
            | "webm"
            | "mkv"
            | "avi"
            | "ogv"
            | "mpg"
            | "mpeg"
            | "wmv"
            | "ts"
            | "m2ts"
            | "mts"
            | "3gp"
            | "flv"
            | "vob"
            | "mxf"
            | "png"
            | "apng"
            | "jpeg"
            | "jpg"
            | "gif"
            | "webp"
            | "svg"
            | "avif"
            | "bmp"
            | "ico"
            | "tif"
            | "tiff"
            | "heic"
            | "heif"
            | "jxl"
            | "bin"
    )
}

fn check_key(key: &str) -> Result<(), String> {
    let valid = key.split_once('.').is_some_and(|(id, ext)| {
        Uuid::parse_str(id).is_ok_and(|value| value.to_string() == id) && extension_allowed(ext)
    });
    if valid {
        Ok(())
    } else {
        Err("Invalid media ID".into())
    }
}

impl Library {
    pub fn open(root: PathBuf) -> io::Result<Self> {
        for dir in ["library", "staging", "prepared"] {
            fs::create_dir_all(root.join(dir))?;
        }
        Ok(Self {
            root,
            import_lock: Mutex::new(()),
            preparation: Mutex::new(None),
        })
    }

    fn staging(&self, key: &str) -> PathBuf {
        self.root.join("staging").join(key)
    }
    fn original(&self, key: &str) -> PathBuf {
        self.root.join("library").join(key)
    }
    fn prepared(&self, key: &str) -> PathBuf {
        self.root.join("prepared").join(format!("{key}.mp4"))
    }

    fn begin(&self, extension: &str) -> io::Result<String> {
        let extension = if extension_allowed(extension) {
            extension
        } else {
            "bin"
        };
        let key = format!("{}.{}", Uuid::new_v4(), extension);
        File::create_new(self.staging(&key))?;
        Ok(key)
    }

    fn append(&self, key: &str, offset: u64, bytes: &[u8]) -> io::Result<()> {
        let _lock = self.import_lock.lock().unwrap();
        let mut file = OpenOptions::new().append(true).open(self.staging(key))?;
        if bytes.is_empty() || bytes.len() > MAX_CHUNK || file.metadata()?.len() != offset {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid media chunk",
            ));
        }
        file.write_all(bytes)
    }

    fn finish(&self, key: &str, size: u64) -> io::Result<()> {
        let _lock = self.import_lock.lock().unwrap();
        let staging = self.staging(key);
        if size == 0 || fs::metadata(&staging)?.len() != size {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Incomplete media file",
            ));
        }
        OpenOptions::new().write(true).open(&staging)?.sync_all()?;
        fs::rename(staging, self.original(key))
    }

    fn prepare(&self, key: &str) -> Result<Option<Encoder>, String> {
        let input = self.original(key);
        if !input.is_file() {
            return Err("Media file is missing".into());
        }
        if self.prepared(key).is_file() {
            return Ok(None);
        }
        {
            let mut active = self.preparation.lock().unwrap();
            if active.is_some() {
                return Err("A clip is already being prepared".into());
            }
            *active = Some(Preparation {
                key: key.into(),
                cancelled: false,
            });
        }
        let staging = self.staging(&format!("prepare-{}.mp4", Uuid::new_v4()));
        let outcome = self.encode_clip(key, &input, &staging);
        let _ = fs::remove_file(staging);
        *self.preparation.lock().unwrap() = None;
        outcome
    }

    fn encode_clip(
        &self,
        key: &str,
        input: &Path,
        staging: &Path,
    ) -> Result<Option<Encoder>, String> {
        let encoders: &[Encoder] =
            if std::env::var("NODESDEVIL_VIDEO_ENCODER").as_deref() == Ok("cpu") {
                &[Encoder::Cpu]
            } else {
                &[Encoder::Nvenc, Encoder::Cpu]
            };
        for &encoder in encoders {
            if self.transcode(input, staging, encoder)? {
                fs::rename(staging, self.prepared(key)).map_err(|error| error.to_string())?;
                return Ok(Some(encoder));
            }
            if let Err(error) = fs::remove_file(staging) {
                if error.kind() != io::ErrorKind::NotFound {
                    return Err(error.to_string());
                }
            }
        }
        Err("FFmpeg could not prepare this clip".into())
    }

    pub fn cancel_active(&self) {
        if let Some(active) = self.preparation.lock().unwrap().as_mut() {
            active.cancelled = true;
        }
    }

    fn transcode(&self, input: &Path, staging: &Path, encoder: Encoder) -> Result<bool, String> {
        if self.preparation_cancelled() {
            return Err("Preparation cancelled".into());
        }
        let mut command = Command::new(ffmpeg_executable());
        let encoder_args: &[&str] = match encoder {
            Encoder::Nvenc => &[
                "-c:v",
                "h264_nvenc",
                "-preset",
                "p4",
                "-tune",
                "ll",
                "-rc",
                "constqp",
                "-qp",
                "20",
            ],
            Encoder::Cpu => &[
                "-c:v", "libx264", "-threads", "1", "-preset", "veryfast", "-crf", "20",
            ],
        };
        command
            .args([
                "-hide_banner",
                "-nostdin",
                "-v",
                "error",
                "-filter_threads",
                "1",
                "-threads",
                "1",
                "-protocol_whitelist",
                "file",
                "-format_whitelist",
                "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,ogg,mpeg,mpegts,asf,flv,mxf",
                "-i",
            ])
            .arg(input)
            .args(["-map", "0:v:0", "-map", "0:a:0?"])
            .args(encoder_args)
            .args([
                "-g",
                "1",
                "-pix_fmt",
                "yuv420p",
                "-vf",
                "pad=ceil(iw/2)*2:ceil(ih/2)*2",
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
            ])
            .arg(staging)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
            command.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }
        let mut child = command.spawn().map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                "Clip preparation requires FFmpeg on PATH, or NODESDEVIL_FFMPEG.".into()
            } else {
                error.to_string()
            }
        })?;
        loop {
            if self.preparation_cancelled() {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Preparation cancelled".into());
            }
            match child.try_wait() {
                Ok(Some(status)) => return Ok(status.success()),
                Ok(None) => std::thread::sleep(Duration::from_millis(80)),
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(error.to_string());
                }
            }
        }
    }

    fn preparation_cancelled(&self) -> bool {
        self.preparation
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|job| job.cancelled)
    }
}

fn ffmpeg_executable() -> std::ffi::OsString {
    if let Some(executable) = std::env::var_os("NODESDEVIL_FFMPEG") {
        return executable;
    }
    #[cfg(target_os = "macos")]
    for executable in ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"] {
        if Path::new(executable).is_file() {
            return executable.into();
        }
    }
    "ffmpeg".into()
}

#[derive(serde::Serialize)]
pub struct LibraryInfo {
    root: PathBuf,
    prepared: Vec<String>,
}

#[tauri::command]
pub fn media_library(library: State<'_, Library>) -> Result<LibraryInfo, String> {
    let entries = fs::read_dir(library.root.join("prepared")).map_err(|error| error.to_string())?;
    let prepared = entries
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter_map(|name| {
            name.strip_suffix(".mp4")
                .filter(|key| check_key(key).is_ok())
                .map(str::to_owned)
        })
        .collect();
    Ok(LibraryInfo {
        root: library.root.clone(),
        prepared,
    })
}

#[tauri::command]
pub fn begin_media_import(
    library: State<'_, Library>,
    extension: String,
) -> Result<String, String> {
    library.begin(&extension).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn write_media_chunk(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let key = request
        .headers()
        .get("x-media-key")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing media ID")?
        .to_owned();
    check_key(&key)?;
    let offset = request
        .headers()
        .get("x-media-offset")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or("Invalid media offset")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected a binary media chunk".into());
    };
    if bytes.len() > MAX_CHUNK {
        return Err("Media chunk is too large".into());
    }
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Library>().append(&key, offset, &bytes)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn finish_media_import(app: AppHandle, key: String, size: u64) -> Result<(), String> {
    check_key(&key)?;
    tauri::async_runtime::spawn_blocking(move || app.state::<Library>().finish(&key, size))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn cancel_media_import(library: State<'_, Library>, key: String) -> Result<(), String> {
    check_key(&key)?;
    let _lock = library.import_lock.lock().unwrap();
    match fs::remove_file(library.staging(&key)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn prepare_media(app: AppHandle, key: String) -> Result<Option<Encoder>, String> {
    check_key(&key)?;
    tauri::async_runtime::spawn_blocking(move || app.state::<Library>().prepare(&key))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn cancel_media_preparation(library: State<'_, Library>, key: String) {
    if let Some(active) = library.preparation.lock().unwrap().as_mut() {
        if active.key == key {
            active.cancelled = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_only_name_managed_files() {
        let key = format!("{}.mp4", Uuid::new_v4());
        assert!(check_key(&key).is_ok());
        for invalid in ["../clip.mp4", "C:\\clip.mp4", "clip.mp4", "a.mp4/..", ".."] {
            assert!(check_key(invalid).is_err());
        }
    }

    #[test]
    fn partial_import_never_appears_in_library() {
        let root = std::env::temp_dir().join(format!("nodesdevil-test-{}", Uuid::new_v4()));
        let library = Library::open(root.clone()).unwrap();
        let key = library.begin("mp4").unwrap();
        library.append(&key, 0, &[1, 2]).unwrap();
        assert!(library.append(&key, 0, &[3]).is_err());
        assert!(library.finish(&key, 4).is_err());
        assert!(!library.original(&key).exists());
        library.append(&key, 2, &[3, 4]).unwrap();
        library.finish(&key, 4).unwrap();
        assert_eq!(fs::read(library.original(&key)).unwrap(), vec![1, 2, 3, 4]);
        assert!(!library.staging(&key).exists());
        fs::remove_file(library.original(&key)).unwrap();
        for dir in ["library", "prepared", "staging"] {
            fs::remove_dir(root.join(dir)).unwrap();
        }
        fs::remove_dir(root).unwrap();
    }
}
