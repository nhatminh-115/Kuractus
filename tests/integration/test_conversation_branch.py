"""Forked conversations have an independent transcript, runtime and graph."""

import asyncio

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.api.server import app
from app.db.base import Base
from app.db.models import MessageModel, RunModel, SessionModel, WorkspaceEdgeModel, WorkspaceLayoutModel, WorkspaceObjectModel
from app.db.session import get_db, get_engine
from app.memory.service import SQLMemoryService
from app.models.router import model_router


async def test_branch_deduplicates_and_deletes_without_affecting_source(tmp_path, monkeypatch):
    engine = get_engine(f"sqlite+aiosqlite:///{(tmp_path / 'branches.db').as_posix()}")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    async def database():
        async with factory() as db:
            yield db

    monkeypatch.setitem(app.dependency_overrides, get_db, database)
    async with factory() as db:
        db.add(SessionModel(id="original", title="Planning", project_name="Workspace"))
        await db.commit()
        memory = SQLMemoryService(db)
        for role, content in [("user", "Original question"), ("assistant", "Fork answer"), ("user", "Later private discussion")]:
            message = await memory.save_message("original", role, content, metadata={"privacy_policy": "public"})
            if role == "assistant":
                fork = message.id
        wrong_fork = message.id

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        create = "/v1/sessions/original/branches"
        responses = await asyncio.gather(*(client.post(create, json={"message_id": fork}) for _ in range(3)))
        assert all(response.status_code == 200 for response in responses), [response.text for response in responses]
        ids = {response.json()["id"] for response in responses}
        branch_id, = ids
        assert branch_id != "original"
        branch = f"/v1/sessions/{branch_id}"
        assert (await client.post(f"{branch}/branches", json={"message_id": wrong_fork})).status_code == 404
        history = (await client.get(branch)).json()["messages"]
        assert [item["content"] for item in history] == ["Original question", "Fork answer"]
        assert all(item["run_id"] is None for item in history)

        new_turn = await client.post("/v1/chat", json={
            "session_id": branch_id, "project_name": "Workspace",
            "message": "Continue the branch", "client_turn_id": "branch-next",
        })
        assert new_turn.status_code == 200, new_turn.text
        request = model_router.get_provider("mock").call_history[-1]
        context = [message.content for message in request.messages]
        assert "Fork answer" in context
        assert "Later private discussion" not in context
        assert "Continue the branch" not in [item["content"] for item in (await client.get("/v1/sessions/original")).json()["messages"]]

        async with factory() as db:
            marker = await db.scalar(select(WorkspaceObjectModel).where(
                WorkspaceObjectModel.session_id == branch_id, WorkspaceObjectModel.object_type == "conversation_branch",
            ))
            branch_object_ids = set(await db.scalars(select(WorkspaceObjectModel.id).where(
                WorkspaceObjectModel.session_id == branch_id,
            )))
            edges = list((await db.scalars(select(WorkspaceEdgeModel))).all())
            assert any(edge.target_object_id == marker.id and edge.relation_type == "branches_to" for edge in edges)
            assert any(edge.source_object_id == marker.id and edge.relation_type == "continues" for edge in edges)
            db.add(WorkspaceLayoutModel(project_name="Workspace", layout_json={
                "positions": {marker.id: {"x": 10, "y": 11}, "original-node": {"x": 1, "y": 2}},
                "densities": {marker.id: "compact"},
            }))
            await db.commit()

        removed = await client.delete(f"/v1/workspace/projects/Workspace/objects/{marker.id}?expected_revision=1")
        assert removed.status_code == 204, removed.text
        assert (await client.get(branch)).status_code == 404
        assert (await client.get("/v1/sessions/original")).status_code == 200
        async with factory() as db:
            assert not list(await db.scalars(select(MessageModel).where(MessageModel.session_id == branch_id)))
            assert not list(await db.scalars(select(RunModel).where(RunModel.session_id == branch_id)))
            assert not list(await db.scalars(select(WorkspaceObjectModel).where(WorkspaceObjectModel.session_id == branch_id)))
            assert not list(await db.scalars(select(WorkspaceEdgeModel).where(
                WorkspaceEdgeModel.source_object_id.in_(branch_object_ids) | WorkspaceEdgeModel.target_object_id.in_(branch_object_ids),
            )))
            layout = await db.get(WorkspaceLayoutModel, "Workspace")
            assert layout.layout_json == {"positions": {"original-node": {"x": 1, "y": 2}}, "densities": {}}
    await engine.dispose()


async def test_standalone_branch_survives_deletion_of_original(async_client):
    original = (await async_client.post("/v1/sessions", json={"title": "Original"})).json()
    response = (await async_client.post("/v1/chat", json={
        "session_id": original["id"], "message": "Original request",
    })).json()
    branch = (await async_client.post(f"/v1/sessions/{original['id']}/branches", json={
        "message_id": response["user_message_id"],
    })).json()
    assert branch["project_name"] is None
    assert (await async_client.delete(f"/v1/sessions/{original['id']}")).status_code == 204
    detail = (await async_client.get(f"/v1/sessions/{branch['id']}")).json()
    assert [message["content"] for message in detail["messages"]] == ["Original request"]
