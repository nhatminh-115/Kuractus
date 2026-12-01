use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

// Tauri already installs these resources into the local Kuractus directory.
const BUNDLED_LOCAL_PATHS: &[&str] = &["runtime/compose.yaml", "embedding"];

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct StorageMigrationReport {
    #[serde(default)]
    pub application_version: String,
    pub status: String,
    pub copied_files: usize,
    pub verified_files: usize,
    pub skipped_objects: Vec<String>,
}

pub fn migrate_legacy_storage(
    legacy_local: &Path,
    kuractus_local: &Path,
    legacy_config: &Path,
    kuractus_config: &Path,
) -> Result<StorageMigrationReport, String> {
    let marker = kuractus_local.join("aura-to-kuractus-migration.json");
    if let Ok(bytes) = fs::read(&marker) {
        if let Ok(mut report) = serde_json::from_slice::<StorageMigrationReport>(&bytes) {
            if report.status == "complete" {
                if report.application_version != env!("CARGO_PKG_VERSION") {
                    report.application_version = env!("CARGO_PKG_VERSION").into();
                    write_report(&marker, &report)?;
                }
                return Ok(report);
            }
        }
    }

    let mut report = StorageMigrationReport {
        application_version: env!("CARGO_PKG_VERSION").into(),
        status: "in_progress".into(),
        ..StorageMigrationReport::default()
    };
    write_report(&marker, &report)?;
    copy_tree(
        legacy_local,
        kuractus_local,
        Path::new(""),
        BUNDLED_LOCAL_PATHS,
        &mut report,
    )?;
    copy_tree(
        legacy_config,
        kuractus_config,
        Path::new(""),
        &[],
        &mut report,
    )?;
    report.status = "complete".into();
    write_report(&marker, &report)?;
    Ok(report)
}

fn copy_tree(
    source: &Path,
    destination: &Path,
    relative_dir: &Path,
    excluded_paths: &[&str],
    report: &mut StorageMigrationReport,
) -> Result<(), String> {
    if !source.exists() {
        return Ok(());
    }
    let metadata = fs::symlink_metadata(source).map_err(|error| {
        format!(
            "Could not inspect legacy data folder {}: {error}",
            source.display()
        )
    })?;
    if metadata.file_type().is_symlink() {
        report.skipped_objects.push(source.display().to_string());
        return Ok(());
    }
    if !metadata.is_dir() {
        return Err(format!(
            "Legacy data location is not a directory: {}",
            source.display()
        ));
    }
    fs::create_dir_all(destination).map_err(|error| {
        format!(
            "Could not prepare Kuractus data folder {}: {error}",
            destination.display()
        )
    })?;

    let mut entries = fs::read_dir(source)
        .map_err(|error| {
            format!(
                "Could not list legacy data folder {}: {error}",
                source.display()
            )
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| {
            format!(
                "Could not list legacy data folder {}: {error}",
                source.display()
            )
        })?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let source_path = entry.path();
        let name = entry.file_name();
        let destination_path = destination.join(&name);
        let relative = relative_dir.join(&name);
        let relative_text = relative.to_string_lossy().replace('\\', "/");
        if excluded_paths
            .iter()
            .any(|path| relative_text.eq_ignore_ascii_case(path))
        {
            report.skipped_objects.push(relative_text);
            continue;
        }
        let metadata = fs::symlink_metadata(&source_path)
            .map_err(|error| format!("Could not inspect legacy item {relative_text}: {error}"))?;
        if metadata.file_type().is_symlink() {
            report.skipped_objects.push(relative_text);
        } else if metadata.is_dir() {
            copy_tree(
                &source_path,
                &destination_path,
                &relative,
                excluded_paths,
                report,
            )?;
        } else if metadata.is_file() {
            if is_legacy_executable(&name) {
                report.skipped_objects.push(relative_text);
                continue;
            }
            copy_verified_file(&source_path, &destination_path)?;
            report.copied_files += 1;
            report.verified_files += 1;
        } else {
            report.skipped_objects.push(relative_text);
        }
    }
    Ok(())
}

fn is_legacy_executable(name: &std::ffi::OsStr) -> bool {
    let name = name.to_string_lossy();
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".exe") || lower.starts_with("uninstall") || lower.starts_with("unins")
}

fn copy_verified_file(source: &Path, destination: &Path) -> Result<(), String> {
    if destination.exists() {
        if files_equal(source, destination).map_err(|error| {
            format!(
                "Could not verify existing Kuractus data {}: {error}",
                destination.display()
            )
        })? {
            return Ok(());
        }
        return Err(format!(
            "Conflicting data exists at {}. The original AURA files were preserved and no destination file was overwritten.",
            destination.display()
        ));
    }
    let parent = destination
        .parent()
        .ok_or_else(|| "Kuractus data path has no parent folder.".to_owned())?;
    fs::create_dir_all(parent).map_err(|error| {
        format!(
            "Could not prepare Kuractus data folder {}: {error}",
            parent.display()
        )
    })?;
    let temporary = parent.join(format!(
        ".kuractus-migration-{}.tmp",
        Uuid::new_v4().simple()
    ));
    let result = (|| {
        let mut input = File::open(source)
            .map_err(|error| format!("Could not read legacy file {}: {error}", source.display()))?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| {
                format!(
                    "Could not stage Kuractus data {}: {error}",
                    destination.display()
                )
            })?;
        io::copy(&mut input, &mut output)
            .map_err(|error| format!("Could not copy legacy file {}: {error}", source.display()))?;
        output.sync_all().map_err(|error| {
            format!(
                "Could not flush staged data {}: {error}",
                destination.display()
            )
        })?;
        drop(output);
        if !files_equal(source, &temporary).map_err(|error| {
            format!(
                "Could not verify staged data {}: {error}",
                destination.display()
            )
        })? {
            return Err(format!(
                "Copied data failed verification: {}",
                destination.display()
            ));
        }
        fs::rename(&temporary, destination).map_err(|error| {
            if destination.exists() {
                format!(
                    "Conflicting data appeared at {} during migration. The original AURA files were preserved.",
                    destination.display()
                )
            } else {
                format!("Could not publish Kuractus data {}: {error}", destination.display())
            }
        })?;
        if !files_equal(source, destination).map_err(|error| {
            format!(
                "Could not verify migrated data {}: {error}",
                destination.display()
            )
        })? {
            return Err(format!(
                "Published data failed verification: {}",
                destination.display()
            ));
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn files_equal(left: &Path, right: &Path) -> io::Result<bool> {
    let left_metadata = fs::metadata(left)?;
    let right_metadata = fs::metadata(right)?;
    if left_metadata.len() != right_metadata.len() {
        return Ok(false);
    }
    let mut left = BufReader::new(File::open(left)?);
    let mut right = BufReader::new(File::open(right)?);
    let mut left_buffer = [0u8; 64 * 1024];
    let mut right_buffer = [0u8; 64 * 1024];
    loop {
        let left_count = left.read(&mut left_buffer)?;
        let right_count = right.read(&mut right_buffer)?;
        if left_count != right_count || left_buffer[..left_count] != right_buffer[..right_count] {
            return Ok(false);
        }
        if left_count == 0 {
            return Ok(true);
        }
    }
}

fn write_report(path: &Path, report: &StorageMigrationReport) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Migration report path has no parent folder.".to_owned())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Could not prepare Kuractus migration report folder: {error}"))?;
    let temporary: PathBuf =
        parent.join(format!(".migration-report-{}.tmp", Uuid::new_v4().simple()));
    let bytes = serde_json::to_vec_pretty(report).map_err(|error| error.to_string())?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| format!("Could not stage Kuractus migration report: {error}"))?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("Could not write Kuractus migration report: {error}"))?;
    drop(file);
    if path.exists() {
        fs::remove_file(path)
            .map_err(|error| format!("Could not update Kuractus migration report: {error}"))?;
    }
    fs::rename(&temporary, path)
        .map_err(|error| format!("Could not publish Kuractus migration report: {error}"))
}

#[cfg(test)]
mod tests {
    use super::migrate_legacy_storage;
    use std::fs;

    fn roots(
        root: &std::path::Path,
    ) -> (
        std::path::PathBuf,
        std::path::PathBuf,
        std::path::PathBuf,
        std::path::PathBuf,
    ) {
        (
            root.join("Local/AURA"),
            root.join("Local/Kuractus"),
            root.join("Roaming/AURA"),
            root.join("Roaming/Kuractus"),
        )
    }

    #[test]
    fn copies_and_verifies_legacy_data_without_copying_binaries_or_deleting_sources() {
        let root = std::env::temp_dir().join(format!(
            "kuractus-storage-migration-{}",
            uuid::Uuid::new_v4()
        ));
        let (legacy_local, local, legacy_config, config) = roots(&root);
        fs::create_dir_all(legacy_local.join("workspace")).unwrap();
        fs::create_dir_all(legacy_config.join("folder-access")).unwrap();
        fs::write(legacy_local.join("workspace/note.md"), "kept").unwrap();
        fs::write(legacy_local.join("aura-api.exe"), b"old binary").unwrap();
        fs::write(legacy_local.join("uninstall.exe"), b"uninstaller").unwrap();
        fs::write(
            legacy_config.join("desktop-preferences.json"),
            "{\"provider\":\"openai\"}",
        )
        .unwrap();
        fs::write(legacy_config.join("folder-access/indexes.json"), "[]").unwrap();

        let report =
            migrate_legacy_storage(&legacy_local, &local, &legacy_config, &config).unwrap();

        assert_eq!(report.status, "complete");
        assert_eq!(report.copied_files, 3);
        assert_eq!(report.verified_files, 3);
        assert!(report
            .skipped_objects
            .iter()
            .any(|path| path == "aura-api.exe"));
        assert_eq!(fs::read(local.join("workspace/note.md")).unwrap(), b"kept");
        assert!(config.join("folder-access/indexes.json").is_file());
        assert!(legacy_local.join("aura-api.exe").is_file());
        assert!(legacy_local.join("workspace/note.md").is_file());
    }

    #[test]
    fn resumes_partial_copy_and_accepts_identical_existing_kuractus_files() {
        let root =
            std::env::temp_dir().join(format!("kuractus-storage-resume-{}", uuid::Uuid::new_v4()));
        let (legacy_local, local, legacy_config, config) = roots(&root);
        fs::create_dir_all(legacy_local.join("checkpoints")).unwrap();
        fs::write(
            legacy_local.join("checkpoints/aura_checkpoints.db"),
            b"checkpoint",
        )
        .unwrap();
        fs::create_dir_all(local.join("checkpoints")).unwrap();
        fs::write(local.join("checkpoints/aura_checkpoints.db"), b"checkpoint").unwrap();
        fs::create_dir_all(&legacy_config).unwrap();
        fs::write(legacy_config.join("desktop-preferences.json"), "legacy").unwrap();

        let report =
            migrate_legacy_storage(&legacy_local, &local, &legacy_config, &config).unwrap();
        let repeated =
            migrate_legacy_storage(&legacy_local, &local, &legacy_config, &config).unwrap();

        assert_eq!(report.status, "complete");
        assert_eq!(
            fs::read(config.join("desktop-preferences.json")).unwrap(),
            b"legacy"
        );
        assert_eq!(repeated.verified_files, report.verified_files);
    }

    #[test]
    fn resumes_upgrade_with_the_installer_compose_already_in_place() {
        let root = std::env::temp_dir().join(format!(
            "kuractus-installer-upgrade-{}",
            uuid::Uuid::new_v4()
        ));
        let (legacy_local, local, legacy_config, config) = roots(&root);
        for path in [
            legacy_local.join("runtime"),
            legacy_local.join("embedding"),
            legacy_local.join("workspace/project/runtime"),
            legacy_local.join("checkpoints"),
            local.join("runtime"),
            local.join("embedding"),
        ] {
            fs::create_dir_all(path).unwrap();
        }
        fs::write(legacy_local.join("runtime/compose.yaml"), "old compose").unwrap();
        let installed_compose = include_str!("../../runtime/compose.yaml");
        fs::write(local.join("runtime/compose.yaml"), installed_compose).unwrap();
        fs::write(legacy_local.join("embedding/tokenizer.json"), "old model").unwrap();
        fs::write(local.join("embedding/tokenizer.json"), "installed model").unwrap();
        fs::write(legacy_local.join("runtime/recovery.json"), "recovery data").unwrap();
        fs::write(
            legacy_local.join("workspace/project/runtime/compose.yaml"),
            "user compose",
        )
        .unwrap();
        fs::write(
            legacy_local.join("checkpoints/aura_checkpoints.db"),
            "checkpoint",
        )
        .unwrap();
        fs::create_dir_all(local.join("checkpoints")).unwrap();
        fs::write(local.join("checkpoints/aura_checkpoints.db"), "checkpoint").unwrap();
        fs::create_dir_all(&legacy_config).unwrap();
        fs::write(legacy_config.join("desktop-preferences.json"), "{}").unwrap();
        fs::write(
            local.join("aura-to-kuractus-migration.json"),
            r#"{"status":"in_progress","copied_files":1,"verified_files":1,"skipped_objects":[]}"#,
        )
        .unwrap();

        let report =
            migrate_legacy_storage(&legacy_local, &local, &legacy_config, &config).unwrap();

        assert_eq!(report.status, "complete");
        assert!(report
            .skipped_objects
            .iter()
            .any(|path| path == "runtime/compose.yaml"));
        assert!(report
            .skipped_objects
            .iter()
            .any(|path| path == "embedding"));
        assert_eq!(
            fs::read_to_string(local.join("runtime/compose.yaml")).unwrap(),
            installed_compose
        );
        assert_eq!(
            fs::read_to_string(legacy_local.join("runtime/compose.yaml")).unwrap(),
            "old compose"
        );
        assert_eq!(
            fs::read_to_string(local.join("embedding/tokenizer.json")).unwrap(),
            "installed model"
        );
        assert_eq!(
            fs::read_to_string(legacy_local.join("embedding/tokenizer.json")).unwrap(),
            "old model"
        );
        assert_eq!(
            fs::read_to_string(local.join("workspace/project/runtime/compose.yaml")).unwrap(),
            "user compose"
        );
        assert_eq!(
            fs::read_to_string(local.join("runtime/recovery.json")).unwrap(),
            "recovery data"
        );
        assert!(config.join("desktop-preferences.json").is_file());
    }

    #[test]
    fn refuses_conflicts_without_overwriting_either_copy() {
        let root = std::env::temp_dir().join(format!(
            "kuractus-storage-conflict-{}",
            uuid::Uuid::new_v4()
        ));
        let (legacy_local, local, legacy_config, config) = roots(&root);
        fs::create_dir_all(&legacy_local).unwrap();
        fs::create_dir_all(&local).unwrap();
        fs::write(legacy_local.join("kuractus.sqlite3"), b"source database").unwrap();
        fs::write(local.join("kuractus.sqlite3"), b"different destination").unwrap();

        let error =
            migrate_legacy_storage(&legacy_local, &local, &legacy_config, &config).unwrap_err();

        assert!(error.contains("Conflicting data"));
        assert_eq!(
            fs::read(legacy_local.join("kuractus.sqlite3")).unwrap(),
            b"source database"
        );
        assert_eq!(
            fs::read(local.join("kuractus.sqlite3")).unwrap(),
            b"different destination"
        );
    }
}
