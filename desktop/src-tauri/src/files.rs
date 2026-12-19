use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

use crate::runtime::DesktopRuntime;

const MAX_INDEXED_FILES: usize = 5_000;
const MAX_VISITED_ENTRIES: usize = 10_000;
const MAX_DEPTH: usize = 24;
const MAX_OPEN_BYTES: u64 = 25 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES: usize = 2_000;
const MAX_DROPPED_FILES: usize = 5;
const MAX_DROPPED_TOTAL_BYTES: u64 = 40 * 1024 * 1024;
const MAX_PENDING_DROP_BATCHES: usize = 8;
const MAX_EXPORT_BYTES: usize = 10 * 1024 * 1024;

#[derive(Default)]
pub struct PendingDesktopDrop(Mutex<VecDeque<Vec<PathBuf>>>);

impl PendingDesktopDrop {
    pub fn capture(&self, paths: Vec<PathBuf>) -> Result<(), String> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut batches = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if batches.len() >= MAX_PENDING_DROP_BATCHES {
            return Err(
                "Kuractus is still processing earlier dropped files. Try again in a moment.".into(),
            );
        }
        batches.push_back(paths);
        Ok(())
    }

    fn take(&self) -> Option<Vec<PathBuf>> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .pop_front()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryConnection {
    id: String,
    name: String,
    created_at: u128,
    updated_at: u128,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedFolderFile {
    connection_id: String,
    connection_name: String,
    relative_path: String,
    name: String,
    size: u64,
    last_modified: u128,
    mime_type: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredConnection {
    connection: DirectoryConnection,
    path: PathBuf,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIndex {
    connection_id: String,
    indexed_at: u128,
    truncated: bool,
    files: Vec<IndexedFolderFile>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryIndexSnapshot {
    indexed_at: u128,
    file_count: usize,
    truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryBrowseEntry {
    name: String,
    kind: String,
    relative_path: String,
    size: u64,
    mime_type: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryBrowseSnapshot {
    relative_path: String,
    entries: Vec<DirectoryBrowseEntry>,
    truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFolderFile {
    name: String,
    mime_type: String,
    bytes_base64: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedDesktopDrop {
    name: String,
    mime_type: String,
    bytes_base64: String,
}

fn state_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let path = DesktopRuntime::kuractus_config_dir(app)?.join("folder-access");
    fs::create_dir_all(&path)
        .map_err(|error| format!("Could not prepare folder connection settings: {error}"))?;
    Ok(path)
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let temporary = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;
    fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
    fs::rename(temporary, path).map_err(|error| error.to_string())
}

fn connections_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(state_dir(app)?.join("connections.json"))
}
fn indexes_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(state_dir(app)?.join("indexes.json"))
}

fn load_connections(app: &AppHandle) -> Result<Vec<StoredConnection>, String> {
    match fs::read(connections_file(app)?) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|error| format!("Folder connection data is invalid: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
    }
}

fn load_indexes(app: &AppHandle) -> Result<Vec<StoredIndex>, String> {
    match fs::read(indexes_file(app)?) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|error| format!("Folder index data is invalid: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
    }
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn safe_relative_path(value: &str) -> Result<PathBuf, String> {
    let path = Path::new(value);
    if path.as_os_str().is_empty()
        || value.contains(['\\', ':'])
        || value
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err("Indexed file path is invalid.".into());
    }
    Ok(path.to_path_buf())
}

#[tauri::command]
pub async fn desktop_pick_folder(app: AppHandle) -> Result<Option<DirectoryConnection>, String> {
    let (sender, receiver) = std::sync::mpsc::channel();
    app.dialog().file().pick_folder(move |path| {
        let _ = sender.send(path);
    });
    let picked = tauri::async_runtime::spawn_blocking(move || {
        receiver.recv().map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())??;
    let Some(path) = picked else { return Ok(None) };
    let path = path.into_path().map_err(|error| error.to_string())?;
    let root = path
        .canonicalize()
        .map_err(|error| format!("Could not connect the selected folder: {error}"))?;
    if !root.is_dir() {
        return Err("Choose a folder to connect.".into());
    }
    let mut records = load_connections(&app)?;
    if let Some(record) = records.iter_mut().find(|record| record.path == root) {
        record.connection.updated_at = now_ms();
        let connection = record.connection.clone();
        write_json(&connections_file(&app)?, &records)?;
        return Ok(Some(connection));
    }
    let name = root
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("Folder")
        .to_owned();
    let now = now_ms();
    let connection = DirectoryConnection {
        id: format!("native-{}", Uuid::new_v4()),
        name,
        created_at: now,
        updated_at: now,
    };
    records.push(StoredConnection {
        connection: connection.clone(),
        path: root,
    });
    write_json(&connections_file(&app)?, &records)?;
    Ok(Some(connection))
}

#[tauri::command]
pub async fn desktop_list_folders(app: AppHandle) -> Result<Vec<DirectoryConnection>, String> {
    Ok(load_connections(&app)?
        .into_iter()
        .map(|record| record.connection)
        .collect())
}

#[tauri::command]
pub async fn desktop_remove_folder(connection_id: String, app: AppHandle) -> Result<(), String> {
    let mut connections = load_connections(&app)?;
    let old_len = connections.len();
    connections.retain(|record| record.connection.id != connection_id);
    if old_len == connections.len() {
        return Err("Connected folder was not found.".into());
    }
    let mut indexes = load_indexes(&app)?;
    indexes.retain(|index| index.connection_id != connection_id);
    write_json(&connections_file(&app)?, &connections)?;
    write_json(&indexes_file(&app)?, &indexes)?;
    Ok(())
}

fn is_reparse_or_symlink(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return true;
    };
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return metadata.file_attributes() & 0x400 != 0;
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn is_reparse_metadata(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return metadata.file_attributes() & 0x400 != 0;
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn read_dropped_files(paths: Vec<PathBuf>) -> Result<Vec<OpenedDesktopDrop>, String> {
    if paths.len() > MAX_DROPPED_FILES {
        return Err(format!("Drop at most {MAX_DROPPED_FILES} files at a time."));
    }

    let mut total_bytes = 0u64;
    let mut opened = Vec::with_capacity(paths.len());
    for path in paths {
        if is_reparse_or_symlink(&path) {
            return Err("Kuractus cannot import symbolic links or Windows junctions.".into());
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // Inspect the final path component itself instead of following a
            // symlink/junction if it changes between validation and open.
            options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
        }
        let mut file = options
            .open(&path)
            .map_err(|_| "A dropped file is no longer available.".to_string())?;
        let metadata = file
            .metadata()
            .map_err(|_| "Could not inspect a dropped file.".to_string())?;
        if is_reparse_metadata(&metadata) {
            return Err("Kuractus cannot import symbolic links or Windows junctions.".into());
        }
        if !metadata.is_file() {
            return Err("Drop files only; folders are not imported.".into());
        }
        if metadata.len() > MAX_OPEN_BYTES {
            return Err("Each dropped file must be 25 MB or smaller.".into());
        }
        total_bytes = total_bytes
            .checked_add(metadata.len())
            .ok_or_else(|| "The dropped files exceed the 40 MB total limit.".to_string())?;
        if total_bytes > MAX_DROPPED_TOTAL_BYTES {
            return Err("The dropped files exceed the 40 MB total limit.".into());
        }

        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        file.by_ref()
            .take(MAX_OPEN_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Could not read a dropped file.".to_string())?;
        if bytes.len() as u64 > MAX_OPEN_BYTES {
            return Err("A dropped file grew beyond the 25 MB import limit.".into());
        }
        total_bytes = total_bytes
            .checked_sub(metadata.len())
            .and_then(|value| value.checked_add(bytes.len() as u64))
            .ok_or_else(|| "The dropped files exceed the 40 MB total limit.".to_string())?;
        if total_bytes > MAX_DROPPED_TOTAL_BYTES {
            return Err("The dropped files exceed the 40 MB total limit.".into());
        }

        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("File")
            .to_owned();
        opened.push(OpenedDesktopDrop {
            mime_type: mime_type(&path),
            name,
            bytes_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        });
    }
    Ok(opened)
}

#[tauri::command]
pub async fn desktop_consume_dropped_files(
    pending: State<'_, PendingDesktopDrop>,
) -> Result<Vec<OpenedDesktopDrop>, String> {
    let Some(paths) = pending.take() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || read_dropped_files(paths))
        .await
        .map_err(|_| "Could not process the dropped files.".to_string())?
}

fn mime_type(path: &Path) -> String {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "txt" | "md" | "rst" | "log" => "text/plain",
        "html" | "htm" => "text/html",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "json" => "application/json",
        "csv" => "text/csv",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    }
    .to_owned()
}

fn connection_root(app: &AppHandle, id: &str) -> Result<(DirectoryConnection, PathBuf), String> {
    let record = load_connections(app)?
        .into_iter()
        .find(|record| record.connection.id == id)
        .ok_or_else(|| "Connected folder is unavailable. Reconnect it from Library.".to_string())?;
    let root = record
        .path
        .canonicalize()
        .map_err(|_| "Connected folder is unavailable. Reconnect it from Library.".to_string())?;
    Ok((record.connection, root))
}

fn resolve_connection_directory(root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    if relative_path.is_empty() {
        return Ok(root.to_path_buf());
    }
    let relative = safe_relative_path(relative_path)?;
    let mut candidate = root.to_path_buf();
    for component in relative.components() {
        let Component::Normal(segment) = component else {
            return Err("Connected-folder path is invalid.".into());
        };
        candidate.push(segment);
        if is_reparse_or_symlink(&candidate) {
            return Err("Kuractus cannot browse symbolic links or Windows junctions.".into());
        }
    }
    let canonical = candidate
        .canonicalize()
        .map_err(|_| "This folder is no longer available in the connected folder.".to_string())?;
    if !canonical.starts_with(root) || !canonical.is_dir() {
        return Err("Choose a folder inside the connected folder.".into());
    }
    Ok(canonical)
}

#[tauri::command]
pub async fn desktop_list_folder_entries(
    connection_id: String,
    relative_path: String,
    app: AppHandle,
) -> Result<DirectoryBrowseSnapshot, String> {
    let (connection, root) = connection_root(&app, &connection_id)?;
    let directory = resolve_connection_directory(&root, &relative_path)?;
    let mut entries = Vec::new();
    let mut truncated = false;
    for entry in
        fs::read_dir(&directory).map_err(|_| "Could not read this connected folder.".to_string())?
    {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        if entries.len() >= MAX_DIRECTORY_ENTRIES {
            truncated = true;
            break;
        }
        let path = entry.path();
        if is_reparse_or_symlink(&path) {
            continue;
        }
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) if !is_reparse_metadata(&metadata) => metadata,
            _ => continue,
        };
        let kind = if metadata.is_dir() {
            "directory"
        } else if metadata.is_file() {
            "file"
        } else {
            continue;
        };
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        let relative = if relative_path.is_empty() {
            name.to_owned()
        } else {
            format!("{relative_path}/{name}")
        };
        entries.push(DirectoryBrowseEntry {
            name: name.to_owned(),
            kind: kind.to_owned(),
            relative_path: relative,
            size: metadata.len(),
            mime_type: mime_type(&path),
        });
    }
    entries.sort_by(|left, right| {
        (left.kind != "directory")
            .cmp(&(right.kind != "directory"))
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    let _ = connection;
    Ok(DirectoryBrowseSnapshot {
        relative_path,
        entries,
        truncated,
    })
}

fn enumerate_files(
    connection: &DirectoryConnection,
    root: &Path,
) -> Result<(Vec<IndexedFolderFile>, bool), String> {
    let mut pending = VecDeque::from([(root.to_path_buf(), 0usize)]);
    let mut visited = HashSet::new();
    let mut files = Vec::new();
    let mut entry_count = 0usize;
    let mut truncated = false;
    while let Some((directory, depth)) = pending.pop_front() {
        let canonical = match directory.canonicalize() {
            Ok(path) => path,
            Err(_) => continue,
        };
        if !canonical.starts_with(root) || !visited.insert(canonical.clone()) {
            continue;
        }
        let entries = fs::read_dir(&canonical)
            .map_err(|error| format!("Could not read connected folder: {error}"))?;
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => continue,
            };
            entry_count += 1;
            if entry_count > MAX_VISITED_ENTRIES {
                truncated = true;
                break;
            }
            let path = entry.path();
            if is_reparse_or_symlink(&path) {
                continue;
            }
            let metadata = match fs::metadata(&path) {
                Ok(metadata) => metadata,
                Err(_) => continue,
            };
            if metadata.is_dir() {
                if depth < MAX_DEPTH {
                    pending.push_back((path, depth + 1));
                } else {
                    truncated = true;
                }
                continue;
            }
            if !metadata.is_file() {
                continue;
            }
            if files.len() >= MAX_INDEXED_FILES {
                truncated = true;
                break;
            }
            let canonical_file = match path.canonicalize() {
                Ok(value) if value.starts_with(root) => value,
                _ => continue,
            };
            let relative = canonical_file
                .strip_prefix(root)
                .map_err(|_| "Connected-folder path escaped its root.".to_string())?;
            let relative_path = relative.to_string_lossy().replace('\\', "/");
            let name = canonical_file
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("File")
                .to_owned();
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis())
                .unwrap_or_default();
            files.push(IndexedFolderFile {
                connection_id: connection.id.clone(),
                connection_name: connection.name.clone(),
                relative_path,
                name,
                size: metadata.len(),
                last_modified: modified,
                mime_type: mime_type(&canonical_file),
            });
        }
        if truncated {
            break;
        }
    }
    files.sort_by(|left, right| {
        left.relative_path
            .to_lowercase()
            .cmp(&right.relative_path.to_lowercase())
    });
    Ok((files, truncated))
}

#[tauri::command]
pub async fn desktop_index_folder(
    connection_id: String,
    app: AppHandle,
) -> Result<DirectoryIndexSnapshot, String> {
    let (connection, root) = connection_root(&app, &connection_id)?;
    let (files, truncated) = enumerate_files(&connection, &root)?;
    let indexed_at = now_ms();
    let snapshot = StoredIndex {
        connection_id: connection_id.clone(),
        indexed_at,
        truncated,
        files,
    };
    let mut indexes = load_indexes(&app)?;
    indexes.retain(|index| index.connection_id != connection_id);
    indexes.push(snapshot.clone());
    write_json(&indexes_file(&app)?, &indexes)?;
    Ok(DirectoryIndexSnapshot {
        indexed_at,
        file_count: snapshot.files.len(),
        truncated,
    })
}

#[tauri::command]
pub async fn desktop_get_folder_index_snapshot(
    connection_id: String,
    app: AppHandle,
) -> Result<Option<DirectoryIndexSnapshot>, String> {
    Ok(load_indexes(&app)?
        .into_iter()
        .find(|index| index.connection_id == connection_id)
        .map(|index| DirectoryIndexSnapshot {
            indexed_at: index.indexed_at,
            file_count: index.files.len(),
            truncated: index.truncated,
        }))
}

#[tauri::command]
pub async fn desktop_search_folder_indexes(
    query: String,
    limit: Option<usize>,
    app: AppHandle,
) -> Result<Vec<IndexedFolderFile>, String> {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let maximum = limit.unwrap_or(25).clamp(1, 50);
    let mut matches = Vec::new();
    for index in load_indexes(&app)? {
        for file in index.files {
            let haystack = format!(
                "{} {} {}",
                file.name, file.relative_path, file.connection_name
            )
            .to_lowercase();
            if haystack.contains(&query) {
                matches.push(file);
            }
        }
    }
    matches.truncate(maximum);
    Ok(matches)
}

fn resolve_connection_file(root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    let requested = safe_relative_path(relative_path)?;
    let file_name = requested
        .file_name()
        .ok_or_else(|| "Choose a file inside the connected folder.".to_owned())?;
    let parent = resolve_connection_directory(
        root,
        &requested
            .parent()
            .unwrap_or(Path::new(""))
            .to_string_lossy(),
    )?;
    let candidate = parent.join(file_name);
    if is_reparse_or_symlink(&candidate) {
        return Err(
            "Kuractus cannot read symbolic links or Windows junctions from connected folders."
                .into(),
        );
    }
    let canonical = candidate
        .canonicalize()
        .map_err(|_| "This file is no longer available in the connected folder.".to_string())?;
    if !canonical.starts_with(root) {
        return Err("Connected-folder file escaped its selected root.".into());
    }
    let metadata = fs::metadata(&canonical).map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("Choose a file inside the connected folder.".into());
    }
    Ok(canonical)
}

fn supports_native_file_open(path: &Path) -> bool {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default();
    matches!(
        extension.to_ascii_lowercase().as_str(),
        "txt"
            | "md"
            | "markdown"
            | "pdf"
            | "csv"
            | "json"
            | "rtf"
            | "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "ppt"
            | "pptx"
            | "odt"
            | "ods"
            | "odp"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "bmp"
            | "webp"
            | "tif"
            | "tiff"
    )
}

#[cfg(windows)]
fn open_in_windows(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let mut filename: Vec<u16> = path.as_os_str().encode_wide().collect();
    let prefix: Vec<u16> = r"\\?\".encode_utf16().collect();
    let unc_prefix: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
    if filename.starts_with(&unc_prefix) {
        filename.splice(..unc_prefix.len(), r"\\".encode_utf16());
    } else if filename.starts_with(&prefix) {
        filename.drain(..prefix.len());
    }
    filename.push(0);
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::w!("open"),
            filename.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    } as isize;
    match result {
        33.. => Ok(()),
        31 => Err("No Windows app is associated with this file type. Choose a default app for it in Windows Settings.".into()),
        2 | 3 => Err("This file is no longer available.".into()),
        5 => Err("Windows denied access to this file.".into()),
        code => Err(format!("Windows could not open the file (error {code}).")),
    }
}

#[cfg(windows)]
async fn open_with_windows_shell(app: &AppHandle, path: PathBuf) -> Result<(), String> {
    let (result, mut receiver) = tauri::async_runtime::channel(1);
    app.run_on_main_thread(move || {
        let _ = result.try_send(open_in_windows(&path));
    })
    .map_err(|error| format!("Could not reach the Windows file handler: {error}"))?;
    receiver
        .recv()
        .await
        .ok_or_else(|| "The Windows file handler did not complete.".to_owned())?
}

#[tauri::command]
pub async fn desktop_open_folder_file(
    connection_id: String,
    relative_path: String,
    app: AppHandle,
) -> Result<(), String> {
    let (_, root) = connection_root(&app, &connection_id)?;
    let canonical = resolve_connection_file(&root, &relative_path)?;
    if !supports_native_file_open(&canonical) {
        return Err("Opening this file type in Windows is not supported by Kuractus.".into());
    }
    #[cfg(windows)]
    {
        open_with_windows_shell(&app, canonical).await
    }
    #[cfg(not(windows))]
    {
        Err("Opening connected-folder files in a native app requires Windows.".into())
    }
}

fn checked_library_directory(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if !metadata.is_dir() || is_reparse_metadata(&metadata) {
        return Err("The Library storage directory is invalid.".into());
    }
    Ok(())
}

fn prepare_library_file(root: &Path, file_id: &str, file_name: &str) -> Result<PathBuf, String> {
    let id = Uuid::parse_str(file_id).map_err(|_| "Invalid Library file ID.".to_owned())?;
    let name = safe_relative_path(file_name)?;
    if name.components().count() != 1
        || file_name
            .chars()
            .any(|character| character.is_control() || "<>\"|?*".contains(character))
    {
        return Err("The Library filename is invalid.".into());
    }
    if !supports_native_file_open(&name) {
        return Err("Opening this file type in Windows is not supported by Kuractus.".into());
    }

    let blobs = root.join("library-blobs");
    checked_library_directory(&blobs)?;
    let stored = blobs.join(id.to_string());
    let metadata = fs::symlink_metadata(&stored)
        .map_err(|_| "The stored Library copy is missing.".to_owned())?;
    if !metadata.is_file() || is_reparse_metadata(&metadata) {
        return Err("The stored Library copy is invalid.".into());
    }

    // The durable blobs are named by UUID. Materialize the selected blob with
    // its original extension so Windows can resolve the associated application.
    let cache = root.join("library-open");
    let directory = cache.join(id.to_string());
    for path in [&cache, &directory] {
        match fs::create_dir(path) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error.to_string()),
        }
        checked_library_directory(path)?;
    }
    let destination = directory.join(name);
    if let Ok(metadata) = fs::symlink_metadata(&destination) {
        if !metadata.is_file() || is_reparse_metadata(&metadata) {
            return Err("The Library open path is invalid.".into());
        }
    }
    let temporary = directory.join(format!(".open-{}", Uuid::new_v4()));
    let result = fs::copy(&stored, &temporary).and_then(|_| fs::rename(&temporary, &destination));
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        return Err(format!(
            "Could not prepare the stored Library file: {error}"
        ));
    }
    destination
        .canonicalize()
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn desktop_open_library_file(
    file_id: String,
    file_name: String,
    app: AppHandle,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let root = DesktopRuntime::kuractus_local_data_dir(&app)?;
        let path = tauri::async_runtime::spawn_blocking(move || {
            prepare_library_file(&root, &file_id, &file_name)
        })
        .await
        .map_err(|error| error.to_string())??;
        open_with_windows_shell(&app, path).await
    }
    #[cfg(not(windows))]
    {
        let _ = (file_id, file_name, app);
        Err("Opening Library files in a native app requires Windows.".into())
    }
}

#[tauri::command]
pub async fn desktop_read_folder_file(
    connection_id: String,
    relative_path: String,
    app: AppHandle,
    _runtime: State<'_, DesktopRuntime>,
) -> Result<OpenedFolderFile, String> {
    let (_, root) = connection_root(&app, &connection_id)?;
    let canonical = resolve_connection_file(&root, &relative_path)?;
    let metadata = fs::metadata(&canonical).map_err(|error| error.to_string())?;
    if metadata.len() > MAX_OPEN_BYTES {
        return Err("This file exceeds the 25 MB connected-folder open limit.".into());
    }
    let bytes =
        fs::read(&canonical).map_err(|error| format!("Could not open this file: {error}"))?;
    let name = canonical
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("File")
        .to_owned();
    Ok(OpenedFolderFile {
        mime_type: mime_type(&canonical),
        name,
        bytes_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

fn export_artifact_to_path(target: &Path, content: &str) -> Result<(), String> {
    if content.len() > MAX_EXPORT_BYTES {
        return Err("Artifact content exceeds the 10 MB desktop export limit.".into());
    }
    let raw = target.to_string_lossy();
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err("Choose a valid file path to save this artifact.".into());
    }
    if !target.is_absolute() {
        return Err("Artifact export path must be an absolute file path.".into());
    }
    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.is_dir() {
            return Err("Choose a file name rather than a folder.".into());
        }
        if meta.file_type().is_symlink() {
            return Err("Kuractus cannot overwrite symbolic links.".into());
        }
    }
    if target.file_name().is_none() {
        return Err("Choose a valid file name to save this artifact.".into());
    }
    let parent = target
        .parent()
        .ok_or_else(|| "Selected export path has no parent folder.".to_owned())?;
    if !parent.is_dir() {
        return Err("The selected destination folder does not exist.".into());
    }

    let temporary = parent.join(format!(".kuractus-export-{}.tmp", Uuid::new_v4().simple()));
    let write_result = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Could not write artifact file: {error}"));
    }
    if let Err(error) = fs::rename(&temporary, target) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Could not save artifact file: {error}"));
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_export_artifact(path: String, content: String) -> Result<(), String> {
    let trimmed = path.trim().to_owned();
    if trimmed.is_empty() {
        return Err("Choose a valid file path to save this artifact.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        export_artifact_to_path(Path::new(&trimmed), &content)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{
        read_dropped_files, resolve_connection_directory, safe_relative_path, MAX_DROPPED_FILES,
    };
    use std::fs;
    use std::path::PathBuf;
    use uuid::Uuid;

    #[test]
    fn accepts_nested_indexed_paths() {
        assert_eq!(
            safe_relative_path("papers/2026/report.pdf").unwrap(),
            PathBuf::from("papers/2026/report.pdf")
        );
    }

    #[test]
    fn rejects_empty_traversal_and_absolute_paths() {
        for value in [
            "",
            "../secret.txt",
            "papers/../../secret.txt",
            "C:\\Users\\Minh\\secret.txt",
            "\\\\server\\share\\file.txt",
            "/etc/passwd",
        ] {
            assert!(
                safe_relative_path(value).is_err(),
                "accepted unsafe path {value:?}"
            );
        }
    }

    #[test]
    fn reads_small_explicitly_dropped_files_with_name_and_mime() {
        let path = std::env::temp_dir().join(format!("aura-drop-{}.txt", Uuid::new_v4()));
        let expected_name = path.file_name().unwrap().to_string_lossy().into_owned();
        fs::write(&path, b"hello").unwrap();
        let result = read_dropped_files(vec![path.clone()]).unwrap();
        fs::remove_file(path).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].name, expected_name);
        assert_eq!(result[0].mime_type, "text/plain");
        assert_eq!(result[0].bytes_base64, "aGVsbG8=");
    }

    #[test]
    fn rejects_too_many_dropped_files_before_opening_them() {
        let paths = (0..=MAX_DROPPED_FILES)
            .map(|index| PathBuf::from(format!("missing-{index}.txt")))
            .collect();
        assert!(read_dropped_files(paths)
            .unwrap_err()
            .contains("Drop at most"));
    }

    #[test]
    fn resolves_only_directories_within_the_selected_folder() {
        let root = std::env::temp_dir().join(format!("aura-folder-{}", Uuid::new_v4()));
        fs::create_dir_all(root.join("papers")).unwrap();
        let canonical_root = root.canonicalize().unwrap();
        assert_eq!(
            resolve_connection_directory(&canonical_root, "papers").unwrap(),
            canonical_root.join("papers")
        );
        assert!(resolve_connection_directory(&canonical_root, "../outside").is_err());
        assert!(resolve_connection_directory(&canonical_root, "missing").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_passes_supported_documents_to_the_windows_handler() {
        use super::supports_native_file_open;
        use std::path::Path;

        for name in [
            "notes.TXT",
            "paper.md",
            "report.pdf",
            "letter.docx",
            "work.xlsx",
            "deck.pptx",
        ] {
            assert!(supports_native_file_open(Path::new(name)));
        }
        for name in [
            "report.txt.exe",
            "document.lnk",
            "script.cmd",
            "app.ps1",
            "unknown",
        ] {
            assert!(!supports_native_file_open(Path::new(name)));
        }
    }

    #[test]
    fn prepares_each_native_library_type_from_the_uuid_blob() {
        let root = std::env::temp_dir().join(format!("kuractus-library-open-{}", Uuid::new_v4()));
        let blobs = root.join("library-blobs");
        fs::create_dir_all(&blobs).unwrap();
        for name in [
            "notes.TXT",
            "draft.md",
            "paper.pdf",
            "letter.docx",
            "sheet.xlsx",
            "slides.pptx",
        ] {
            let id = Uuid::new_v4().to_string();
            let blob = blobs.join(&id);
            fs::write(&blob, name.as_bytes()).unwrap();
            let opened = super::prepare_library_file(&root, &id, name).unwrap();
            assert_eq!(opened.file_name().unwrap(), name);
            assert_eq!(fs::read(&opened).unwrap(), name.as_bytes());
            fs::write(&blob, "restored data").unwrap();
            assert_eq!(
                super::prepare_library_file(&root, &id, name).unwrap(),
                opened
            );
            assert_eq!(fs::read(&opened).unwrap(), b"restored data");
        }
        let id = Uuid::new_v4().to_string();
        for name in ["../notes.txt", "a/notes.txt", "script.exe", "\u{0}.txt"] {
            assert!(super::prepare_library_file(&root, &id, name).is_err());
        }
        assert!(super::prepare_library_file(&root, &id, "missing.txt")
            .unwrap_err()
            .contains("missing"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn exports_utf8_artifact_atomically_and_validates_inputs() {
        use std::path::Path;

        let root = std::env::temp_dir().join(format!("kuractus-export-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let target = root.join("Báo cáo & So sánh.md");
        super::export_artifact_to_path(&target, "# Kết quả\n\nNội dung tiếng Việt").unwrap();
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "# Kết quả\n\nNội dung tiếng Việt"
        );

        // Overwriting an existing file leaves no temporary files behind.
        super::export_artifact_to_path(&target, "Updated content").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "Updated content");
        let entries: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["Báo cáo & So sánh.md".to_owned()]);

        assert!(super::export_artifact_to_path(Path::new(""), "x").is_err());
        assert!(super::export_artifact_to_path(Path::new("relative.md"), "x").is_err());
        assert!(super::export_artifact_to_path(&root, "x").is_err());
        let oversized = "a".repeat(super::MAX_EXPORT_BYTES + 1);
        assert!(super::export_artifact_to_path(&target, &oversized)
            .unwrap_err()
            .contains("limit"));
        fs::remove_dir_all(&root).unwrap();
    }
}
