"""Async SQLAlchemy database engine and session factory."""

from collections.abc import AsyncGenerator
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.core.settings import settings
from app.db.base import Base


def _configure_sqlite_connection(dbapi_connection, _connection_record) -> None:
    """Apply desktop SQLite durability and concurrency defaults per connection."""
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.execute("PRAGMA busy_timeout=5000")
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA synchronous=NORMAL")
    finally:
        cursor.close()


def get_engine(database_url: str | None = None) -> AsyncEngine:
    """Create async SQLAlchemy engine."""
    url = database_url or settings.DATABASE_URL
    engine = create_async_engine(
        url,
        echo=settings.DATABASE_ECHO,
        hide_parameters=True,
        future=True,
        connect_args={"timeout": 5} if url.startswith("sqlite") else {},
    )
    if engine.dialect.name == "sqlite":
        event.listen(engine.sync_engine, "connect", _configure_sqlite_connection)
    return engine


# Engine & Sessionmaker
engine = get_engine()
async_session_factory = async_sessionmaker(
    engine,
    class_=AsyncSession,
    expire_on_commit=False,
)


def configure_engine(database_url: str | None = None) -> AsyncEngine:
    """Reconfigure the global engine and async_session_factory with target or settings database URL."""
    global engine, async_session_factory
    engine = get_engine(database_url)
    async_session_factory = async_sessionmaker(
        engine,
        class_=AsyncSession,
        expire_on_commit=False,
    )
    return engine


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """Dependency for yielding an async database session per request."""
    async with async_session_factory() as session:
        try:
            yield session
        except Exception:
            await session.rollback()
            raise
        finally:
            await session.close()


async def init_db(database_url: str | None = None) -> None:
    """Verify connectivity and require the schema to have been installed by Alembic."""
    owns_engine = database_url is not None
    target_engine = get_engine(database_url) if owns_engine else engine
    try:
        async with target_engine.begin() as conn:
            await conn.execute(text("SELECT 1"))
            if target_engine.dialect.name == "sqlite":
                if settings.DESKTOP_MODE:
                    version_table = await conn.execute(text(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='alembic_version'"
                    ))
                    if version_table.scalar_one_or_none() is None:
                        raise RuntimeError(
                            "SQLite database schema is not initialized. Run Alembic migrations before starting the API."
                        )
                else:
                    # Preserve the in-memory/test and lightweight local SQLite workflow.
                    # Packaged desktop runs set DESKTOP_MODE and are always Alembic-managed.
                    await conn.run_sync(Base.metadata.create_all)
    finally:
        if owns_engine:
            await target_engine.dispose()


async def close_db() -> None:
    """Dispose the shared async engine during orderly application shutdown."""
    await engine.dispose()

