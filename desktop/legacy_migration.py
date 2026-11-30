"""Import an existing PostgreSQL desktop database into a new SQLite file.

The importer reads the source in a repeatable, read-only transaction. It never
updates or drops source tables, and publishes the SQLite file only if the target
path does not already exist.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import sqlite3
import uuid
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

from alembic import command
from alembic.config import Config
from sqlalchemy import Boolean, Date, DateTime, Float, Integer, JSON, Numeric, String, Text, Uuid, event, inspect, text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.engine import make_url

from app.db.base import Base
import app.db.models  # noqa: F401 - register all importable tables
from desktop.data_backup import APPLICATION_VERSION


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


def _source_schema_version(connection: Any, dialect: str) -> str | None:
    inspector = inspect(connection)
    if "alembic_version" not in inspector.get_table_names():
        return None
    preparer = connection.dialect.identifier_preparer
    table = preparer.quote("alembic_version")
    values = connection.execute(text(f"SELECT version_num FROM {table}")).scalars().all()
    if len(values) > 1:
        raise RuntimeError("Legacy database has multiple Alembic heads; the source schema is ambiguous.")
    return str(values[0]) if values else None


def _compatible_missing_columns(table: Any, source_columns: set[str]) -> list[str]:
    missing_required = []
    for column in table.columns:
        if column.name in source_columns:
            continue
        if column.primary_key or (
            not column.nullable
            and column.default is None
            and column.server_default is None
            and column.computed is None
        ):
            missing_required.append(column.name)
    return missing_required


def _column_family(column_type: Any) -> str:
    rendered = str(column_type).lower()
    type_name = type(column_type).__name__.lower()
    if "vector" in rendered or "vector" in type_name:
        return "vector"
    if isinstance(column_type, JSON) or "json" in rendered or "json" in type_name:
        return "json"
    if isinstance(column_type, DateTime) or "timestamp" in rendered or "datetime" in type_name:
        return "datetime"
    if isinstance(column_type, Date) or rendered == "date" or type_name == "date":
        return "date"
    if isinstance(column_type, Boolean) or "bool" in rendered or "bool" in type_name:
        return "boolean"
    if "uuid" in rendered or "uuid" in type_name or rendered.replace(" ", "") == "char(32)":
        return "uuid"
    if isinstance(column_type, Integer) or any(name in rendered for name in ("int", "serial")):
        return "integer"
    if isinstance(column_type, (Float, Numeric)) or any(name in rendered for name in ("float", "double", "real", "numeric", "decimal")):
        return "number"
    if isinstance(column_type, (String, Text)) or any(name in rendered for name in ("char", "text", "varchar", "string")):
        return "text"
    if "blob" in rendered or "bytea" in rendered or "binary" in rendered:
        return "binary"
    return type_name


async def _copy_database(
    source_url: str,
    target_path: Path,
    progress: dict[str, Any] | None = None,
) -> dict[str, Any]:
    progress = progress if progress is not None else {}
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
    skipped_objects: list[str] = []
    try:
        async with source_engine.connect() as source:
            transaction = await source.begin()
            try:
                if source.dialect.name == "postgresql":
                    await source.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
                def inspect_source(connection: Any) -> tuple[set[str], dict[str, set[str]], dict[str, dict[str, Any]], list[str], str | None, dict[str, int]]:
                    inspector = inspect(connection)
                    tables: set[str] = set()
                    columns: dict[str, set[str]] = {}
                    column_types: dict[str, dict[str, Any]] = {}
                    unsupported_schema_tables: list[str] = []
                    row_counts: dict[str, int] = {}
                    preparer = connection.dialect.identifier_preparer
                    schemas = inspector.get_schema_names() if connection.dialect.name == "postgresql" else [None]
                    for schema in schemas:
                        if schema in {"information_schema", "pg_catalog", "pg_toast"} or (schema or "").startswith("pg_"):
                            continue
                        table_names = inspector.get_table_names(schema=schema)
                        for name in table_names:
                            qualified = f"{schema}.{name}" if schema not in (None, "public") else name
                            quoted_table = preparer.quote(name) if schema is None else f"{preparer.quote(schema)}.{preparer.quote(name)}"
                            row_counts[qualified] = int(connection.execute(
                                text(f"SELECT COUNT(*) FROM {quoted_table}")
                            ).scalar_one())
                            if qualified != name:
                                unsupported_schema_tables.append(qualified)
                                continue
                            if name in columns:
                                raise RuntimeError(f"Legacy database contains ambiguous duplicate table {name}.")
                            tables.add(name)
                            metadata = inspector.get_columns(name, schema=schema)
                            columns[name] = {column["name"] for column in metadata}
                            column_types[name] = {column["name"]: column["type"] for column in metadata}
                        for view in inspector.get_view_names(schema=schema):
                            qualified = f"{schema}.{view}" if schema not in (None, "public") else view
                            skipped_objects.append(f"view:{qualified}")
                    return tables, columns, column_types, unsupported_schema_tables, _source_schema_version(connection, source.dialect.name), row_counts

                source_tables, source_columns, source_column_types, unsupported_schema_tables, source_schema_version, source_table_counts = await source.run_sync(inspect_source)
                skipped_objects.extend(f"unsupported-table:{name}" for name in unsupported_schema_tables)
                progress.update({
                    "source_schema_version": source_schema_version,
                    "source_row_counts": dict(source_table_counts),
                    "attempted_imported_row_counts": {},
                    "skipped_objects": skipped_objects,
                })
                progress["attempted_imported_row_counts"] = {name: 0 for name in source_table_counts}
                if unsupported_schema_tables:
                    raise RuntimeError(
                        "Legacy PostgreSQL contains tables outside the supported public schema: "
                        + ", ".join(sorted(unsupported_schema_tables))
                    )
                model_table_names = set(Base.metadata.tables)
                unsupported_tables = sorted(source_tables - model_table_names - IGNORED_SOURCE_TABLES)
                if unsupported_tables:
                    raise RuntimeError(
                        "Legacy PostgreSQL contains tables this application cannot safely import: "
                        + ", ".join(unsupported_tables)
                    )
                skipped_objects.extend(sorted(source_tables & IGNORED_SOURCE_TABLES))
                progress["skipped_objects"] = skipped_objects
                ignored_table_counts = {
                    name: count for name, count in source_table_counts.items()
                    if name in IGNORED_SOURCE_TABLES
                }

                async with target_engine.begin() as target:
                    await target.execute(text("PRAGMA defer_foreign_keys=ON"))
                    target_schema_version = await target.run_sync(_source_schema_version, "sqlite")
                    progress["target_schema_version"] = target_schema_version
                    target_schema_columns = await target.run_sync(
                        lambda connection: {
                            name: {column["name"]: column["type"] for column in inspect(connection).get_columns(name)}
                            for name in inspect(connection).get_table_names()
                        }
                    )
                    source_row_counts: dict[str, int] = {}
                    attempted_counts: dict[str, int] = {}
                    compatibility: dict[str, dict[str, Any]] = {}
                    for ignored_table, count in ignored_table_counts.items():
                        table_counts[ignored_table] = {"source": count, "imported": 0}
                        source_row_counts[ignored_table] = count
                        attempted_counts[ignored_table] = 0
                    for table in Base.metadata.sorted_tables:
                        table_name = table.name
                        if table_name not in source_tables:
                            target_count = int((await target.execute(
                                text(f"SELECT COUNT(*) FROM {target.dialect.identifier_preparer.quote(table_name)}")
                            )).scalar_one())
                            if target_count:
                                raise RuntimeError(f"SQLite staging table {table_name} was not empty before import.")
                            table_counts[table_name] = {"source": 0, "imported": 0}
                            source_row_counts[table_name] = 0
                            attempted_counts[table_name] = 0
                            continue
                        source_column_names = source_columns[table_name]
                        target_column_types = target_schema_columns[table_name]
                        model_columns = {column.name: column for column in table.columns}
                        target_column_names = set(target_column_types)
                        unmapped = sorted(source_column_names - (target_column_names & model_columns.keys()))
                        if unmapped:
                            raise RuntimeError(
                                f"Legacy table {table_name} has unmapped source column(s): " + ", ".join(unmapped)
                            )
                        missing_required = _compatible_missing_columns(table, source_column_names)
                        if missing_required:
                            raise RuntimeError(
                                f"Legacy table {table_name} is missing required target column(s): "
                                + ", ".join(missing_required)
                            )
                        incompatible = []
                        for name in sorted(source_column_names):
                            source_family = _column_family(source_column_types[table_name][name])
                            target_family = (
                                "uuid"
                                if name in model_columns and isinstance(model_columns[name].type, Uuid)
                                else _column_family(target_column_types[name])
                            )
                            if source_family != target_family and not (source_family == "vector" and target_family == "json"):
                                incompatible.append(f"{name} ({source_family} -> {target_family})")
                        if incompatible:
                            raise RuntimeError(
                                f"Legacy table {table_name} has columns incompatible with the SQLite schema: "
                                + ", ".join(incompatible)
                            )
                        selected_columns = [
                            column.name for column in table.columns
                            if column.name in source_column_names
                        ]
                        if not selected_columns:
                            raise RuntimeError(f"Legacy table {table_name} has no compatible columns.")
                        preparer = source.dialect.identifier_preparer
                        selected_sql = ", ".join(preparer.quote(name) for name in selected_columns)
                        table_sql = preparer.quote(table_name)
                        source_count = source_table_counts[table_name]
                        source_row_counts[table_name] = source_count
                        attempted_counts[table_name] = 0
                        # Keep the complete snapshot counts in failure reports even if
                        # schema validation stops midway through the table loop.
                        progress["source_row_counts"] = dict(source_table_counts)
                        progress["attempted_imported_row_counts"] = attempted_counts
                        compatibility[table_name] = {
                            "source_columns": sorted(source_column_names),
                            "target_columns": sorted(target_column_names),
                            "source_types": {name: _column_family(source_column_types[table_name][name]) for name in sorted(source_column_names)},
                            "target_types": {
                                name: (
                                    "uuid"
                                    if name in model_columns and isinstance(model_columns[name].type, Uuid)
                                    else _column_family(target_column_types[name])
                                )
                                for name in sorted(source_column_names)
                            },
                            "unmapped_source_columns": [],
                            "missing_required_target_columns": [],
                        }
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
                                    column_type = target_columns[column_name].type
                                    if isinstance(value, uuid.UUID) and not (
                                        isinstance(column_type, Uuid) and column_type.as_uuid
                                    ):
                                        values[column_name] = str(value)
                                        continue
                                    if source.dialect.name == "sqlite" and isinstance(column_type, JSON) and isinstance(value, str):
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
                                attempted_counts[table_name] = imported
                        if imported != source_count:
                            raise RuntimeError(
                                f"Legacy import row-count mismatch for {table_name}: "
                                f"read {imported} of {source_count}."
                            )
                        target_count = int((await target.execute(
                            text(f"SELECT COUNT(*) FROM {preparer.quote(table_name)}")
                        )).scalar_one())
                        if target_count != source_count:
                            raise RuntimeError(
                                f"SQLite row-count mismatch for {table_name}: wrote {target_count} of {source_count}."
                            )
                        table_counts[table_name] = {"source": source_count, "imported": target_count}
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
        "source_row_counts": {name: counts["source"] for name, counts in table_counts.items()},
        "imported_row_counts": {name: counts["imported"] for name, counts in table_counts.items()},
        "skipped_objects": sorted(set(skipped_objects)),
        "schema_compatibility": compatibility,
        "source_schema_version": progress.get("source_schema_version"),
        "target_schema_version": progress.get("target_schema_version"),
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
    progress: dict[str, Any] = {}
    try:
        config = _alembic_config(resource_root, _sqlite_url(stage_database))
        command.upgrade(config, "head")
        report = asyncio.run(_copy_database(source_url, stage_database, progress))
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
            "application_version": APPLICATION_VERSION,
            "status": "complete",
            "completed_at": datetime.now(timezone.utc).isoformat(),
            "source_dialect": make_url(source_url).get_backend_name(),
            "target_database": str(target_path),
            "sqlite_integrity": "ok",
            "foreign_key_violations": 0,
            "source_schema_version": report.get("source_schema_version"),
            "target_schema_version": report.get("target_schema_version"),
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
    except Exception as error:
        if report_path is not None:
            source_password = make_url(source_url).password or ""
            safe_error = str(error)
            if source_password:
                safe_error = safe_error.replace(source_password, "[redacted]")
                safe_error = safe_error.replace(make_url(source_url).render_as_string(hide_password=False), make_url(source_url).render_as_string(hide_password=True))
            safe_error = re.sub(r"(?i)(password\s*[=:]\s*)[^\s,;]+", r"\1[redacted]", safe_error)
            failed_report = {
                "format": "kuractus-legacy-import-report",
                "format_version": 1,
                "application_version": APPLICATION_VERSION,
                "status": "failed",
                "completed_at": datetime.now(timezone.utc).isoformat(),
                "source_dialect": make_url(source_url).get_backend_name(),
                "target_database": str(target_path),
                "source_schema_version": progress.get("source_schema_version"),
                "target_schema_version": progress.get("target_schema_version"),
                "source_row_counts": progress.get("source_row_counts", {}),
                "imported_row_counts": {name: 0 for name in progress.get("source_row_counts", {})},
                "attempted_imported_row_counts": progress.get("attempted_imported_row_counts", {}),
                "skipped_objects": progress.get("skipped_objects", []),
                "sqlite_integrity": "not_published",
                "foreign_key_violations": None,
                "source_database_modified": False,
                "original_postgresql_volume_preserved": True,
                "error": safe_error[:4000],
            }
            _write_report(report_path, failed_report)
        raise
    finally:
        try:
            stage_database.unlink(missing_ok=True)
            Path(str(stage_database) + "-wal").unlink(missing_ok=True)
            Path(str(stage_database) + "-shm").unlink(missing_ok=True)
        finally:
            stage_dir.rmdir()
