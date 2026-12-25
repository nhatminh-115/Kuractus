"""Integration tests for isolated, KV-cache-safe Project Memory in the orchestrator."""

from __future__ import annotations

from pathlib import Path
import pytest
from httpx import AsyncClient

from app.memory.project_memory import project_memory_store
from app.models.base import ModelResponse, ToolCallRequest
from app.models.router import model_router


@pytest.mark.asyncio
async def test_standalone_chat_excludes_project_memory_tools_and_snapshot(async_client: AsyncClient):
    provider = model_router.get_provider("mock")
    provider.queue_response(ModelResponse(content="Standalone answer.", finish_reason="stop"))

    resp = await async_client.post("/v1/chat", json={
        "session_id": "standalone-no-proj-mem",
        "message": "Hello standalone chat",
        "execution_constraints": {},
    })
    assert resp.status_code == 200
    assert resp.json()["status"] == "completed"

    last_req = provider.call_history[-1]
    tool_names = {tool.name for tool in (last_req.tools or [])}
    assert "project_memory_read" not in tool_names
    assert "project_memory_upsert" not in tool_names
    assert "project_memory_delete" not in tool_names
    assert "PROJECT_MEMORY.md" not in last_req.messages[0].content


@pytest.mark.asyncio
async def test_project_chat_snapshots_once_scopes_writes_and_emits_event(async_client: AsyncClient, tmp_path: Path):
    project_name = "Kuractus Memory Test Proj"
    other_project = "Kuractus Other Proj"
    instr_dir = tmp_path / "repo"
    instr_dir.mkdir()
    (instr_dir / "KURACTUS.md").write_text("Always verify with pytest.", encoding="utf-8")

    project_memory_store.upsert_memory(
        project_name=project_name,
        name="arch_overview",
        memory_type="architecture",
        description="Initial architecture overview.",
        content="FastAPI backend with LangGraph.",
    )
    provider = model_router.get_provider("mock")

    try:
        # Run 1: project chat updates project memory mid-run WITHOUT approval block or mutating system prefix
        provider.queue_response(ModelResponse(
            tool_calls=[ToolCallRequest(
                id="proj-mem-upsert-1",
                name="project_memory_upsert",
                arguments={
                    "name": "adr_cache",
                    "memory_type": "decision",
                    "description": "Freeze PROJECT_MEMORY.md per run.",
                    "content": "**Decision:** Snapshot at run start.\n**Rationale:** Preserve KV cache.",
                },
            )],
            finish_reason="tool_calls",
        ))
        provider.queue_response(ModelResponse(content="Saved project decision adr_cache.", finish_reason="stop"))

        history_start = len(provider.call_history)
        run1 = await async_client.post("/v1/chat", json={
            "session_id": "proj-mem-kv-run1",
            "project_name": project_name,
            "message": "Record our caching decision in project memory.",
            "execution_constraints": {},
            "metadata": {"project_root": str(instr_dir)},
        })
        assert run1.status_code == 200
        body1 = run1.json()
        assert body1["status"] == "completed"

        run1_calls = provider.call_history[history_start:]
        assert len(run1_calls) >= 2
        tool_names = {tool.name for tool in (run1_calls[0].tools or [])}
        assert {"project_memory_read", "project_memory_upsert", "project_memory_delete"}.issubset(tool_names)

        # Both rounds in Run 1 MUST have identical system prompt (KV-cache stability!)
        sys_r1 = run1_calls[0].messages[0].content
        sys_r2 = run1_calls[1].messages[0].content
        assert sys_r1 == sys_r2
        assert "arch_overview" in sys_r1
        assert "adr_cache" not in sys_r1
        assert "KURACTUS.md" in sys_r1
        assert "Always verify with pytest." in sys_r1

        # Write was scoped strictly to state["project_name"]
        assert project_memory_store.get_memory(project_name, "adr_cache") is not None
        assert project_memory_store.get_memory(other_project, "adr_cache") is None

        # project_memory_updated event was persisted and exposed via GET /v1/runs/{run_id}
        events_resp = await async_client.get(f"/v1/runs/{body1['run_id']}")
        assert events_resp.status_code == 200
        pm_events = [e for e in events_resp.json()["events"] if e["event_type"] == "project_memory_updated"]
        assert len(pm_events) == 1
        assert pm_events[0]["payload"]["action"] == "created"
        assert pm_events[0]["payload"]["project_name"] == project_name
        assert pm_events[0]["payload"]["name"] == "adr_cache"
        assert pm_events[0]["payload"]["memory_type"] == "decision"

        # Run 2: picks up updated PROJECT_MEMORY.md snapshot automatically
        provider.queue_response(ModelResponse(content="I see adr_cache in this project.", finish_reason="stop"))
        run2 = await async_client.post("/v1/chat", json={
            "session_id": "proj-mem-kv-run2",
            "project_name": project_name,
            "message": "What caching decision did we record?",
            "execution_constraints": {},
        })
        assert run2.status_code == 200
        sys_next_run = provider.call_history[-1].messages[0].content
        assert "adr_cache" in sys_next_run
        assert "arch_overview" in sys_next_run
    finally:
        project_memory_store.delete_memory(project_name, "arch_overview")
        project_memory_store.delete_memory(project_name, "adr_cache")
