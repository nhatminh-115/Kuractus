"""Windows packaged entrypoint for the existing Kuractus API runtime."""

from __future__ import annotations

from contextlib import closing
import argparse
import asyncio
import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path
from typing import Any

from sqlalchemy.engine import make_url


def resource_root() -> Path:
    bundle = getattr(sys, "_MEIPASS", None)
    return Path(bundle) if bundle else Path(__file__).resolve().parents[1]


def embedding_model_path() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent / "embedding"
    return Path(__file__).resolve().parent / "src-tauri" / "binaries" / "embedding"


def desktop_shutdown_route_registered(app: Any) -> bool:
    operations = app.openapi().get("paths", {}).get("/v1/internal/desktop/shutdown", {})
    return isinstance(operations, dict) and "post" in operations


def legacy_source_url_with_password(source_url: str, password: str | None) -> str:
    parsed_url = make_url(source_url)
    if password is not None and parsed_url.get_backend_name() == "postgresql":
        return parsed_url.set(password=password).render_as_string(hide_password=False)
    return source_url


def desktop_runtime_self_test(root: Path) -> None:
    """Exercise the packaged SQLite migrations, semantic store and checkpoint runtime."""
    with tempfile.TemporaryDirectory(prefix="kuractus-desktop-self-test-") as directory:
        data_root = Path(directory)
        database = data_root / "kuractus.sqlite3"
        checkpoints = data_root / "checkpoints" / "aura_checkpoints.db"
        database_url = f"sqlite+aiosqlite:///{database.as_posix()}"
        os.environ.update({
            "DATABASE_URL": database_url,
            "AURA_DESKTOP_LOCAL_DATA_DIR": str(data_root),
            "AURA_DESKTOP_CONFIG_DIR": str(data_root / "config"),
            "AURA_WORKSPACE_ROOT": str(data_root / "workspace"),
            "CHECKPOINT_DB_PATH": str(checkpoints),
            "DESKTOP_MODE": "true",
            "AURA_API_TOKEN": "kuractus-self-test-token-0123456789",
            "MODEL_PROVIDER": "unconfigured",
            "EMBEDDING_PROVIDER": "local",
            "LOCAL_EMBEDDING_MODEL_DIR": str(embedding_model_path()),
        })

        from desktop.sqlite_migrations import run_desktop_migrations

        migration = run_desktop_migrations(
            database_url,
            root,
            data_root / "migration-safety",
        )

        from app.api.server import create_app
        from app.core.settings import settings

        if not desktop_shutdown_route_registered(create_app()):
            raise RuntimeError("Packaged desktop shutdown route is missing.")
        if settings.DATABASE_URL != database_url:
            raise RuntimeError("Packaged API did not use the temporary SQLite database.")

        async def verify_runtime() -> None:
            from sqlalchemy.ext.asyncio import async_sessionmaker

            from app.db.models import MemoryModel
            from app.db.session import close_db, get_engine, init_db
            from app.memory.stores.sqlite_store import SqliteSemanticStore
            from app.memory.embeddings.router import embedding_router
            from app.orchestrator.graph import (
                close_checkpointer,
                init_checkpointer,
                is_checkpointer_available,
            )

            await init_db(database_url)
            engine = get_engine(database_url)
            try:
                factory = async_sessionmaker(engine, expire_on_commit=False)
                async with factory() as session:
                    store = SqliteSemanticStore(session)
                    passages = ["A backup lets people recover important files.", "Ripe mangoes have yellow flesh."]
                    results = await embedding_router.embed(passages, privacy_requirement="local_only")
                    for passage, vector in zip(passages, results.embeddings, strict=True):
                        await store.store(MemoryModel(
                            memory_type="semantic", content=passage, embedding=vector,
                            embedding_model=results.model, embedding_dim=results.dimension, is_active=True,
                        ))
                    query = await embedding_router.embed_query(
                        "Làm sao khôi phục tệp từ bản sao lưu?", privacy_requirement="local_only",
                    )
                    matches = await store.search(
                        query_vector=query, embedding_model=results.model, embedding_dim=results.dimension, limit=2,
                    )
                    if len(matches) != 2 or matches[0][0].content != passages[0] or matches[0][1] <= matches[1][1]:
                        raise RuntimeError("Packaged SQLite semantic retrieval failed.")
            finally:
                await engine.dispose()

            await init_checkpointer(checkpoints)
            if not await is_checkpointer_available():
                raise RuntimeError("Packaged SQLite checkpoint storage is unavailable.")
            await close_checkpointer()
            await init_checkpointer(checkpoints)
            if not await is_checkpointer_available():
                raise RuntimeError("Packaged SQLite checkpoint storage did not reopen.")
            await close_checkpointer()
            await close_db()

        asyncio.run(verify_runtime())
        with closing(sqlite3.connect(database)) as connection:
            if connection.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                raise RuntimeError("Packaged SQLite database integrity check failed.")
        if not checkpoints.is_file():
            raise RuntimeError("Packaged LangGraph checkpoint file was not created.")
        print(json.dumps({
            "status": "ok",
            "application_database": "sqlite",
            "alembic_schema_version": migration["database_schema_version"],
            "semantic_memory": "local-multilingual-e5-stored-and-retrieved",
            "checkpoint_storage": "created-and-reopened",
            "docker_required": False,
        }))


def migrate() -> int:
    import os
    from desktop.sqlite_migrations import run_desktop_migrations

    root = resource_root()
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        from app.core.settings import settings

        database_url = settings.DATABASE_URL
    local_data = Path(os.environ.get("AURA_DESKTOP_LOCAL_DATA_DIR", Path.cwd()))
    report = run_desktop_migrations(
        database_url,
        root,
        local_data / "migration-safety",
    )
    print(json.dumps(report))
    return 0


async def serve(host: str, port: int) -> None:
    os.environ["EMBEDDING_PROVIDER"] = "local"
    os.environ.setdefault("LOCAL_EMBEDDING_MODEL_DIR", str(embedding_model_path()))
    if os.environ.get("RESEARCH_PROVIDER_MODE") != "live":
        os.environ["RESEARCH_PROVIDER_MODE"] = "offline"
    import uvicorn
    from app.core.settings import settings

    # Read the credential from the parent-supplied environment once. MCP
    # interpolation and subprocesses must never gain access to it.
    if os.environ.pop("TAVILY_API_KEY", None) is None:
        settings.TAVILY_API_KEY = None

    from app.api.server import app

    server = uvicorn.Server(uvicorn.Config(app, host=host, port=port, log_level="info", access_log=False))
    server_task = asyncio.create_task(server.serve())
    shutdown_event = app.state.desktop_shutdown_event
    await shutdown_event.wait()
    server.should_exit = True
    await server_task


def main() -> int:
    parser = argparse.ArgumentParser(prog="kuractus-api")
    parser.add_argument("--desktop-migrate", action="store_true")
    parser.add_argument("--desktop-serve", action="store_true")
    parser.add_argument("--desktop-self-test", action="store_true")
    parser.add_argument("--desktop-backup", type=Path)
    parser.add_argument("--desktop-restore", type=Path)
    parser.add_argument("--desktop-import-legacy", action="store_true")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=17890)
    args = parser.parse_args()

    if args.desktop_migrate:
        return migrate()
    if args.desktop_self_test:
        root = resource_root()
        required = [root / "alembic.ini", root / "migrations" / "env.py"]
        missing = [str(path) for path in required if not path.exists()]
        if missing:
            raise SystemExit(f"Packaged Kuractus runtime is incomplete: {', '.join(missing)}")
        desktop_runtime_self_test(root)
        return 0
    if args.desktop_backup:
        from desktop.data_backup import create_backup

        print(json.dumps(create_backup(args.desktop_backup)))
        return 0
    if args.desktop_restore:
        from desktop.data_backup import restore_backup

        print(json.dumps(restore_backup(args.desktop_restore)))
        return 0
    if args.desktop_import_legacy:
        import os
        from desktop.legacy_migration import import_legacy_database

        source_url = os.environ.get("LEGACY_DATABASE_URL")
        target_url = os.environ.get("DATABASE_URL", "")
        if not source_url:
            raise SystemExit("Legacy PostgreSQL connection is not configured.")
        legacy_password = os.environ.pop("LEGACY_DATABASE_PASSWORD", None)
        source_url = legacy_source_url_with_password(source_url, legacy_password)

        target_url_parts = make_url(target_url)
        if target_url_parts.get_backend_name() != "sqlite" or not target_url_parts.database:
            raise SystemExit("Desktop import target must be a persistent SQLite file.")
        target_path = Path(target_url_parts.database)
        report_path = Path(os.environ["AURA_DESKTOP_LOCAL_DATA_DIR"]) / "migration-reports" / "legacy-postgresql-import.json"
        report = import_legacy_database(
            source_url,
            target_path,
            resource_root(),
            report_path,
        )
        print(json.dumps(report))
        return 0
    if args.desktop_serve:
        asyncio.run(serve(args.host, args.port))
        return 0
    parser.error("Kuractus Desktop invokes this executable with a desktop mode.")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
