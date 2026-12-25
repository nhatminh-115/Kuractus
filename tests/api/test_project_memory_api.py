"""API tests for isolated Project Memory (/v1/projects/{project_name}/memory)."""

from __future__ import annotations

import pytest
from httpx import AsyncClient


@pytest.mark.asyncio
async def test_project_memory_api_crud_isolation_and_validation(async_client: AsyncClient):
    empty = await async_client.get("/v1/projects/Alpha%20API/memory")
    assert empty.status_code == 200
    assert empty.json()["project_name"] == "Alpha API"
    assert empty.json()["memories"] == []
    assert empty.json()["max_files"] == 50

    # Validation failures
    bad_slug = await async_client.post("/v1/projects/Alpha%20API/memory", json={
        "name": "../evil",
        "memory_type": "architecture",
        "description": "Invalid",
        "content": "Body",
    })
    assert bad_slug.status_code == 400

    bad_secret = await async_client.post("/v1/projects/Alpha%20API/memory", json={
        "name": "api_key_note",
        "memory_type": "decision",
        "description": "Do not store",
        "content": "key=sk-1234567890abcdefghijklmnop",
    })
    assert bad_secret.status_code == 400

    # Create (201)
    created = await async_client.post("/v1/projects/Alpha%20API/memory", json={
        "name": "architecture_stack",
        "memory_type": "architecture",
        "description": "FastAPI backend with LangGraph orchestration.",
        "content": "Uses async SQLAlchemy and SQLite in desktop mode.",
    })
    assert created.status_code == 201
    assert created.json()["action"] == "created"

    # Strict isolation: Beta API does not see Alpha API's topic
    beta_list = await async_client.get("/v1/projects/Beta%20API/memory")
    assert beta_list.status_code == 200
    assert beta_list.json()["memories"] == []

    # Upsert existing (200)
    upserted = await async_client.post("/v1/projects/Alpha%20API/memory", json={
        "name": "architecture_stack",
        "memory_type": "architecture",
        "description": "FastAPI + LangGraph + Tauri desktop shell.",
        "content": "Updated stack description.",
    })
    assert upserted.status_code == 200
    assert upserted.json()["action"] == "updated"

    # GET list + index_markdown
    listed = await async_client.get("/v1/projects/Alpha%20API/memory")
    assert listed.status_code == 200
    assert len(listed.json()["memories"]) == 1
    assert "architecture_stack" in listed.json()["index_markdown"]

    # PUT update existing & 404 on missing
    updated = await async_client.put("/v1/projects/Alpha%20API/memory/architecture_stack", json={
        "description": "Updated via PUT.",
    })
    assert updated.status_code == 200
    assert updated.json()["description"] == "Updated via PUT."

    missing_put = await async_client.put("/v1/projects/Alpha%20API/memory/does_not_exist", json={
        "description": "Missing",
    })
    assert missing_put.status_code == 404

    # DELETE removes memory & returns 404 when repeated
    deleted = await async_client.delete("/v1/projects/Alpha%20API/memory/architecture_stack")
    assert deleted.status_code == 204
    assert (await async_client.delete("/v1/projects/Alpha%20API/memory/architecture_stack")).status_code == 404
