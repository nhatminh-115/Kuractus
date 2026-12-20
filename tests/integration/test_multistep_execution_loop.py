"""Integration tests for Milestone 3A: Iterative Agent Execution Loop & Bounded Controls."""

import time
from pathlib import Path

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.db.models import RunEventModel, RunModel
from app.models.base import ModelResponse, ToolCallRequest
from app.models.router import model_router
from app.models.mock_provider import MockModelProvider


@pytest.mark.asyncio
async def test_multistep_reasoning_and_approval_resume_loop(
    async_client: AsyncClient,
    setup_test_workspace: Path,
):
    """
    Test multi-step execution loop:
    Cycle 1: read file A -> observe
    Cycle 2: read file B -> observe
    Cycle 3: write file C (requires approval) -> interrupt!
    Cycle 4: approve decision -> resume -> execute write -> observe
    Cycle 5: direct final response -> completed!
    """
    # 1. Setup workspace files
    file_a = setup_test_workspace / "config_a.txt"
    file_a.write_text("HOST=localhost", encoding="utf-8")
    file_b = setup_test_workspace / "config_b.txt"
    file_b.write_text("PORT=8080", encoding="utf-8")

    session_id = "sess-multistep-1"

    # Configure mock responses for sequential reasoning turns
    mock = model_router.get_provider("mock")
    assert isinstance(mock, MockModelProvider)
    mock.clear_queue()

    # Turn 1: request read file A
    mock.queue_response(
        ModelResponse(
            content="Reading config_a...",
            tool_calls=[ToolCallRequest(id="call_1", name="read_workspace_file", arguments={"path": "config_a.txt"})],
            finish_reason="tool_calls",
        )
    )
    # Turn 2: observe file A, request read file B
    mock.queue_response(
        ModelResponse(
            content="Observed config_a. Reading config_b...",
            tool_calls=[ToolCallRequest(id="call_2", name="read_workspace_file", arguments={"path": "config_b.txt"})],
            finish_reason="tool_calls",
        )
    )
    # Turn 3: observe file B, request write combined config C (requires approval)
    mock.queue_response(
        ModelResponse(
            content="Observed config_b. Writing combined config...",
            tool_calls=[ToolCallRequest(id="call_3", name="write_workspace_file", arguments={"path": "config_c.txt", "content": "HOST=localhost:8080"})],
            finish_reason="tool_calls",
        )
    )
    # Turn 4: after approval resume and observing write, return final response
    mock.queue_response(
        ModelResponse(
            content="Successfully inspected configs and generated combined configuration in config_c.txt.",
            tool_calls=[],
            finish_reason="stop",
        )
    )

    # 2. Start execution
    resp = await async_client.post(
        "/v1/chat",
        json={"session_id": session_id, "message": "Inspect configs and create combined config_c.txt"},
    )
    assert resp.status_code == 200
    data = resp.json()

    # Step 3 write_workspace_file triggered interrupt
    assert data["status"] == "waiting_for_approval"
    approval_id = data["approval_id"]
    assert approval_id is not None
    run_id = data["run_id"]

    # Verify file C not created yet
    file_c = setup_test_workspace / "config_c.txt"
    assert not file_c.exists()

    # 3. Approve write_workspace_file
    dec_resp = await async_client.post(
        f"/v1/approvals/{approval_id}/decision",
        json={"decision": "approved", "decision_notes": "Approved combined config write"},
    )
    assert dec_resp.status_code == 200
    dec_data = dec_resp.json()

    assert dec_data["status"] == "approved"
    assert dec_data["execution_status"] == "completed"
    assert "Successfully inspected configs and generated combined configuration" in dec_data["final_response"]

    # Verify file C was written
    assert file_c.exists()
    assert file_c.read_text(encoding="utf-8") == "HOST=localhost:8080"

    # 4. Verify step numbers in audit traces
    run_resp = await async_client.get(f"/v1/runs/{run_id}")
    assert run_resp.status_code == 200
    run_events = run_resp.json()["events"]
    step_events = [e for e in run_events if e["event_type"] == "step_completed"]
    assert len(step_events) >= 2
    steps = [e["payload"]["step"] for e in step_events]
    assert steps == sorted(steps)


@pytest.mark.asyncio
async def test_bounded_control_max_steps(async_client: AsyncClient, setup_test_workspace: Path):
    """Verify execution halts cleanly when max_steps budget is exhausted."""
    f = setup_test_workspace / "loop.txt"
    f.write_text("data", encoding="utf-8")

    mock = model_router.get_provider("mock")
    assert isinstance(mock, MockModelProvider)
    mock.clear_queue()

    # Queue 5 read requests when max_steps is set to 2
    for i in range(5):
        mock.queue_response(
            ModelResponse(
                content=f"Reading loop {i}...",
                tool_calls=[ToolCallRequest(id=f"call_loop_{i}", name="read_workspace_file", arguments={"path": "loop.txt"})],
                finish_reason="tool_calls",
            )
        )

    resp = await async_client.post(
        "/v1/chat",
        json={
            "session_id": "sess-max-steps",
            "message": "Start loop",
            "metadata": {"max_steps": 2},
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "completed"
    assert "Maximum agent steps limit reached" in data["response"]


@pytest.mark.asyncio
async def test_bounded_control_max_consecutive_failures(async_client: AsyncClient):
    """Verify execution halts when too many consecutive tool failures occur."""
    mock = model_router.get_provider("mock")
    assert isinstance(mock, MockModelProvider)
    mock.clear_queue()

    # Queue reads for non-existent files to trigger consecutive failures
    for i in range(4):
        mock.queue_response(
            ModelResponse(
                content="Reading non-existent...",
                tool_calls=[ToolCallRequest(id=f"fail_{i}", name="read_workspace_file", arguments={"path": f"non_existent_{i}.txt"})],
                finish_reason="tool_calls",
            )
        )

    resp = await async_client.post(
        "/v1/chat",
        json={
            "session_id": "sess-consec-fail",
            "message": "Trigger failures",
            "metadata": {"max_consecutive_failures": 2},
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "failed"
    assert "Exceeded maximum consecutive tool failures" in data["response"]


@pytest.mark.asyncio
async def test_bounded_control_wall_clock_deadline(async_client: AsyncClient, setup_test_workspace: Path):
    """Verify execution halts when wall-clock deadline budget is exceeded."""
    f = setup_test_workspace / "dummy.txt"
    f.write_text("ok", encoding="utf-8")

    mock = model_router.get_provider("mock")
    assert isinstance(mock, MockModelProvider)
    mock.clear_queue()

    for i in range(5):
        mock.queue_response(
            ModelResponse(
                content="Reading dummy...",
                tool_calls=[ToolCallRequest(id=f"dummy_{i}", name="read_workspace_file", arguments={"path": "dummy.txt"})],
                finish_reason="tool_calls",
            )
        )

    # Set timeout budget to 0.001s (already expired by the time observe_node runs)
    resp = await async_client.post(
        "/v1/chat",
        json={
            "session_id": "sess-timeout",
            "message": "Trigger deadline",
            "metadata": {"timeout_seconds": 0.0001},
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "failed"
    assert "Wall-clock deadline exceeded" in data["response"]


@pytest.mark.asyncio
@pytest.mark.parametrize("empty_content", [None, "", " \t\n"])
async def test_empty_model_response_fails_instead_of_completing(
    async_client: AsyncClient,
    test_db_session,
    empty_content: str | None,
):
    """An empty final completion must be an explicit failed run, never a blank success."""
    mock = model_router.get_provider("mock")
    assert isinstance(mock, MockModelProvider)
    mock.clear_queue()
    mock.queue_response(ModelResponse(content=empty_content, finish_reason="stop"))

    response = await async_client.post(
        "/v1/chat",
        json={"session_id": "sess-empty-model-response", "message": "Summarize the result."},
    )

    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "failed"
    assert "empty response" in data["response"].lower()
    assert data.get("user_message_id")
    assert data.get("assistant_message_id")

    session_detail = await async_client.get("/v1/sessions/sess-empty-model-response")
    assert session_detail.status_code == 200
    session_messages = session_detail.json()["messages"]
    assert [m["role"] for m in session_messages] == ["user", "assistant"]
    assert session_messages[1]["id"] == data["assistant_message_id"]
    assert session_messages[1]["run_id"] == data["run_id"]
    assert session_messages[1]["run_status"] == "failed"
    assert session_messages[1]["execution_step_count"] > 0
    assert session_messages[1]["content"] == data["response"]

    run = await test_db_session.get(RunModel, data["run_id"])
    assert run is not None
    assert run.status == "failed"
    assert run.final_response == data["response"]

    events = (
        await test_db_session.scalars(
            select(RunEventModel).where(RunEventModel.run_id == data["run_id"])
        )
    ).all()
    event_types = [event.event_type for event in events]
    assert "run_failed" in event_types
    assert "run_completed" not in event_types
    failed = next(event for event in events if event.event_type == "run_failed")
    assert failed.payload == {"error_category": "empty_model_response"}

    run_detail = await async_client.get(f"/v1/runs/{data['run_id']}")
    assert run_detail.status_code == 200
    api_failed_event = next(
        event for event in run_detail.json()["events"]
        if event["event_type"] == "run_failed"
    )
    assert api_failed_event["payload"] == {"error_category": "empty_model_response"}


@pytest.mark.asyncio
async def test_default_max_steps_25_override_and_penultimate_wrap_up_nudge(
    async_client: AsyncClient,
    setup_test_workspace: Path,
):
    from app.orchestrator.state import create_initial_agent_state

    default_state = create_initial_agent_state("run-def", "sess-def", "Hello")
    assert default_state["max_steps"] == 25
    assert default_state["max_tool_calls"] == 40
    override_state = create_initial_agent_state("run-ov", "sess-ov", "Hello", metadata={"max_steps": 4})
    assert override_state["max_steps"] == 4

    (setup_test_workspace / "step_file.txt").write_text("evidence", encoding="utf-8")
    mock = model_router.get_provider("mock")
    assert isinstance(mock, MockModelProvider)
    mock.clear_queue()
    for idx in range(1, 3):
        mock.queue_response(ModelResponse(
            tool_calls=[ToolCallRequest(
                id=f"nudge-read-{idx}",
                name="read_workspace_file",
                arguments={"path": "step_file.txt"},
            )],
            finish_reason="tool_calls",
        ))
    mock.queue_response(ModelResponse(content="Wrapped up cleanly.", finish_reason="stop"))

    resp = await async_client.post(
        "/v1/chat",
        json={
            "session_id": "sess-wrapup-nudge",
            "message": "Read step_file and wrap up.",
            "metadata": {"max_steps": 3},
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "completed"
    assert data["response"] == "Wrapped up cleanly."

    # Call 1 is step 1 (< max_steps - 1), Call 2 is step 2 (== max_steps - 1) and Call 3 is step 3 (final step)
    # System prompt (messages[0]) must stay byte-for-byte identical; step nudges are injected at the tail.
    calls = mock.call_history[-3:]
    assert calls[0].messages[0].content == calls[1].messages[0].content == calls[2].messages[0].content
    assert "approaching the step limit" not in calls[0].messages[0].content
    assert "approaching the step limit" not in calls[1].messages[0].content
    assert "final step" not in calls[2].messages[0].content
    assert "approaching the step limit" not in calls[0].messages[-1].content
    assert "approaching the step limit (step 2 of 3)" in calls[1].messages[-1].content
    assert "final step (step 3 of 3)" in calls[2].messages[-1].content
