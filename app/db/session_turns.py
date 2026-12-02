"""Serialize conversation context writes with durable run admission."""

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import SessionModel


async def lock_session_turns(db: AsyncSession, session_id: str) -> bool:
    # A no-op update acquires the session row lock on PostgreSQL and the
    # writer lock on SQLite. Callers hold it only through the current transaction.
    result = await db.execute(
        update(SessionModel)
        .where(SessionModel.id == session_id)
        .values(updated_at=SessionModel.updated_at)
        .returning(SessionModel.id)
        .execution_options(synchronize_session=False)
    )
    return result.scalar_one_or_none() is not None
