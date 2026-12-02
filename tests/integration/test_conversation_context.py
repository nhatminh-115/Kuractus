"""Exercise context compaction across the API, storage and the next model request."""

import asyncio
from datetime import timedelta

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.api.server import app
from app.db.base import Base
from app.db.models import MessageModel, RunModel, SessionModel, utc_now
from app.db.session import get_db, get_engine
from app.memory import compaction
from app.memory.context import ContextAssembler
from app.memory.service import SQLMemoryService
from app.models.router import model_router


@pytest.mark.asyncio
async def test_context_compaction_is_durable_and_consumed_once(tmp_path, monkeypatch):
    url = f"sqlite+aiosqlite:///{(tmp_path / 'context.db').as_posix()}"
    engine = get_engine(url)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    sessions = async_sessionmaker(engine, expire_on_commit=False)

    async def database():
        async with sessions() as db:
            yield db

    monkeypatch.setitem(app.dependency_overrides, get_db, database)
    start = utc_now() - timedelta(days=1)
    history = [
        MessageModel(
            id=f"message-{index:04d}",
            session_id="long-session",
            role="user" if index % 2 == 0 else "assistant",
            content=f"History {index:04d} " + ("known findings and decisions " * 40) + f"END {index:04d}",
            metadata_json={"privacy_policy": "public"},
            created_at=start + timedelta(seconds=index // 2),
        )
        for index in range(100)
    ]
    async with sessions() as db:
        db.add_all([SessionModel(id="long-session"), SessionModel(id="other-session")])
        await db.commit()
        db.add_all(history)
        db.add(RunModel(
            id="waiting-run",
            session_id="long-session",
            user_message="Keep this run record",
            status="waiting_for_routing_confirmation",
        ))
        await db.commit()

    inspect = "/v1/sessions/long-session/context"
    compact = inspect + "/compact"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.post(compact)).json()["availability"] == "active_run"
        async with sessions() as db:
            run = await db.get(RunModel, "waiting-run")
            run.status = "completed"
            await db.commit()
        before = (await client.get(inspect)).json()
        assert before["availability"] == "available"
        assert before["eligible_messages"] == 88
        for response in await asyncio.gather(client.post(compact), client.post(compact)):
            assert response.status_code == 200, response.text
            assert response.json()["compacted_messages"] == 88
        assert (await client.post("/v1/sessions/other-session/context/compact")).json()["availability"] == "too_short"
        assert (await client.post("/v1/sessions/missing/context/compact")).status_code == 404

        # Reopen the durable database with a fresh engine and connection pool.
        await engine.dispose()
        engine = get_engine(url)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        after = (await client.get(inspect)).json()
        assert after["availability"] == "up_to_date"
        assert after["retained_messages"] == 12
        assert after["before_estimated_tokens"] == before["estimated_tokens"]
        assert after["after_estimated_tokens"] == after["estimated_tokens"] < before["estimated_tokens"]
        transcript = (await client.get("/v1/sessions/long-session?message_page_size=100")).json()
        assert [(m["id"], m["content"]) for m in transcript["messages"]] == [(m.id, m.content) for m in history]
        response = await client.post("/v1/chat", json={
            "session_id": "long-session", "message": "Continue this discussion.",
            "client_turn_id": "post-compaction-turn", "execution_constraints": {},
        })
        assert response.status_code == 200, response.text

    provider = model_router.get_provider("mock")
    request = provider.call_history[-1]
    prompt_history = [message.content for message in request.messages]
    summaries = [text for text in prompt_history if text.startswith("Earlier conversation excerpts")]
    assert len(summaries) == 1 and "History 0000" in summaries[0]
    assert history[80].content not in prompt_history
    assert [text for text in prompt_history if text.startswith("History ")] == [message.content for message in history[-12:]]
    async with sessions() as db:
        run = await db.get(RunModel, "waiting-run")
        assert run.user_message == "Keep this run record"
        original = await db.get(MessageModel, history[0].id)
        assert original.content == history[0].content
    await engine.dispose()


@pytest.mark.asyncio
async def test_context_compaction_rolls_back_failed_write_and_keeps_private_history_local(
    async_client, test_db_session, monkeypatch,
):
    session_id = "private-history"
    test_db_session.add(SessionModel(id=session_id))
    await test_db_session.commit()
    start = utc_now() - timedelta(days=1)
    for index in range(24):
        test_db_session.add(MessageModel(
            id=f"private-{index:02d}", session_id=session_id,
            role="user" if index % 2 == 0 else "assistant",
            content=f"Private thread {index} " + "Context for the next request. " * 150,
            metadata_json={} if index == 0 else {"privacy_policy": "public"},
            created_at=start + timedelta(seconds=index),
        ))
    await test_db_session.commit()
    path = f"/v1/sessions/{session_id}/context"

    original = compaction._summarize

    async def fail_once(*args, **kwargs):
        monkeypatch.setattr(compaction, "_summarize", original)
        raise compaction.ContextSelectionError("Test failure")

    monkeypatch.setattr(compaction, "_summarize", fail_once)
    assert (await async_client.post(path + "/compact")).status_code == 400
    session = await test_db_session.get(SessionModel, session_id)
    assert compaction.checkpoint_for(session) is None
    assert (await async_client.post(path + "/compact")).json()["availability"] == "compacted"
    assembled = await ContextAssembler(SQLMemoryService(test_db_session)).assemble_context(session_id, "")
    assert assembled.privacy_requirement == "local_only"
    assert len(assembled.working_messages) == 13
    assert all(not message["content"].startswith("Private thread 0 ") for message in assembled.working_messages)
