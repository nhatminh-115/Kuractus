"""API tests for Global User Memory (/v1/user-memory)."""

from __future__ import annotations

import pytest
from httpx import AsyncClient


@pytest.mark.asyncio
async def test_user_memory_api_crud_validation_and_index(async_client: AsyncClient):
    empty = await async_client.get("/v1/user-memory")
    assert empty.status_code == 200
    assert empty.json()["memories"] == []
    assert empty.json()["max_files"] == 50

    # Validation failures
    bad_slug = await async_client.post("/v1/user-memory", json={
        "name": "../evil",
        "memory_type": "user",
        "description": "Invalid",
        "content": "Body",
    })
    assert bad_slug.status_code == 400

    bad_secret = await async_client.post("/v1/user-memory", json={
        "name": "api_key_note",
        "memory_type": "reference",
        "description": "Do not store",
        "content": "token=sk-1234567890abcdefghijklmnop",
    })
    assert bad_secret.status_code == 400

    # Create (201)
    created = await async_client.post("/v1/user-memory", json={
        "name": "response_style",
        "memory_type": "feedback",
        "description": "Prefer concise answers with concrete verification.",
        "content": "**Rule:** Keep replies concise.\n**Why:** Saves time.\n**When to apply:** Always.",
    })
    assert created.status_code == 201
    assert created.json()["action"] == "created"

    # Upsert existing (200)
    upserted = await async_client.post("/v1/user-memory", json={
        "name": "response_style",
        "memory_type": "feedback",
        "description": "Prefer concise replies with exact test counts.",
        "content": "**Rule:** Include exact test counts.\n**Why:** Clarity.\n**When to apply:** Summaries.",
    })
    assert upserted.status_code == 200
    assert upserted.json()["action"] == "updated"

    # GET list + index_markdown
    listed = await async_client.get("/v1/user-memory")
    assert listed.status_code == 200
    assert len(listed.json()["memories"]) == 1
    assert "response_style" in listed.json()["index_markdown"]

    # PUT update existing & 404 on missing
    updated = await async_client.put("/v1/user-memory/response_style", json={
        "description": "Updated description via PUT.",
    })
    assert updated.status_code == 200
    assert updated.json()["description"] == "Updated description via PUT."

    missing_put = await async_client.put("/v1/user-memory/does_not_exist", json={
        "description": "Missing",
    })
    assert missing_put.status_code == 404

    # DELETE removes memory & returns 404 when repeated
    deleted = await async_client.delete("/v1/user-memory/response_style")
    assert deleted.status_code == 204
    assert (await async_client.delete("/v1/user-memory/response_style")).status_code == 404
