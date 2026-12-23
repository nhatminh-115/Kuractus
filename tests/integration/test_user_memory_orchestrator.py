"""Integration tests for KV-cache-safe Global User Memory in the orchestrator."""

from __future__ import annotations

import pytest
from httpx import AsyncClient

from app.memory.user_memory import user_memory_store
from app.models.base import ModelResponse, ToolCallRequest
from app.models.router import model_router


@pytest.mark.asyncio
async def test_user_memory_snapshot_is_kv_cache_safe_and_emits_event(async_client: AsyncClient):
    user_memory_store.upsert_memory(
        name="env_info",
        memory_type="user",
        description="Windows 11 dev machine.",
        content="Uses PowerShell 5.1.",
    )
    provider = model_router.get_provider("mock")

    # Run 1: updates memory mid-run WITHOUT approval block and WITHOUT mutating system prefix
    provider.queue_response(ModelResponse(
        tool_calls=[ToolCallRequest(
            id="mem-upsert-1",
            name="user_memory_upsert",
            arguments={
                "name": "commit_style",
                "memory_type": "feedback",
                "description": "Prefer short imperative commit titles.",
                "content": "**Rule:** Keep commits concise.\n**Why:** Clean log.\n**When to apply:** Git commits.",
            },
        )],
        finish_reason="tool_calls",
    ))
    provider.queue_response(ModelResponse(content="Saved your commit style preference.", finish_reason="stop"))

    run1 = await async_client.post("/v1/chat", json={
        "session_id": "user-mem-kv-run1",
        "message": "Remember that I prefer short imperative commit titles.",
        "execution_constraints": {},
    })
    assert run1.status_code == 200
    body1 = run1.json()
    assert body1["status"] == "completed"

    # Both rounds in Run 1 MUST have an identical system prompt (KV-cache stability!)
    sys_r1 = provider.call_history[0].messages[0].content
    sys_r2 = provider.call_history[1].messages[0].content
    assert sys_r1 == sys_r2
    assert "env_info" in sys_r1
    assert "commit_style" not in sys_r1

    # user_memory_updated event was persisted and exposed via GET /v1/runs/{run_id}
    events_resp = await async_client.get(f"/v1/runs/{body1['run_id']}")
    assert events_resp.status_code == 200
    mem_events = [e for e in events_resp.json()["events"] if e["event_type"] == "user_memory_updated"]
    assert len(mem_events) == 1
    assert mem_events[0]["payload"]["action"] == "created"
    assert mem_events[0]["payload"]["name"] == "commit_style"
    assert mem_events[0]["payload"]["memory_type"] == "feedback"

    # Run 2: picks up the updated MEMORY.md snapshot automatically
    provider.queue_response(ModelResponse(content="Got it, I see commit_style.", finish_reason="stop"))
    run2 = await async_client.post("/v1/chat", json={
        "session_id": "user-mem-kv-run2",
        "message": "What commit style do I prefer?",
        "execution_constraints": {},
    })
    assert run2.status_code == 200
    sys_next_run = provider.call_history[-1].messages[0].content
    assert "commit_style" in sys_next_run
    assert "env_info" in sys_next_run

    # Clean up test memories
    user_memory_store.delete_memory("env_info")
    user_memory_store.delete_memory("commit_style")
