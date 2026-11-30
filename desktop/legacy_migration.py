"""Import an existing PostgreSQL desktop database into a new SQLite file.

The importer reads the source in a repeatable, read-only transaction. It never
updates or drops source tables, and publishes the SQLite file only if the target
path does not already exist.
"""

from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import uuid
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

from alembic import command
from alembic.config import Config
from sqlalchemy import Date, DateTime, JSON, event, inspect, text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.engine import make_url

from app.db.base import Base
import app.db.models  # noqa: F401 - register all importable tables


CHUNK_SIZE = 500
IGNORED_SOURCE_TABLES = {"alembic_version"}


def _sqlite_url(path: Path) -> str:
    absolute = path.expanduser().resolve()
    return f"sqlite+aiosqlite:///{absolute.as_posix()}"


def _alembic_config(resource_root: Path, database_url: str) -> Config:
    config = Config(str(resource_root / "alembic.ini"))
    config.set_main_option("script_location", str(resource_root / "migrations"))
    config.set_main_option("sqlalchemy.url", database_url.replace("%", "%%"))
    return config


def _sqlite_integrity(path: Path) -> None:
    connection = sqlite3.connect(path)
    try:
        result = connection.execute("PRAGMA integrity_check").fetchone()
        if not result or result[0] != "ok":
            raise RuntimeError("Imported SQLite database failed its integrity check.")
        foreign_key_issues = connection.execute("PRAGMA foreign_key_check").fetchall()
        if foreign_key_issues:
            raise RuntimeError(
                f"Imported SQLite database contains {len(foreign_key_issues)} foreign-key violation(s)."
            )
    finally:
        connection.close()


def _write_report(path: Path | None, report: dict[str, Any]) -> None:
    if path is None:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        temporary.write_text(json.dumps(report, indent=2), encoding="utf-8")
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


async def _copy_database(source_url: str, target_path: Path) -> dict[str, Any]:
    source_engine = create_async_engine(
        source_url,
        connect_args={"timeout": 5} if source_url.startswith("sqlite") else {},
    )
    target_url = _sqlite_url(target_path)
    target_engine = create_async_engine(target_url, connect_args={"timeout": 5})
    if source_engine.dialect.name == "postgresql":
        from pgvector.asyncpg import register_vector

        event.listen(
            source_engine.sync_engine,
            "connect",
            lambda connection, _record: connection.run_async(register_vector),
        )
    table_counts: dict[str, dict[str, int]] = {}
    skipped_source_tables: list[str] = []
    try:
        async with source_engine.connect() as source:
            transaction = await source.begin()
            try:
                if source.dialect.name == "postgresql":
                    await source.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
                source_tables, source_columns = await source.run_sync(
                    lambda connection: (
                        set(inspect(connection).get_table_names()),
                        {
                            name: {column["name"] for column in inspect(connection).get_columns(name)}
                            for name in inspect(connection).get_table_names()
                        },
                    )
                )
                model_table_names = set(Base.metadata.tables)
                skipped_source_tables = sorted(
                    source_tables - model_table_names - IGNORED_SOURCE_TABLES
                )
                if skipped_source_tables:
                    raise RuntimeError(
                        "Legacy PostgreSQL contains tables this application cannot safely import: "
                        + ", ".join(skipped_source_tables)
                    )

                async with target_engine.begin() as target:
                    await target.execute(text("PRAGMA defer_foreign_keys=ON"))
                    for table in Base.metadata.sorted_tables:
                        table_name = table.name
                        if table_name == "alembic_version" or table_name not in source_tables:
                            table_counts[table_name] = {"source": 0, "imported": 0}
                            continue
                        source_column_names = source_columns[table_name]
                        selected_columns = [
                            column.name for column in table.columns
                            if column.name in source_column_names
                        ]
                        if not selected_columns:
                            raise RuntimeError(f"Legacy table {table_name} has no compatible columns.")
                        preparer = source.dialect.identifier_preparer
                        selected_sql = ", ".join(preparer.quote(name) for name in selected_columns)
                        table_sql = preparer.quote(table_name)
                        source_count = int((await source.execute(
                            text(f"SELECT COUNT(*) FROM {table_sql}")
                        )).scalar_one())
                        result = await source.stream(
                            text(f"SELECT {selected_sql} FROM {table_sql}")
                        )
                        imported = 0
                        target_columns = {column.name: column for column in table.columns}
                        async for rows in result.partitions(CHUNK_SIZE):
                            batch = []
                            for row in rows:
                                values = dict(row._mapping)
                                vector = values.get("embedding") if table_name == "memories" else None
                                if isinstance(vector, str):
                                    try:
                                        vector = json.loads(vector)
                                    except json.JSONDecodeError as error:
                                        raise RuntimeError(
                                            "A legacy memory embedding is not valid vector data."
                                        ) from error
                                if vector is not None:
                                    if hasattr(vector, "tolist"):
                                        vector = vector.tolist()
                                    elif hasattr(vector, "to_list"):
                                        vector = vector.to_list()
                                    if not isinstance(vector, (list, tuple)):
                                        raise RuntimeError(
                                            "A legacy memory embedding could not be converted to JSON-compatible vector data."
                                        )
                                    values["embedding"] = [float(component) for component in vector]
                                for column_name, value in tuple(values.items()):
                                    if isinstance(value, uuid.UUID):
                                        values[column_name] = str(value)
                                        continue
                                    column_type = target_columns[column_name].type
                                    if isinstance(column_type, JSON) and isinstance(value, str):
                                        try:
                                            values[column_name] = json.loads(value)
                                        except json.JSONDecodeError as error:
                                            raise RuntimeError(
                                                f"Legacy JSON field {table_name}.{column_name} is invalid."
                                            ) from error
                                    elif isinstance(column_type, DateTime) and isinstance(value, str):
                                        try:
                                            values[column_name] = datetime.fromisoformat(value)
                                        except ValueError as error:
                                            raise RuntimeError(
                                                f"Legacy timestamp field {table_name}.{column_name} is invalid."
                                            ) from error
                                    elif isinstance(column_type, Date) and isinstance(value, str):
                                        try:
                                            values[column_name] = date.fromisoformat(value)
                                        except ValueError as error:
                                            raise RuntimeError(
                                                f"Legacy date field {table_name}.{column_name} is invalid."
                                            ) from error
                                batch.append(values)
                            if batch:
                                await target.execute(table.insert(), batch)
                                imported += len(batch)
                        if imported != source_count:
                            raise RuntimeError(
                                f"Legacy import row-count mismatch for {table_name}: "
                                f"read {imported} of {source_count}."
                            )
                        table_counts[table_name] = {"source": source_count, "imported": imported}
                await transaction.commit()
            except Exception:
                await transaction.rollback()
                raise
        await target_engine.dispose()
        _sqlite_integrity(target_path)
    finally:
        await source_engine.dispose()
        await target_engine.dispose()
    return {
        "table_counts": table_counts,
        "skipped_source_tables": skipped_source_tables,
    }


def import_legacy_database(
    source_url: str,
    target_path: Path,
    resource_root: Path,
    report_path: Path | None = None,
) -> dict[str, Any]:
    """Migrate an isolated SQLite staging file and publish it without replacing data."""
    target_path = target_path.expanduser().absolute()
    if not source_url.startswith(("postgresql+asyncpg://", "sqlite+aiosqlite://")):
        raise RuntimeError("Legacy database URL must use PostgreSQL asyncpg or SQLite async access.")
    if target_path.exists():
        raise RuntimeError(
            f"SQLite database already exists at {target_path}; legacy import will not overwrite it."
        )
    target_path.parent.mkdir(parents=True, exist_ok=True)
    stage_dir = target_path.parent / f".legacy-import-{uuid.uuid4().hex}"
    stage_dir.mkdir(parents=False, exist_ok=False)
    stage_database = stage_dir / target_path.name
    try:
        config = _alembic_config(resource_root, _sqlite_url(stage_database))
        command.upgrade(config, "head")
        report = asyncio.run(_copy_database(source_url, stage_database))
        _sqlite_integrity(stage_database)
        # Publish atomically without overwriting a database created concurrently.
        # Windows rename fails if its destination exists. POSIX rename replaces it.
        if os.name == "nt":
            os.rename(stage_database, target_path)
        else:
            os.link(stage_database, target_path)
        report.update({
            "format": "kuractus-legacy-import-report",
            "format_version": 1,
            "completed_at": datetime.now(timezone.utc).isoformat(),
            "source_dialect": make_url(source_url).get_backend_name(),
            "target_database": str(target_path),
            "sqlite_integrity": "ok",
            "foreign_key_violations": 0,
            "source_database_modified": False,
            "original_postgresql_volume_preserved": True,
            "existing_workspace_files_preserved": Path(
                os.environ.get("AURA_WORKSPACE_ROOT", target_path.parent / "workspace")
            ).is_dir(),
            "existing_checkpoint_database_preserved": Path(
                os.environ.get("CHECKPOINT_DB_PATH", target_path.parent / "checkpoints" / "aura_checkpoints.db")
            ).is_file(),
            "credential_manager_entries_touched": False,
        })
        try:
            _write_report(report_path, report)
        except Exception:
            # The destination was absent before this operation. Remove only the
            # link we just published so a failed report cannot strand a target
            # that the UI will refuse to import over on retry.
            target_path.unlink(missing_ok=True)
            raise
        return report
    finally:
        try:
            stage_database.unlink(missing_ok=True)
            Path(str(stage_database) + "-wal").unlink(missing_ok=True)
            Path(str(stage_database) + "-shm").unlink(missing_ok=True)
        finally:
            stage_dir.rmdir()
