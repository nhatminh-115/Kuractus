"""Versioned, verified SQLite backup and restore for the Windows desktop."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import stat
import sys
import tempfile
import time
import uuid
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy.engine import make_url
from app.desktop_storage import LIBRARY_BLOBS_DIRECTORY

FORMAT_VERSION = 3
APPLICATION_VERSION = "0.3.0"
MAX_ARCHIVE_BYTES = 20 * 1024 * 1024 * 1024
MAX_ARCHIVE_MEMBERS = 100_000
MAX_MANIFEST_BYTES = 2 * 1024 * 1024
ALLOWED_ROOTS = {"database", "workspace", "checkpoints", "config", LIBRARY_BLOBS_DIRECTORY}
ALLOWED_CONFIG_FILES = {
    "config/desktop-preferences.json",
    "config/folder-access/connections.json",
    "config/folder-access/indexes.json",
    "config/mcp_servers.json",
    "config/mcp_servers.restored.json",
}
APP_DATABASE_MEMBER = "database/kuractus.sqlite3"
CHECKPOINT_DATABASE_MEMBER = "database/aura_checkpoints.db"


def _library_blob_name(name: str) -> bool:
    try:
        return str(uuid.UUID(name)) == name
    except ValueError:
        return False


def _desktop_path(variable: str) -> Path:
    value = os.environ.get(variable)
    if not value and variable == "AURA_DESKTOP_LOCAL_DATA_DIR":
        value = os.environ.get("AURA_LOCAL_DATA_DIR")
    if not value:
        raise RuntimeError(f"Desktop data location {variable} is not configured.")
    return Path(value)


def _database_path() -> Path:
    url_text = os.environ.get("DATABASE_URL", "")
    if not url_text:
        raise RuntimeError("Desktop application database URL is not configured.")
    url = make_url(url_text)
    if url.get_backend_name() != "sqlite" or not url.database or url.database == ":memory:":
        raise RuntimeError("Desktop application database must be a persistent SQLite file.")
    return Path(url.database).expanduser().absolute()


def _resource_root() -> Path:
    bundle = getattr(sys, "_MEIPASS", None)
    return Path(bundle) if bundle else Path(__file__).resolve().parents[1]


def _sqlite_url(path: Path) -> str:
    return f"sqlite+aiosqlite:///{path.expanduser().resolve().as_posix()}"


def _schema_version(path: Path) -> str:
    connection: sqlite3.Connection | None = None
    try:
        connection = sqlite3.connect(path)
        row = connection.execute("SELECT version_num FROM alembic_version").fetchone()
    except (sqlite3.Error, OSError) as error:
        raise RuntimeError("Application database does not contain a valid Alembic schema version.") from error
    finally:
        if connection is not None:
            connection.close()
    if not row or not isinstance(row[0], str):
        raise RuntimeError("Application database schema version is missing.")
    return row[0]


def _assert_schema_supported(version: str) -> None:
    script = ScriptDirectory(str(_resource_root() / "migrations"))
    if script.get_revision(version) is None:
        raise RuntimeError(f"Backup database schema {version!r} is not recognized by this application.")
    for head in script.get_heads():
        if any(revision.revision == version for revision in script.iterate_revisions(head, "base")):
            return
    raise RuntimeError("Backup database schema is not an ancestor of this application's schema.")


def _version_tuple(value: str) -> tuple[int, ...]:
    parts = value.split(".")
    if not 1 <= len(parts) <= 3 or any(not part.isdigit() for part in parts):
        raise RuntimeError("Backup application version is invalid.")
    return tuple(int(part) for part in parts)


def _assert_application_compatible(version: str) -> None:
    backup_version = _version_tuple(version)
    current_version = _version_tuple(APPLICATION_VERSION)
    if backup_version[0] != current_version[0] or backup_version > current_version:
        raise RuntimeError(
            f"Backup application version {version} is not compatible with Kuractus {APPLICATION_VERSION}."
        )


def _upgrade_sqlite(path: Path) -> None:
    config = Config(str(_resource_root() / "alembic.ini"))
    config.set_main_option("script_location", str(_resource_root() / "migrations"))
    config.set_main_option("sqlalchemy.url", _sqlite_url(path).replace("%", "%%"))
    command.upgrade(config, "head")


def _integrity_check(path: Path) -> None:
    connection: sqlite3.Connection | None = None
    try:
        connection = sqlite3.connect(path)
        result = connection.execute("PRAGMA integrity_check").fetchone()
        if not result or result[0] != "ok":
            raise RuntimeError("Backup SQLite database failed its integrity check.")
        violations = connection.execute("PRAGMA foreign_key_check").fetchall()
        if violations:
            raise RuntimeError(f"Backup SQLite database has {len(violations)} foreign-key violation(s).")
        connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    except sqlite3.Error as error:
        raise RuntimeError("Backup SQLite database could not be opened or validated.") from error
    finally:
        if connection is not None:
            connection.close()


def _snapshot_sqlite(source: Path, destination: Path) -> None:
    if not source.is_file():
        raise RuntimeError(f"Required SQLite data file is missing: {source.name}.")
    source_connection = sqlite3.connect(source, timeout=5)
    destination_connection = sqlite3.connect(destination, timeout=5)
    try:
        source_connection.execute("PRAGMA busy_timeout=5000")
        source_connection.backup(destination_connection, pages=512, sleep=0.05)
        destination_connection.commit()
    except sqlite3.Error as error:
        raise RuntimeError(f"Could not create a consistent SQLite snapshot of {source.name}.") from error
    finally:
        destination_connection.close()
        source_connection.close()
    _integrity_check(destination)


def _is_reparse_or_symlink(path: Path) -> bool:
    try:
        metadata = path.lstat()
    except OSError:
        return True
    if stat.S_ISLNK(metadata.st_mode):
        return True
    reparse_attribute = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    return bool(getattr(metadata, "st_file_attributes", 0) & reparse_attribute)


def _write_member(archive: zipfile.ZipFile, source: Path, name: str) -> str:
    digest = hashlib.sha256()
    with source.open("rb") as input_stream, archive.open(name, "w", force_zip64=True) as output_stream:
        while chunk := input_stream.read(1024 * 1024):
            digest.update(chunk)
            output_stream.write(chunk)
    return digest.hexdigest()


def _add_directory(
    archive: zipfile.ZipFile,
    source: Path,
    archive_prefix: str,
    checksums: dict[str, str],
    excluded: set[Path] | None = None,
) -> None:
    if not source.exists() or _is_reparse_or_symlink(source):
        return
    archive.writestr(f"{archive_prefix}/", "")
    excluded = excluded or set()
    for root, directory_names, file_names in os.walk(source, followlinks=False):
        root_path = Path(root)
        directory_names[:] = [
            name for name in directory_names
            if not _is_reparse_or_symlink(root_path / name)
        ]
        for name in file_names:
            path = root_path / name
            if path in excluded or _is_reparse_or_symlink(path) or not path.is_file():
                continue
            relative = path.relative_to(source).as_posix()
            archive_name = f"{archive_prefix}/{relative}"
            checksums[archive_name] = _write_member(archive, path, archive_name)


def create_backup(destination: Path) -> dict[str, object]:
    destination = destination.expanduser().absolute()
    destination.parent.mkdir(parents=True, exist_ok=True)
    local_root = _desktop_path("AURA_DESKTOP_LOCAL_DATA_DIR")
    database = _database_path()
    checkpoint = _desktop_path("CHECKPOINT_DB_PATH").expanduser().absolute()
    workspace = _desktop_path("AURA_WORKSPACE_ROOT")
    configuration = _desktop_path("AURA_DESKTOP_CONFIG_DIR")
    temporary_archive = destination.with_name(f".{destination.name}.{uuid.uuid4().hex}.tmp")
    created_at = int(time.time() * 1000)

    with tempfile.TemporaryDirectory(prefix="kuractus-backup-") as temporary_directory:
        snapshot_dir = Path(temporary_directory)
        app_snapshot = snapshot_dir / "kuractus.sqlite3"
        checkpoint_snapshot = snapshot_dir / "aura_checkpoints.db"
        _snapshot_sqlite(database, app_snapshot)
        _snapshot_sqlite(checkpoint, checkpoint_snapshot)
        schema_version = _schema_version(app_snapshot)
        checksums: dict[str, str] = {}
        manifest = {
            "format": "kuractus-desktop-backup",
            "backup_format_version": FORMAT_VERSION,
            "application_version": APPLICATION_VERSION,
            "database_schema_version": schema_version,
            "created_at_unix_ms": created_at,
            "includes": [
                "application_sqlite_database",
                "langgraph_checkpoint_database",
                "workspace_and_attachments",
                "desktop_preferences",
                "connected_folder_references",
                "imported_library_files",
                "mcp_configuration",
            ],
            "excludes": ["windows_credential_manager_secrets", "external_folder_file_contents"],
            "checksums_sha256": checksums,
        }
        try:
            with zipfile.ZipFile(temporary_archive, "w", allowZip64=True) as archive:
                checksums[APP_DATABASE_MEMBER] = _write_member(archive, app_snapshot, APP_DATABASE_MEMBER)
                checksums[CHECKPOINT_DATABASE_MEMBER] = _write_member(
                    archive, checkpoint_snapshot, CHECKPOINT_DATABASE_MEMBER
                )
                _add_directory(
                    archive,
                    workspace,
                    "workspace",
                    checksums,
                    excluded={destination, temporary_archive},
                )
                _add_directory(
                    archive,
                    checkpoint.parent,
                    "checkpoints",
                    checksums,
                    excluded={
                        checkpoint,
                        Path(str(checkpoint) + "-wal"),
                        Path(str(checkpoint) + "-shm"),
                        Path(str(checkpoint) + "-journal"),
                    },
                )
                preferences = configuration / "desktop-preferences.json"
                if preferences.is_file() and not _is_reparse_or_symlink(preferences):
                    name = "config/desktop-preferences.json"
                    checksums[name] = _write_member(archive, preferences, name)
                folder_access = configuration / "folder-access"
                _add_directory(archive, folder_access, "config/folder-access", checksums)
                for filename in ("mcp_servers.json", "mcp_servers.restored.json"):
                    source = configuration / filename
                    if source.is_file() and not _is_reparse_or_symlink(source):
                        checksums[f"config/{filename}"] = _write_member(archive, source, f"config/{filename}")
                library = local_root / LIBRARY_BLOBS_DIRECTORY
                if library.is_dir() and not _is_reparse_or_symlink(library):
                    for blob in sorted(library.iterdir()):
                        if _library_blob_name(blob.name) and blob.is_file() and not _is_reparse_or_symlink(blob):
                            name = f"{LIBRARY_BLOBS_DIRECTORY}/{blob.name}"
                            checksums[name] = _write_member(archive, blob, name)
                archive.writestr("manifest.json", json.dumps(manifest, separators=(",", ":")))
            if temporary_archive.stat().st_size > MAX_ARCHIVE_BYTES:
                raise RuntimeError("Kuractus backup exceeds the 20 GB archive limit.")
            with zipfile.ZipFile(temporary_archive, "r") as archive:
                _checked_members(archive)
            os.replace(temporary_archive, destination)
        finally:
            temporary_archive.unlink(missing_ok=True)

    return {
        "path": str(destination),
        "size_bytes": destination.stat().st_size,
        "created_at_unix_ms": created_at,
        "application_version": APPLICATION_VERSION,
        "database_schema_version": schema_version,
        "backup_format_version": FORMAT_VERSION,
    }


def _checked_members(archive: zipfile.ZipFile) -> list[zipfile.ZipInfo]:
    members = archive.infolist()
    if len(members) > MAX_ARCHIVE_MEMBERS:
        raise RuntimeError("Backup contains too many files.")
    total = 0
    seen_names: set[str] = set()
    payload_names: set[str] = set()
    for item in members:
        name = item.filename
        is_directory = item.is_dir()
        normalized_name = name[:-1] if is_directory and name.endswith("/") else name
        parts = normalized_name.split("/")
        path = PurePosixPath(normalized_name)
        if not name or "\0" in name or name.startswith(("/", "\\")) or "\\" in name or ":" in name:
            raise RuntimeError("Backup contains an unsafe file path.")
        if any(part in {"", ".", ".."} for part in parts):
            raise RuntimeError("Backup contains an unsafe file path.")
        normalized_key = "/".join(parts).casefold()
        if normalized_key in seen_names:
            raise RuntimeError("Backup contains duplicate file paths.")
        seen_names.add(normalized_key)
        if path.parts and path.parts[0] not in ALLOWED_ROOTS | {"manifest.json"}:
            raise RuntimeError("Backup contains an unsupported data section.")
        if path.parts and path.parts[0] == "manifest.json" and name != "manifest.json":
            raise RuntimeError("Backup contains an unsupported manifest path.")
        if name.startswith("config/") and not is_directory and name not in ALLOWED_CONFIG_FILES:
            raise RuntimeError("Backup contains an unsupported configuration file.")
        if name.startswith(f"{LIBRARY_BLOBS_DIRECTORY}/") and (
            is_directory or len(parts) != 2 or not _library_blob_name(parts[1])
        ):
            raise RuntimeError("Backup contains an invalid Library blob path.")
        mode = item.external_attr >> 16
        if stat.S_ISLNK(mode):
            raise RuntimeError("Backup contains a symbolic link.")
        if is_directory:
            continue
        if item.compress_type != zipfile.ZIP_STORED:
            raise RuntimeError("Backup uses an unsupported compression method.")
        total += item.file_size
        if total > MAX_ARCHIVE_BYTES:
            raise RuntimeError("Backup exceeds the 20 GB restore limit.")
        if name != "manifest.json":
            payload_names.add(name)
        if name.startswith("database/") and name not in {
            APP_DATABASE_MEMBER,
            CHECKPOINT_DATABASE_MEMBER,
            "database/aura.dump",
        }:
            raise RuntimeError("Backup contains an unexpected database file.")
    if "manifest.json" not in archive.namelist():
        raise RuntimeError("Backup manifest is missing.")
    try:
        if archive.getinfo("manifest.json").file_size > MAX_MANIFEST_BYTES:
            raise RuntimeError("Backup manifest is too large.")
        manifest_bytes = archive.read("manifest.json")
        manifest = json.loads(manifest_bytes)
    except (json.JSONDecodeError, KeyError, OSError) as error:
        raise RuntimeError("Backup manifest is invalid.") from error
    if not isinstance(manifest, dict) or manifest.get("format") not in {
        "kuractus-desktop-backup",
        "aura-desktop-backup",
    }:
        raise RuntimeError("Backup format is not supported.")
    version = manifest.get("backup_format_version", manifest.get("format_version"))
    if version == 1:
        if "database/aura.dump" not in payload_names:
            raise RuntimeError("Legacy PostgreSQL backup does not contain its database dump.")
        return members
    if manifest.get("format") != "kuractus-desktop-backup" or version not in {2, FORMAT_VERSION}:
        raise RuntimeError("This Kuractus Desktop backup format is not supported.")
    if not {APP_DATABASE_MEMBER, CHECKPOINT_DATABASE_MEMBER}.issubset(payload_names):
        raise RuntimeError("Backup must contain both SQLite databases.")
    checksums = manifest.get("checksums_sha256")
    if not isinstance(checksums, dict) or set(checksums) != payload_names:
        raise RuntimeError("Backup checksum manifest does not match its payload files.")
    for item in members:
        if item.is_dir() or item.filename == "manifest.json":
            continue
        expected = checksums.get(item.filename)
        digest = hashlib.sha256()
        with archive.open(item, "r") as stream:
            while chunk := stream.read(1024 * 1024):
                digest.update(chunk)
        if not isinstance(expected, str) or digest.hexdigest() != expected:
            raise RuntimeError(f"Backup checksum verification failed for {item.filename}.")
    if not isinstance(manifest.get("application_version"), str):
        raise RuntimeError("Backup application version is missing.")
    if not isinstance(manifest.get("database_schema_version"), str):
        raise RuntimeError("Backup database schema version is missing.")
    return members


def _safe_restore_path(stage: Path, archive_name: str) -> Path:
    relative = PurePosixPath(archive_name)
    destination = stage.joinpath(*relative.parts)
    if not destination.resolve().is_relative_to(stage.resolve()):
        raise RuntimeError("Backup file path escaped restore staging.")
    return destination


def _prepare_local_copy(source: Path, destination_parent: Path) -> Path:
    staged = destination_parent / f".kuractus-restore-{uuid.uuid4().hex}"
    if source.is_dir():
        shutil.copytree(source, staged)
    else:
        staged.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, staged)
    return staged


def _swap_path(source: Path, destination: Path, rollback_root: Path, label: str, actions: list[tuple[Path, Path | None, Path]]) -> None:
    rollback = rollback_root / label
    rollback.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        os.replace(destination, rollback)
        actions.append((destination, rollback, source))
    else:
        actions.append((destination, None, source))
    try:
        os.replace(source, destination)
    except OSError:
        if rollback.exists() and not destination.exists():
            os.replace(rollback, destination)
        raise


def _preserve_existing(path: Path, rollback_root: Path, label: str, actions: list[tuple[Path, Path | None, Path]]) -> None:
    if not path.exists():
        return
    rollback = rollback_root / label
    rollback.parent.mkdir(parents=True, exist_ok=True)
    os.replace(path, rollback)
    actions.append((path, rollback, path))


def _rollback_swaps(actions: list[tuple[Path, Path | None, Path]]) -> None:
    for destination, rollback, source in reversed(actions):
        if destination.exists() and not source.exists():
            os.replace(destination, source)
        if rollback is not None and rollback.exists() and not destination.exists():
            os.replace(rollback, destination)


def _safe_remove_tree(path: Path, root: Path) -> None:
    if path.exists() and path.resolve().is_relative_to(root.resolve()) and path != root:
        shutil.rmtree(path)


def restore_backup(source: Path) -> dict[str, object]:
    source = source.expanduser().absolute()
    if not source.is_file():
        raise RuntimeError("Choose an existing Kuractus Desktop backup file.")
    try:
        with zipfile.ZipFile(source, "r") as archive:
            members = _checked_members(archive)
            manifest = json.loads(archive.read("manifest.json"))
    except zipfile.BadZipFile as error:
        raise RuntimeError("This file is not a valid Kuractus Desktop backup.") from error

    backup_version = manifest.get("backup_format_version", manifest.get("format_version"))
    if backup_version == 1:
        raise RuntimeError(
            "This is a verified legacy PostgreSQL backup. Restore it in an isolated legacy migration environment; "
            "Kuractus will not overwrite the original PostgreSQL volume."
        )
    _assert_application_compatible(manifest["application_version"])

    local_root = _desktop_path("AURA_DESKTOP_LOCAL_DATA_DIR")
    workspace = _desktop_path("AURA_WORKSPACE_ROOT")
    checkpoint = _desktop_path("CHECKPOINT_DB_PATH").expanduser().absolute()
    configuration = _desktop_path("AURA_DESKTOP_CONFIG_DIR")
    app_database = _database_path()
    local_root.mkdir(parents=True, exist_ok=True)
    stage = local_root / f"restore-staging-{uuid.uuid4().hex}"
    stage.mkdir(parents=True, exist_ok=False)
    rollback_root = local_root / f"restore-rollback-{uuid.uuid4().hex}"
    rollback_root.mkdir(parents=True, exist_ok=False)
    actions: list[tuple[Path, Path | None, Path]] = []
    copy_stages: list[Path] = []
    succeeded = False
    try:
        with zipfile.ZipFile(source, "r") as archive:
            for item in members:
                target = _safe_restore_path(stage, item.filename)
                if item.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                if item.filename == "manifest.json":
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(item, "r") as input_stream, target.open("wb") as output_stream:
                    shutil.copyfileobj(input_stream, output_stream, length=1024 * 1024)
                with target.open("rb") as stream:
                    if hashlib.file_digest(stream, "sha256").hexdigest() != manifest["checksums_sha256"].get(item.filename):
                        raise RuntimeError("The backup payload changed during restore.")

        staged_app_database = stage / APP_DATABASE_MEMBER
        staged_checkpoint = stage / CHECKPOINT_DATABASE_MEMBER
        _integrity_check(staged_app_database)
        source_schema = _schema_version(staged_app_database)
        if source_schema != manifest.get("database_schema_version"):
            raise RuntimeError("Backup manifest schema version does not match its SQLite database.")
        _assert_schema_supported(source_schema)
        _integrity_check(staged_checkpoint)
        _upgrade_sqlite(staged_app_database)
        _integrity_check(staged_app_database)

        safety_backup: str | None = None
        safety_backup_skipped_reason: str | None = None
        if not app_database.is_file():
            safety_backup_skipped_reason = "The current application database is missing."
        elif not checkpoint.is_file():
            safety_backup_skipped_reason = "The current LangGraph checkpoint database is missing."
        else:
            try:
                _integrity_check(app_database)
                _assert_schema_supported(_schema_version(app_database))
                _integrity_check(checkpoint)
            except Exception:
                safety_backup_skipped_reason = (
                    "The current application or checkpoint database failed validation; "
                    "remaining files will be retained in a recovery snapshot."
                )
            else:
                safety_directory = local_root / "restore-safety"
                safety_directory.mkdir(parents=True, exist_ok=True)
                safety_copy = safety_directory / f"before-restore-{int(time.time())}-{uuid.uuid4().hex[:8]}.kurbackup"
                create_backup(safety_copy)
                safety_backup = str(safety_copy)

        staged_checkpoint_dir = stage / "checkpoints"
        staged_checkpoint_dir.mkdir(parents=True, exist_ok=True)
        staged_checkpoint_target = staged_checkpoint_dir / checkpoint.name
        os.replace(staged_checkpoint, staged_checkpoint_target)

        app_database.parent.mkdir(parents=True, exist_ok=True)
        checkpoint.parent.mkdir(parents=True, exist_ok=True)
        workspace.parent.mkdir(parents=True, exist_ok=True)
        for suffix in ("-wal", "-shm", "-journal"):
            sidecar = Path(str(app_database) + suffix)
            if sidecar.exists():
                _preserve_existing(sidecar, rollback_root, f"database-sidecar{suffix}", actions)
        _swap_path(staged_app_database, app_database, rollback_root, "application-database", actions)
        _swap_path(staged_checkpoint_dir, checkpoint.parent, rollback_root, "checkpoints", actions)

        staged_workspace = stage / "workspace"
        if staged_workspace.exists():
            _swap_path(staged_workspace, workspace, rollback_root, "workspace", actions)

        if backup_version >= 3:
            staged_library = stage / LIBRARY_BLOBS_DIRECTORY
            staged_library.mkdir(exist_ok=True)
            _swap_path(staged_library, local_root / LIBRARY_BLOBS_DIRECTORY, rollback_root, LIBRARY_BLOBS_DIRECTORY, actions)

        preferences_source = stage / "config" / "desktop-preferences.json"
        if preferences_source.is_file():
            configuration.mkdir(parents=True, exist_ok=True)
            staged_preferences = _prepare_local_copy(preferences_source, configuration)
            copy_stages.append(staged_preferences)
            _swap_path(staged_preferences, configuration / "desktop-preferences.json", rollback_root, "desktop-preferences.json", actions)

        folder_source = stage / "config" / "folder-access"
        if folder_source.exists():
            configuration.mkdir(parents=True, exist_ok=True)
            staged_folder_access = _prepare_local_copy(folder_source, configuration)
            copy_stages.append(staged_folder_access)
            _swap_path(staged_folder_access, configuration / "folder-access", rollback_root, "folder-access", actions)

        # Archived MCP configurations may launch processes or contain connection
        # credentials. Keep the exact bytes available for explicit local review.
        active_mcp = stage / "config" / "mcp_servers.json"
        pending_mcp = stage / "config" / "mcp_servers.restored.json"
        for original, restored in (
            (active_mcp, "mcp_servers.restored.json"),
            (pending_mcp, "mcp_servers.prior-restore.json" if active_mcp.is_file() else "mcp_servers.restored.json"),
        ):
            if original.is_file():
                configuration.mkdir(parents=True, exist_ok=True)
                staged_mcp = _prepare_local_copy(original, configuration)
                copy_stages.append(staged_mcp)
                _swap_path(staged_mcp, configuration / restored, rollback_root, restored, actions)

        succeeded = True
        recovery_snapshot = None
        if safety_backup is None:
            try:
                if any(rollback_root.iterdir()):
                    recovery_snapshot = str(rollback_root)
            except OSError:
                recovery_snapshot = str(rollback_root)
        return {
            "restored": True,
            "safety_backup": safety_backup,
            "recovery_snapshot": recovery_snapshot,
            "safety_backup_skipped_reason": safety_backup_skipped_reason,
            "application_version": manifest["application_version"],
            "restored_schema_version": _schema_version(app_database),
            "backup_format_version": backup_version,
        }
    except (zipfile.BadZipFile, OSError) as error:
        _rollback_swaps(actions)
        raise RuntimeError("Backup restore failed. Current data was rolled back; any remaining recovery files were preserved.") from error
    except Exception:
        _rollback_swaps(actions)
        raise
    finally:
        for path in copy_stages:
            if path.is_dir():
                _safe_remove_tree(path, configuration)
            else:
                path.unlink(missing_ok=True)
        _safe_remove_tree(stage, local_root)
        if succeeded:
            if safety_backup is not None:
                _safe_remove_tree(rollback_root, local_root)
            else:
                try:
                    if not any(rollback_root.iterdir()):
                        _safe_remove_tree(rollback_root, local_root)
                except OSError:
                    pass
