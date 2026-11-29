"""Recoverable desktop Alembic migrations for the SQLite application database."""

from __future__ import annotations

import os
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy.engine import make_url


def _config(resource_root: Path, database_url: str) -> Config:
    config = Config(str(resource_root / "alembic.ini"))
    config.set_main_option("script_location", str(resource_root / "migrations"))
    config.set_main_option("sqlalchemy.url", database_url.replace("%", "%%"))
    return config


def _current_revision(database_path: Path) -> str | None:
    try:
        with sqlite3.connect(database_path) as connection:
            row = connection.execute("SELECT version_num FROM alembic_version").fetchone()
            return row[0] if row else None
    except sqlite3.Error:
        return None


def _integrity_check(database_path: Path) -> None:
    with sqlite3.connect(database_path) as connection:
        result = connection.execute("PRAGMA integrity_check").fetchone()
        if not result or result[0] != "ok":
            raise RuntimeError("Desktop SQLite database failed its integrity check after migration.")
        violations = connection.execute("PRAGMA foreign_key_check").fetchall()
        if violations:
            raise RuntimeError(
                f"Desktop SQLite database contains {len(violations)} foreign-key violation(s) after migration."
            )


def _make_safety_copy(source: Path, safety_directory: Path) -> Path:
    safety_directory.mkdir(parents=True, exist_ok=True)
    name = f"before-schema-migration-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:8]}.sqlite3"
    destination = safety_directory / name
    source_connection = sqlite3.connect(source, timeout=5)
    destination_connection = sqlite3.connect(destination, timeout=5)
    try:
        source_connection.execute("PRAGMA busy_timeout=5000")
        source_connection.backup(destination_connection, pages=512, sleep=0.05)
        destination_connection.commit()
        check = destination_connection.execute("PRAGMA integrity_check").fetchone()
        if not check or check[0] != "ok":
            raise RuntimeError("Could not verify the pre-migration SQLite safety copy.")
    except Exception:
        destination_connection.close()
        source_connection.close()
        destination.unlink(missing_ok=True)
        raise
    destination_connection.close()
    source_connection.close()
    return destination


def run_desktop_migrations(database_url: str, resource_root: Path, safety_directory: Path) -> dict[str, str | None]:
    """Back up the previous schema before applying migrations, then verify SQLite."""
    config = _config(resource_root, database_url)
    script = ScriptDirectory.from_config(config)
    heads = script.get_heads()
    if len(heads) != 1:
        raise RuntimeError("Desktop migrations must have exactly one current schema head.")
    target_revision = heads[0]
    parsed_url = make_url(database_url)
    database_path: Path | None = None
    backup_path: Path | None = None
    source_revision: str | None = None
    if parsed_url.get_backend_name() == "sqlite" and parsed_url.database and parsed_url.database != ":memory:":
        database_path = Path(parsed_url.database).expanduser().absolute()
        if database_path.is_file():
            source_revision = _current_revision(database_path)
            if source_revision != target_revision:
                backup_path = _make_safety_copy(database_path, safety_directory)

    command.upgrade(config, "head")
    if database_path is not None:
        _integrity_check(database_path)
    return {
        "previous_schema_version": source_revision,
        "database_schema_version": target_revision,
        "safety_backup": str(backup_path) if backup_path else None,
    }

\n