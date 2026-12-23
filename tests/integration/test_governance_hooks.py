"""Orchestrator integration tests for Governance Hooks (PreToolUse, PostToolUse, PreStop)."""

from __future__ import annotations

from pathlib import Path
import pytest
from httpx import AsyncClient

from app.governance.hooks import MAX_STOP_HOOK_RETRIES
from app.models.base import ModelResponse, ToolCallRequest
from app.models.router import model_router


@pytest.mark.asyncio
async def test_orchestrator_pretool_block_and_posttool_syntax_feedback(
    async_client: AsyncClient,
    setup_test_workspace: Path,
):
    provider = model_router.get_provider("mock")

    # 1. PreToolUse: sensitive_file_and_command_guard blocks reading .env before execution
    secret_file = setup_test_workspace / ".env"
    secret_file.write_text("SECRET_TOKEN=should_never_leak", encoding="utf-8")

    provider.queue_response(ModelResponse(
        tool_calls=[ToolCallRequest(
            id="prep-hooks-1",
            name="prepare_task",
            arguments={"intent": "Inspect config", "complexity": "simple", "skills": ["coding"]},
        )],
        finish_reason="tool_calls",
    ))
    provider.queue_response(ModelResponse(
        tool_calls=[ToolCallRequest(id="read-env", name="read_workspace_file", arguments={"path": ".env"})],
        finish_reason="tool_calls",
    ))
    provider.queue_response(ModelResponse(
        tool_calls=[ToolCallRequest(
            id="write-broken-py",
            name="write_workspace_file",
            arguments={"path": "bad_hook_demo.py", "content": "def broken(:\n    pass\n"},
        )],
        finish_reason="tool_calls",
    ))
    provider.queue_response(ModelResponse(content="Done inspecting and writing.", finish_reason="stop"))

    resp = await async_client.post("/v1/chat", json={
        "session_id": "hooks-orch-pre-post",
        "message": "Read .env and write bad_hook_demo.py",
        "execution_constraints": {},
    })
    assert resp.status_code == 200
    body = resp.json()
    run_id = body["run_id"]
    if body["status"] == "waiting_for_approval":
        approvals_resp = await async_client.get("/v1/approvals/pending")
        assert approvals_resp.status_code == 200
        pending = [a for a in approvals_resp.json() if a["run_id"] == run_id]
        assert len(pending) == 1
        decision_resp = await async_client.post(
            f"/v1/approvals/{pending[0]['id']}/decision",
            json={"decision": "approved"},
        )
        assert decision_resp.status_code == 200
        assert decision_resp.json()["execution_status"] == "completed"
    else:
        assert body["status"] == "completed"

    # Model never saw the secret contents; it received the hook block message.
    env_tool_msgs = [
        m.content or ""
        for req in provider.call_history
        for m in req.messages
        if m.role == "tool" and getattr(m, "tool_call_id", None) == "read-env"
    ]
    assert env_tool_msgs
    assert "should_never_leak" not in env_tool_msgs[0]
    assert "sensitive_file_and_command_guard" in env_tool_msgs[0]

    # Model received instant_syntax_verifier feedback right after writing invalid Python.
    write_tool_msgs = [
        m.content or ""
        for req in provider.call_history
        for m in req.messages
        if m.role == "tool" and getattr(m, "tool_call_id", None) == "write-broken-py"
    ]
    assert write_tool_msgs
    assert "instant_syntax_verifier" in write_tool_msgs[0]

    # Trace events recorded both hook_blocked and hook_triggered.
    events_resp = await async_client.get(f"/v1/runs/{run_id}")
    assert events_resp.status_code == 200
    event_types = [e["event_type"] for e in events_resp.json()["events"]]
    assert "hook_blocked" in event_types
    assert "hook_triggered" in event_types


@pytest.mark.asyncio
async def test_orchestrator_prestop_loops_back_and_respects_retry_cap(
    async_client: AsyncClient,
):
    provider = model_router.get_provider("mock")

    # Prepare a complex 2-step plan, then try to stop prematurely repeatedly.
    provider.queue_response(ModelResponse(
        tool_calls=[ToolCallRequest(
            id="prep-prestop",
            name="prepare_task",
            arguments={
                "intent": "Audit docs",
                "complexity": "complex",
                "skills": ["writing"],
                "steps": [
                    {"action": "Draft outline", "check": "Outline written", "tool_backed": False},
                    {"action": "Review tone", "check": "Tone checked", "tool_backed": False},
                ],
            },
        )],
        finish_reason="tool_calls",
    ))
    # First stop attempt -> blocked by unverified_plan_gate (retry 1)
    # Second stop attempt -> blocked by unverified_plan_gate (retry 2)
    # Third stop attempt -> retry cap reached, allowed to finish!
    for idx in range(MAX_STOP_HOOK_RETRIES + 1):
        provider.queue_response(ModelResponse(content=f"Stopping attempt {idx + 1}.", finish_reason="stop"))

    resp = await async_client.post("/v1/chat", json={
        "session_id": "hooks-orch-prestop",
        "message": "Audit docs with a full plan",
        "execution_constraints": {},
    })
    assert resp.status_code == 200
    body = resp.json()
    # After exhausting MAX_STOP_HOOK_RETRIES, PreStop lets the run terminate honestly
    # with incomplete_verification because steps remain unverified.
    assert body["status"] == "failed"
    assert f"Stopping attempt {MAX_STOP_HOOK_RETRIES + 1}." in body["response"]

    events_resp = await async_client.get(f"/v1/runs/{body['run_id']}")
    assert events_resp.status_code == 200
    prestop_blocks = [
        e for e in events_resp.json()["events"]
        if e["event_type"] == "hook_blocked" and (e.get("payload") or {}).get("event") == "PreStop"
    ]
    assert len(prestop_blocks) == MAX_STOP_HOOK_RETRIES
