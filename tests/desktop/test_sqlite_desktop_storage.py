from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sqlite3
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect
from sqlalchemy import func, insert, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.db.base import Base
from app.db.models import MemoryModel, MessageModel, SessionModel
from app.db.session import get_engine
from desktop.data_backup import create_backup, restore_backup
from desktop.legacy_migration import import_legacy_database
from desktop.sidecar_entry import legacy_source_url_with_password
from desktop.sqlite_migrations import run_desktop_migrations


REPO_ROOT = Path(__file__).resolve().parents[2]


def _sqlite_async_url(path: Path) -> str:
    return f"sqlite+aiosqlite:///{path.resolve().as_posix()}"


def _upgrade(path: Path, revision: str = "head") -> None:
    config = Config(str(REPO_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(REPO_ROOT / "migrations"))
    config.set_main_option("sqlalchemy.url", _sqlite_async_url(path))
    command.upgrade(config, revision)


def _seed_chat(path: Path) -> None:
    engine = create_engine(f"sqlite:///{path.resolve().as_posix()}")
    now = datetime.now(timezone.utc)
    with Session(engine) as session:
        session.add_all([
            SessionModel(
                id="legacy-session",
                title="Legacy conversation",
                metadata_json={"origin": "synthetic fixture"},
                created_at=now,
                updated_at=now,
            ),
            MessageModel(
                id="legacy-message",
                session_id="legacy-session",
                role="user",
                content="Preserve this message",
                metadata_json={"source": "isolated test"},
                created_at=now,
            ),
        ])
        session.commit()
    engine.dispose()


def _seed_initial_chat(path: Path) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with sqlite3.connect(path) as connection:
        connection.execute(
            "INSERT INTO sessions (id, title, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            ("legacy-session", "Legacy conversation", "{}", now, now),
        )
        connection.execute(
            "INSERT INTO messages (id, session_id, role, content, token_count, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            ("legacy-message", "legacy-session", "user", "Preserve this message", None, now),
        )


def test_import_from_postgres_preserves_source_and_round_trips_vector_and_json(tmp_path):
    configured_url = os.environ.get("AURA_POSTGRES_TEST_URL") or os.environ.get("POSTGRES_TEST_URL")
    if not configured_url:
        pytest.skip("Dedicated PostgreSQL test service is not configured.")

    admin_url = make_url(configured_url)
    database = f"kuractus_import_test_{uuid.uuid4().hex}"
    source_url = admin_url.set(database=database)
    session_id, memory_id = str(uuid.uuid4()), str(uuid.uuid4())
    when = datetime(2026, 1, 12, 8, 30, 45, 123456, tzinfo=timezone.utc)
    embedding = [0.25, -0.5] + [0.0] * 1534

    async def manage_test_database(create: bool) -> None:
        engine = create_async_engine(admin_url, isolation_level="AUTOCOMMIT")
        try:
            async with engine.connect() as connection:
                if create:
                    await connection.execute(text(f'CREATE DATABASE "{database}"'))
                else:
                    await connection.execute(text(f'DROP DATABASE "{database}"'))
        finally:
            await engine.dispose()

    async def snapshot_source(seed: bool = False):
        engine = create_async_engine(source_url)
        try:
            async with engine.begin() as connection:
                if seed:
                    await connection.execute(insert(SessionModel).values(
                        id=session_id, title="Legacy PostgreSQL conversation",
                        metadata_json="legacy scalar JSON", created_at=when, updated_at=when,
                    ))
                    await connection.execute(insert(MemoryModel).values(
                        id=memory_id, session_id=session_id, memory_type="semantic",
                        content="Keep the embedding", embedding=embedding, embedding_dim=1536,
                        metadata_json={"tags": ["retained", 1]}, created_at=when, updated_at=when,
                    ))
                # The PostgreSQL fixture deliberately stays on revision 026.
                # Reflect the old source rather than querying tables added
                # only by the desktop target's newer schema.
                tables = await connection.run_sync(lambda conn: inspect(conn).get_table_names())
                return {
                    name: (await connection.execute(
                        text(f'SELECT row_to_json(source_row)::text FROM "{name}" AS source_row ORDER BY 1')
                    )).scalars().all()
                    for name in sorted(tables)
                }
        finally:
            await engine.dispose()

    asyncio.run(manage_test_database(create=True))
    try:
        config = Config(str(REPO_ROOT / "alembic.ini"))
        config.set_main_option("script_location", str(REPO_ROOT / "migrations"))
        password_url = source_url.render_as_string(hide_password=False)
        config.set_main_option("sqlalchemy.url", password_url.replace("%", "%%"))
        command.upgrade(config, "026_chat_turn_idempotency")
        before = asyncio.run(snapshot_source(seed=True))
        target = tmp_path / "kuractus.sqlite3"
        report = import_legacy_database(password_url, target, REPO_ROOT)
        assert len(before) == 18
        target_only = set(Base.metadata.tables) - before.keys()
        assert target_only == {"deepseek_message_state"}
        assert report["source_row_counts"] == {
            **{name: len(rows) for name, rows in before.items()},
            **dict.fromkeys(target_only, 0),
        }
        assert report["imported_row_counts"] == {
            **{name: len(rows) if name != "alembic_version" else 0 for name, rows in before.items()},
            **dict.fromkeys(target_only, 0),
        }
        assert asyncio.run(snapshot_source()) == before
        with sqlite3.connect(target) as connection:
            metadata, created = connection.execute(
                "SELECT metadata_json, created_at FROM sessions WHERE id = ?", (session_id,),
            ).fetchone()
            assert json.loads(metadata) == "legacy scalar JSON"
            assert datetime.fromisoformat(created).replace(tzinfo=timezone.utc) == when
            linked_session, vector, metadata = connection.execute(
                "SELECT session_id, embedding, metadata_json FROM memories WHERE id = ?", (memory_id,),
            ).fetchone()
            assert linked_session == session_id
            assert json.loads(vector) == embedding
            assert json.loads(metadata) == {"tags": ["retained", 1]}
            assert connection.execute("PRAGMA integrity_check").fetchone() == ("ok",)
            assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        asyncio.run(manage_test_database(create=False))


@pytest.mark.asyncio
async def test_init_db_requires_alembic_and_does_not_create_schema(tmp_path, monkeypatch):
    from app.db.session import init_db
    from app.core.settings import settings

    monkeypatch.setattr(settings, "DESKTOP_MODE", True)

    database = tmp_path / "unmigrated.sqlite3"
    with pytest.raises(RuntimeError, match="Run Alembic migrations"):
        await init_db(_sqlite_async_url(database))
    with sqlite3.connect(database) as connection:
        tables = {
            row[0]
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
    assert "alembic_version" not in tables
    assert "sessions" not in tables


@pytest.mark.asyncio
async def test_non_desktop_sqlite_init_keeps_the_local_test_workflow(tmp_path, monkeypatch):
    from app.db.session import init_db
    from app.core.settings import settings

    monkeypatch.setattr(settings, "DESKTOP_MODE", False)
    database = tmp_path / "local-test.sqlite3"
    await init_db(_sqlite_async_url(database))
    with sqlite3.connect(database) as connection:
        tables = {
            row[0]
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
    assert "sessions" in tables
    assert "alembic_version" not in tables


@pytest.mark.asyncio
async def test_sqlite_engine_enables_wal_foreign_keys_and_writer_timeout(tmp_path):
    engine = get_engine(_sqlite_async_url(tmp_path / "pragmas.sqlite3"))
    try:
        async with engine.connect() as connection:
            assert (await connection.exec_driver_sql("PRAGMA foreign_keys")).scalar_one() == 1
            assert (await connection.exec_driver_sql("PRAGMA journal_mode")).scalar_one().lower() == "wal"
            assert (await connection.exec_driver_sql("PRAGMA busy_timeout")).scalar_one() == 5000
            assert (await connection.exec_driver_sql("PRAGMA synchronous")).scalar_one() == 1
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_concurrent_sqlite_writers_wait_and_commit_without_losing_rows(tmp_path):
    database = tmp_path / "concurrent.sqlite3"
    await asyncio.to_thread(_upgrade, database)
    engine = get_engine(_sqlite_async_url(database))
    factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    now = datetime.now(timezone.utc)

    async def insert_session(index: int) -> None:
        async with factory.begin() as session:
            await session.execute(insert(SessionModel).values(
                id=f"concurrent-{index}",
                title=f"Concurrent {index}",
                metadata_json={},
                created_at=now,
                updated_at=now,
            ))
            await asyncio.sleep(0.02)

    try:
        await asyncio.gather(*(insert_session(index) for index in range(4)))
        async with factory() as session:
            count = await session.scalar(select(func.count()).select_from(SessionModel))
        assert count == 4
    finally:
        await engine.dispose()


def test_legacy_source_password_is_url_encoded_without_changing_credentials():
    password = "p@ss:/#? with spaces"
    source_url = legacy_source_url_with_password(
        "postgresql+asyncpg://aura_desktop@127.0.0.1:15432/aura_desktop",
        password,
    )
    from sqlalchemy.engine import make_url

    parsed = make_url(source_url)
    assert parsed.password == password
    assert "%40" in source_url and "%2F" in source_url and "%23" in source_url


def test_sqlite_schema_upgrade_keeps_a_verified_pre_migration_copy(tmp_path):
    database = tmp_path / "app.sqlite3"
    safety = tmp_path / "migration-safety"
    _upgrade(database, "001_initial_schema")
    _seed_initial_chat(database)

    report = run_desktop_migrations(
        _sqlite_async_url(database),
        REPO_ROOT,
        safety,
    )

    assert report["previous_schema_version"] == "001_initial_schema"
    assert report["database_schema_version"]
    backup_path = Path(str(report["safety_backup"]))
    assert backup_path.is_file()
    with sqlite3.connect(backup_path) as backup:
        assert backup.execute("SELECT title FROM sessions WHERE id='legacy-session'").fetchone()[0] == "Legacy conversation"
        assert backup.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    with sqlite3.connect(database) as migrated:
        assert migrated.execute("SELECT title FROM sessions WHERE id='legacy-session'").fetchone()[0] == "Legacy conversation"
        assert migrated.execute("PRAGMA foreign_key_check").fetchall() == []


def test_legacy_import_is_read_only_verified_and_will_not_overwrite_sqlite(tmp_path):
    source = tmp_path / "synthetic-legacy.sqlite3"
    target = tmp_path / "kuractus.sqlite3"
    report_path = tmp_path / "migration-reports" / "import.json"
    _upgrade(source)
    _seed_chat(source)
    source_hash = hashlib.sha256(source.read_bytes()).hexdigest()

    report = import_legacy_database(
        _sqlite_async_url(source),
        target,
        REPO_ROOT,
        report_path,
    )

    assert target.is_file()
    assert report["source_database_modified"] is False
    assert report["foreign_key_violations"] == 0
    assert report["table_counts"]["sessions"] == {"source": 1, "imported": 1}
    assert report["table_counts"]["messages"] == {"source": 1, "imported": 1}
    assert report["source_row_counts"] == {
        table: counts["source"] for table, counts in report["table_counts"].items()
    }
    assert report["imported_row_counts"] == {
        table: counts["imported"] for table, counts in report["table_counts"].items()
    }
    assert report["source_row_counts"]["alembic_version"] == 1
    assert report["imported_row_counts"]["alembic_version"] == 0
    assert "alembic_version" in report["skipped_objects"]
    assert report["source_schema_version"]
    assert report["target_schema_version"]
    assert set(report["table_counts"]) == set(Base.metadata.tables) | {"alembic_version"}
    assert len(report["schema_compatibility"]) == len(report["table_counts"]) - 1
    assert report["schema_compatibility"]["sessions"]["source_types"] == report["schema_compatibility"]["sessions"]["target_types"]
    assert hashlib.sha256(source.read_bytes()).hexdigest() == source_hash
    saved_report = json.loads(report_path.read_text(encoding="utf-8"))
    assert saved_report["status"] == "complete"
    assert saved_report["application_version"] == "0.4.0"
    assert saved_report["original_postgresql_volume_preserved"] is True
    assert saved_report["sqlite_integrity"] == "ok"
    assert saved_report["foreign_key_violations"] == 0
    with sqlite3.connect(target) as imported:
        assert imported.execute("SELECT content FROM messages WHERE id='legacy-message'").fetchone()[0] == "Preserve this message"
        assert imported.execute("PRAGMA foreign_key_check").fetchall() == []

    before_retry_hash = hashlib.sha256(target.read_bytes()).hexdigest()
    with pytest.raises(RuntimeError, match="will not overwrite"):
        import_legacy_database(_sqlite_async_url(source), target, REPO_ROOT)
    assert hashlib.sha256(target.read_bytes()).hexdigest() == before_retry_hash


def test_legacy_import_rejects_unmapped_columns_writes_report_and_retries(tmp_path):
    source = tmp_path / "legacy-with-extra-column.sqlite3"
    target = tmp_path / "kuractus.sqlite3"
    report_path = tmp_path / "migration-reports" / "import.json"
    _upgrade(source)
    _seed_chat(source)
    with sqlite3.connect(source) as connection:
        connection.execute("ALTER TABLE sessions ADD COLUMN unmapped_payload TEXT")
        connection.execute("UPDATE sessions SET unmapped_payload='meaningful data'")
        connection.commit()
    source_hash = hashlib.sha256(source.read_bytes()).hexdigest()

    with pytest.raises(RuntimeError, match="unmapped source column"):
        import_legacy_database(_sqlite_async_url(source), target, REPO_ROOT, report_path)

    failure_report = json.loads(report_path.read_text(encoding="utf-8"))
    assert failure_report["status"] == "failed"
    assert failure_report["source_row_counts"]["sessions"] == 1
    assert failure_report["imported_row_counts"]["sessions"] == 0
    assert not target.exists()
    assert hashlib.sha256(source.read_bytes()).hexdigest() == source_hash

    with sqlite3.connect(source) as connection:
        connection.execute("ALTER TABLE sessions DROP COLUMN unmapped_payload")
        connection.commit()
    repaired_source_hash = hashlib.sha256(source.read_bytes()).hexdigest()
    report = import_legacy_database(_sqlite_async_url(source), target, REPO_ROOT, report_path)
    assert report["status"] == "complete"
    assert report["table_counts"]["messages"] == {"source": 1, "imported": 1}
    assert hashlib.sha256(source.read_bytes()).hexdigest() == repaired_source_hash


def test_sqlite_backup_restore_checksums_and_restores_files_and_both_databases(tmp_path, monkeypatch):
    local_data = tmp_path / "AURA"
    database = local_data / "kuractus.sqlite3"
    checkpoints = local_data / "checkpoints" / "aura_checkpoints.db"
    workspace = local_data / "workspace"
    configuration = tmp_path / "Roaming" / "AURA"
    local_data.mkdir(parents=True)
    checkpoints.parent.mkdir(parents=True)
    workspace.mkdir(parents=True)
    configuration.mkdir(parents=True)
    _upgrade(database)
    _seed_chat(database)
    connection = sqlite3.connect(checkpoints)
    try:
        connection.execute("CREATE TABLE checkpoint_sample (id TEXT PRIMARY KEY, value TEXT)")
        connection.execute("INSERT INTO checkpoint_sample VALUES ('one', 'before')")
        connection.commit()
    finally:
        connection.close()
    (workspace / "note.md").write_text("backup version", encoding="utf-8")
    (configuration / "desktop-preferences.json").write_text(
        '{"provider":"unconfigured","web_search_enabled":true}', encoding="utf-8",
    )
    file_id = "c725577e-9052-4592-8b0e-a22f801ba972"
    library = local_data / "library-blobs"
    library.mkdir()
    (library / file_id).write_bytes(b"imported binary\x00file")
    mcp = b'{"mcpServers":{"project":{"command":"local-tool","enabled":true}}}'
    (configuration / "mcp_servers.json").write_bytes(mcp)

    monkeypatch.setenv("DATABASE_URL", _sqlite_async_url(database))
    monkeypatch.setenv("AURA_DESKTOP_LOCAL_DATA_DIR", str(local_data))
    monkeypatch.setenv("AURA_WORKSPACE_ROOT", str(workspace))
    monkeypatch.setenv("CHECKPOINT_DB_PATH", str(checkpoints))
    monkeypatch.setenv("AURA_DESKTOP_CONFIG_DIR", str(configuration))
    monkeypatch.setenv("TAVILY_API_KEY", "synthetic-credential-must-not-enter-backup")
    backup_path = tmp_path / "verified.aurabackup"
    result = create_backup(backup_path)

    assert result["backup_format_version"] == 3
    with zipfile.ZipFile(backup_path) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["application_version"] == "0.4.0"
        assert manifest["database_schema_version"]
        assert "database/kuractus.sqlite3" in archive.namelist()
        assert "database/aura_checkpoints.db" in archive.namelist()
        assert archive.read(f"library-blobs/{file_id}") == b"imported binary\x00file"
        assert archive.read("config/mcp_servers.json") == mcp
        assert json.loads(archive.read("config/desktop-preferences.json"))["web_search_enabled"] is True
        assert all(b"synthetic-credential-must-not-enter-backup" not in archive.read(name) for name in archive.namelist())

    engine = create_engine(f"sqlite:///{database.resolve().as_posix()}")
    with Session(engine) as session:
        session.execute(
            SessionModel.__table__.update()
            .where(SessionModel.id == "legacy-session")
            .values(title="Changed after backup")
        )
        session.commit()
    engine.dispose()
    connection = sqlite3.connect(checkpoints)
    try:
        connection.execute("UPDATE checkpoint_sample SET value='changed'")
        connection.commit()
    finally:
        connection.close()
    (workspace / "note.md").write_text("changed after backup", encoding="utf-8")
    (configuration / "desktop-preferences.json").write_text('{"provider":"changed"}', encoding="utf-8")

    restored = restore_backup(backup_path)

    assert restored["restored"] is True
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT title FROM sessions WHERE id='legacy-session'").fetchone()[0] == "Legacy conversation"
        assert connection.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    with sqlite3.connect(checkpoints) as connection:
        assert connection.execute("SELECT value FROM checkpoint_sample WHERE id='one'").fetchone()[0] == "before"
    assert (workspace / "note.md").read_text(encoding="utf-8") == "backup version"
    assert json.loads((configuration / "desktop-preferences.json").read_text(encoding="utf-8"))["provider"] == "unconfigured"
    assert Path(restored["safety_backup"]).is_file()

    other = tmp_path / "second-profile"
    other_config = tmp_path / "second-profile-config"
    monkeypatch.setenv("DATABASE_URL", _sqlite_async_url(other / "kuractus.sqlite3"))
    monkeypatch.setenv("AURA_DESKTOP_LOCAL_DATA_DIR", str(other))
    monkeypatch.setenv("AURA_WORKSPACE_ROOT", str(other / "workspace"))
    monkeypatch.setenv("CHECKPOINT_DB_PATH", str(other / "checkpoints" / "aura_checkpoints.db"))
    monkeypatch.setenv("AURA_DESKTOP_CONFIG_DIR", str(other_config))
    assert restore_backup(backup_path)["restored"]
    assert (other / "library-blobs" / file_id).read_bytes() == b"imported binary\x00file"
    assert (other_config / "mcp_servers.restored.json").read_bytes() == mcp
    assert not (other_config / "mcp_servers.json").exists()



@pytest.mark.parametrize("missing_component", ["application_database", "checkpoint_database", "corrupt_application_database"])
def test_restore_backup_recovers_when_current_sqlite_component_is_missing(tmp_path, monkeypatch, missing_component):
    local_data = tmp_path / "AURA"
    database = local_data / "kuractus.sqlite3"
    checkpoints = local_data / "checkpoints" / "aura_checkpoints.db"
    workspace = local_data / "workspace"
    configuration = tmp_path / "Roaming" / "AURA"
    local_data.mkdir(parents=True)
    checkpoints.parent.mkdir(parents=True)
    workspace.mkdir(parents=True)
    configuration.mkdir(parents=True)
    _upgrade(database)
    _seed_chat(database)

    checkpoint_connection = sqlite3.connect(checkpoints)
    try:
        checkpoint_connection.execute("CREATE TABLE checkpoint_sample (id TEXT PRIMARY KEY, value TEXT)")
        checkpoint_connection.execute("INSERT INTO checkpoint_sample VALUES ('one', 'backup state')")
        checkpoint_connection.commit()
    finally:
        checkpoint_connection.close()

    (workspace / "note.md").write_text("backup workspace", encoding="utf-8")
    (configuration / "desktop-preferences.json").write_text('{"provider":"backup"}', encoding="utf-8")
    monkeypatch.setenv("DATABASE_URL", _sqlite_async_url(database))
    monkeypatch.setenv("AURA_DESKTOP_LOCAL_DATA_DIR", str(local_data))
    monkeypatch.setenv("AURA_WORKSPACE_ROOT", str(workspace))
    monkeypatch.setenv("CHECKPOINT_DB_PATH", str(checkpoints))
    monkeypatch.setenv("AURA_DESKTOP_CONFIG_DIR", str(configuration))

    backup_path = tmp_path / "recovery-source.aurabackup"
    create_backup(backup_path)
    (workspace / "note.md").write_text("pre-restore workspace", encoding="utf-8")
    if missing_component == "application_database":
        database.unlink()
    elif missing_component == "checkpoint_database":
        checkpoints.unlink()
    else:
        database.write_bytes(b"not a SQLite database")

    restored = restore_backup(backup_path)

    assert restored["restored"] is True
    assert restored["safety_backup"] is None
    assert restored["safety_backup_skipped_reason"]
    recovery_snapshot = Path(restored["recovery_snapshot"])
    assert recovery_snapshot.is_dir()
    assert (recovery_snapshot / "workspace" / "note.md").read_text(encoding="utf-8") == "pre-restore workspace"
    with sqlite3.connect(database) as connection:
        assert connection.execute(
            "SELECT title FROM sessions WHERE id='legacy-session'"
        ).fetchone()[0] == "Legacy conversation"
        assert connection.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    with sqlite3.connect(checkpoints) as connection:
        assert connection.execute(
            "SELECT value FROM checkpoint_sample WHERE id='one'"
        ).fetchone()[0] == "backup state"
