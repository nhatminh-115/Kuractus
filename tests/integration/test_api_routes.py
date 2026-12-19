"""Integration tests for API routes: direct chat, approvals rejection, health, and error paths."""

from datetime import datetime, timedelta, timezone
import uuid

import pytest
from pydantic import SecretStr
from httpx import AsyncClient
from app.db.models import (
    ApprovalModel,
    MemoryModel,
    MessageModel,
    RoutingConfirmationModel,
    RunEventModel,
    RunModel,
    SessionModel,
    WorkspaceObjectModel,
    WorkspaceObjectProjectLinkModel,
)
from app.orchestrator.graph import get_compiled_graph
from app.core.settings import settings
from sqlalchemy import select


@pytest.mark.asyncio
async def test_health_check(async_client: AsyncClient):
    resp = await async_client.get("/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "healthy"
    assert "Kuractus" in data["app"]


@pytest.mark.asyncio
async def test_readiness_reports_database_and_durable_checkpointer(async_client: AsyncClient):
    resp = await async_client.get("/ready")
    assert resp.status_code == 200
    assert resp.json() == {
        "status": "ready",
        "checks": {"database": "healthy", "checkpointer": "healthy"},
    }


@pytest.mark.asyncio
async def test_readiness_fails_when_checkpointer_is_not_initialized(async_client: AsyncClient, monkeypatch):
    async def unavailable_checkpointer():
        return False

    monkeypatch.setattr("app.api.server.is_checkpointer_available", unavailable_checkpointer)
    resp = await async_client.get("/ready")
    assert resp.status_code == 503
    assert resp.json() == {
        "status": "not_ready",
        "checks": {"database": "healthy", "checkpointer": "unavailable"},
    }


@pytest.mark.asyncio
async def test_readiness_detects_checkpointer_storage_failure(async_client: AsyncClient, monkeypatch):
    class BrokenCheckpointer:
        async def aget_tuple(self, _config):
            raise RuntimeError("private checkpoint storage failure")

    monkeypatch.setattr("app.orchestrator.graph._global_checkpointer", BrokenCheckpointer())
    resp = await async_client.get("/ready")
    assert resp.status_code == 503
    assert resp.json() == {
        "status": "not_ready",
        "checks": {"database": "healthy", "checkpointer": "unavailable"},
    }
    assert "private checkpoint" not in resp.text


@pytest.mark.asyncio
async def test_readiness_fails_when_database_is_unavailable(async_client: AsyncClient, test_db_session, monkeypatch):
    async def unavailable_database(*_args, **_kwargs):
        raise RuntimeError("database connection details must not be exposed")

    monkeypatch.setattr(test_db_session, "execute", unavailable_database)
    resp = await async_client.get("/ready")
    assert resp.status_code == 503
    assert resp.json() == {
        "status": "not_ready",
        "checks": {"database": "unavailable", "checkpointer": "healthy"},
    }
    assert "connection details" not in resp.text


@pytest.mark.asyncio
async def test_direct_chat_turn(async_client: AsyncClient):
    session_id = "test-direct-sess"
    resp = await async_client.post(
        "/v1/chat",
        json={"session_id": session_id, "project_name": "Kuractus Project", "message": "Hello Kuractus, who are you?"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "completed"
    assert data["approval_id"] is None
    assert data["user_message_id"]
    assert data["assistant_message_id"]
    assert "Kuractus Response" in data["response"]

    graph_resp = await async_client.get("/v1/workspace/projects/Kuractus%20Project/graph")
    assert graph_resp.status_code == 200
    graph = graph_resp.json()
    assert {item["source_message_id"] for item in graph["objects"]} == {data["user_message_id"], data["assistant_message_id"]}
    assert len(graph["edges"]) == 1
    assert graph["edges"][0]["relation_type"] == "reply"


@pytest.mark.asyncio
async def test_chat_provider_failure_is_classified_and_redacted(
    async_client: AsyncClient,
    test_db_session,
    monkeypatch,
):
    from app.core.errors import ProviderError

    class FailingGraph:
        async def ainvoke(self, *_args, **_kwargs):
            raise ProviderError(
                "Provider deepseek returned status 402: private runner diagnostic",
                details={
                    "provider": "deepseek",
                    "status_code": 402,
                    "body": "private runner diagnostic",
                },
            )

    async def get_failing_graph():
        return FailingGraph()

    monkeypatch.setattr("app.api.routes.chat.get_compiled_graph", get_failing_graph)
    response = await async_client.post("/v1/chat", json={
        "session_id": "provider-failure-session",
        "project_name": "Provider Failure Project",
        "message": "Test provider failure handling.",
    })

    assert response.status_code == 502
    payload = response.json()
    run_id = payload["details"].pop("run_id")
    assert payload == {
        "error": "ModelProviderError",
        "code": "ModelProviderError",
        "message": "DeepSeek reports insufficient API balance or quota (HTTP 402).",
        "details": {"provider": "deepseek", "status_code": 402},
    }
    assert "private runner diagnostic" not in response.text
    assert "body" not in response.json()["details"]

    run = await test_db_session.scalar(
        select(RunModel)
        .where(RunModel.session_id == "provider-failure-session")
        .order_by(RunModel.created_at.desc(), RunModel.id.desc())
    )
    assert run is not None and run.id == run_id
    assert run.status == "failed"
    assert run.error_message == "Model provider request failed."
    assert "private runner diagnostic" not in run.error_message

    events = await test_db_session.scalars(
        select(RunEventModel).where(
            RunEventModel.run_id == run.id,
            RunEventModel.event_type == "run_failed",
        )
    )
    failed_event = events.one()
    assert failed_event.payload == {"error_category": "provider_failure"}


@pytest.mark.asyncio
async def test_chat_unexpected_graph_failure_is_redacted(async_client, test_db_session, monkeypatch):
    from unittest.mock import MagicMock

    diagnostic = "private database endpoint postgres://user:secret@db.internal/aura"

    class FailingGraph:
        async def ainvoke(self, *_args, **_kwargs):
            raise RuntimeError(diagnostic)

    async def get_failing_graph():
        return FailingGraph()

    log_error = MagicMock()
    monkeypatch.setattr("app.api.routes.chat.get_compiled_graph", get_failing_graph)
    monkeypatch.setattr("app.api.routes.chat.logger.error", log_error)

    response = await async_client.post("/v1/chat", json={
        "session_id": "internal-failure-session",
        "project_name": "Internal Failure Project",
        "message": "Test unexpected failure handling.",
    })

    assert response.status_code == 500
    assert response.json() == {
        "detail": "Agent execution failed because an internal error occurred."
    }
    assert diagnostic not in response.text

    run = await test_db_session.scalar(
        select(RunModel)
        .where(RunModel.session_id == "internal-failure-session")
        .order_by(RunModel.created_at.desc(), RunModel.id.desc())
    )
    assert run is not None and run.status == "failed"
    assert run.error_message == "Internal execution error."
    assert diagnostic not in run.error_message
    event = await test_db_session.scalar(
        select(RunEventModel).where(
            RunEventModel.run_id == run.id,
            RunEventModel.event_type == "run_failed",
        )
    )
    assert event is not None and event.payload == {"error_category": "graph_failure"}
    assert diagnostic not in str(log_error.call_args)
    assert log_error.call_args.kwargs["extra"]["details"]["exception_type"] == "RuntimeError"
    assert not log_error.call_args.kwargs.get("exc_info", False)


@pytest.mark.asyncio
async def test_session_hydration_returns_sanitized_context_manifest(async_client: AsyncClient):
    object_response = await async_client.post("/v1/workspace/projects/aura/objects", json={
        "object_type": "manual_note",
        "title": "Migration constraint",
        "content": "Keep the migration reversible.",
    })
    assert object_response.status_code == 201

    chat_response = await async_client.post("/v1/chat", json={
        "session_id": "session-context-hydration",
        "project_name": "aura",
        "message": "Plan the migration.",
        "context_object_ids": [object_response.json()["id"]],
    })
    assert chat_response.status_code == 200

    session_response = await async_client.get("/v1/sessions/session-context-hydration")
    assert session_response.status_code == 200
    assistant = next(message for message in session_response.json()["messages"] if message["role"] == "assistant")
    assert assistant["run_id"] == chat_response.json()["run_id"]
    manifest = assistant["context_manifest"]
    assert manifest["selected_item_ids"] == [f"workspace:{object_response.json()['id']}"]
    assert len(manifest["included_objects"]) == 1
    included = manifest["included_objects"][0]
    assert included["item_id"] == f"workspace:{object_response.json()['id']}"
    assert included["source_type"] == "manual_note"
    assert included["object_id"] == object_response.json()["id"]
    assert included["priority_class"] == "explicit_selection"
    assert included["source_object_ids"] == []
    assert included["selected_by_user"] is True
    assert isinstance(included["estimated_tokens"], int)
    assert isinstance(manifest["budget"]["estimated_context_tokens"], int)
    assert "prompt_text" not in manifest
    routing = assistant["routing_provenance"]
    assert routing["provider"] == "mock"
    assert routing["model"] == "mock-default"
    assert routing["role"] == "root"
    assert isinstance(routing["reasoning_effort"], str)


@pytest.mark.asyncio
async def test_explicit_local_file_text_requires_cloud_confirmation_and_stays_out_of_trace(
    async_client: AsyncClient,
    test_db_session,
    monkeypatch,
):
    import json
    import os
    from pathlib import Path

    from app.models.mock_provider import MockModelProvider
    from app.models.router import model_router

    class CloudProviderSpy(MockModelProvider):
        @property
        def name(self):
            return "openai"

    cloud_provider = CloudProviderSpy()
    providers = dict(model_router._providers)
    providers["openai"] = cloud_provider
    monkeypatch.setattr(model_router, "_providers", providers)
    monkeypatch.setattr(model_router, "_default_provider_name", "openai")

    object_id = str(uuid.uuid4())
    private_file_text = "private selected file text marker"
    test_db_session.add_all([
        WorkspaceObjectModel(
            id=object_id,
            project_name=None,
            object_type="file_reference",
            created_by="user",
            title="Research notes.md",
            content="",
            metadata_json={"storage_location": "browser_local"},
        ),
        WorkspaceObjectProjectLinkModel(object_id=object_id, project_name="File Context Project"),
    ])
    await test_db_session.commit()

    response = await async_client.post("/v1/chat", json={
        "session_id": "file-context-session",
        "project_name": "File Context Project",
        "message": "Summarize the selected file.",
        "context_object_ids": [object_id],
        "context_attachments": [{"object_id": object_id, "text": private_file_text}],
    })
    assert response.status_code == 200
    response_data = response.json()
    run_id = response_data["run_id"]
    confirmation_id = response_data["routing_confirmation_id"]
    assert response_data["status"] == "waiting_for_routing_confirmation"
    assert confirmation_id
    assert cloud_provider.call_history == []
    run = await test_db_session.get(RunModel, run_id)
    assert run is not None
    assert run.routing_snapshot_json["require_cloud_confirmation"] is True
    assert run.routing_snapshot_json["fallback_policy"] == "cloud_allowed"
    confirmation = await test_db_session.get(RoutingConfirmationModel, confirmation_id)
    assert confirmation is not None
    assert confirmation.status == "pending"
    assert confirmation.proposed_provider == "openai"

    graph = await get_compiled_graph()
    snapshot = await graph.aget_state({"configurable": {"thread_id": run_id}})
    file_candidate = next(
        candidate for candidate in snapshot.values["context_candidates"]
        if (candidate.get("object_id") if isinstance(candidate, dict) else candidate.object_id) == object_id
    )
    assert file_candidate["content_reference"] == f"chat-attachment:{object_id}"
    assert private_file_text not in file_candidate["content"]
    assert snapshot.values["context_attachments"][0]["text"] == private_file_text

    event_result = await test_db_session.execute(select(RunEventModel).where(RunEventModel.run_id == run_id))
    events = list(event_result.scalars())
    assert any(event.event_type == "context_compiled" for event in events)
    assert all(private_file_text not in str(event.payload) for event in events)

    rejected = await async_client.post(
        f"/v1/routing-confirmations/{confirmation_id}/decision",
        json={"decision": "rejected"},
    )
    assert rejected.status_code == 200
    assert rejected.json()["execution_status"] == "cancelled"
    assert cloud_provider.call_history == []

    event_result = await test_db_session.execute(select(RunEventModel).where(RunEventModel.run_id == run_id))
    events = list(event_result.scalars())
    event_ids = [
        {"event_id": event.id, "event_type": event.event_type}
        for event in events
        if event.event_type in {
            "context_compiled",
            "routing_confirmation_requested",
            "routing_confirmation_rejected",
        }
    ]
    assert {event["event_type"] for event in event_ids} >= {
        "context_compiled",
        "routing_confirmation_requested",
        "routing_confirmation_rejected",
    }

    report_path = os.environ.get("AURA_A5_REPORT_PATH")
    if report_path:
        report = {
            "run_id": run_id,
            "confirmation_id": confirmation_id,
            "events": event_ids,
            "route": {
                "profile_id": run.routing_snapshot_json.get("profile_id"),
                "profile_version": run.routing_snapshot_json.get("profile_version"),
                "winning_scope": run.routing_snapshot_json.get("winning_scope"),
                "privacy_policy": run.routing_snapshot_json.get("privacy_policy"),
                "fallback_policy": run.routing_snapshot_json.get("fallback_policy"),
                "provider": confirmation.proposed_provider,
                "model": confirmation.proposed_model,
            },
            "assertions": [
                {"name": "selected_file_text_is_in_checkpoint_context", "result": "PASS"},
                {"name": "selected_file_text_is_absent_from_trace_payloads", "result": "PASS"},
                {"name": "cloud_route_waits_for_durable_confirmation", "result": "PASS"},
                {"name": "rejected_cloud_route_never_invokes_provider", "result": "PASS"},
            ],
        }
        output_path = Path(report_path)
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


@pytest.mark.asyncio
async def test_file_text_attachment_requires_visible_project_reference(async_client: AsyncClient):
    response = await async_client.post("/v1/chat", json={
        "session_id": "file-context-scope-session",
        "project_name": "File Context Project",
        "message": "Use this file.",
        "context_object_ids": ["not-a-visible-file-reference"],
        "context_attachments": [{"object_id": "not-a-visible-file-reference", "text": "private"}],
    })

    assert response.status_code == 422
    assert "visible Library reference" in response.text


@pytest.mark.asyncio
async def test_session_history_uses_cursor_pages_without_overlap(async_client: AsyncClient, test_db_session):
    session_id = "session-history-pagination"
    base_time = datetime(2026, 1, 1, tzinfo=timezone.utc)
    test_db_session.add(SessionModel(id=session_id, title="History pagination", project_name="Atlas"))
    test_db_session.add_all([
        MessageModel(
            id=f"history-{index:03d}",
            session_id=session_id,
            role="user" if index % 2 == 0 else "assistant",
            content=f"Message {index}",
            created_at=base_time + timedelta(seconds=index),
        )
        for index in range(105)
    ])
    await test_db_session.commit()

    first_response = await async_client.get(f"/v1/sessions/{session_id}")
    assert first_response.status_code == 200
    first_page = first_response.json()
    assert [message["content"] for message in first_page["messages"]] == [f"Message {i}" for i in range(5, 105)]
    assert first_page["project_name"] == "Atlas"
    assert first_page["messages_next_cursor"]

    second_response = await async_client.get(
        f"/v1/sessions/{session_id}", params={"cursor": first_page["messages_next_cursor"]},
    )
    assert second_response.status_code == 200
    second_page = second_response.json()
    assert [message["content"] for message in second_page["messages"]] == [f"Message {i}" for i in range(5)]
    assert second_page["messages_next_cursor"] is None
    assert {message["id"] for message in first_page["messages"]}.isdisjoint(
        message["id"] for message in second_page["messages"]
    )


@pytest.mark.asyncio
async def test_session_execution_state_restores_latest_root_and_pending_child_approval(async_client: AsyncClient, test_db_session):
    session_id = "session-execution-state"
    old_run_id = "old-session-run"
    root_run_id = "latest-session-run"
    child_run_id = "latest-session-child"
    base_time = datetime(2026, 1, 1, tzinfo=timezone.utc)
    test_db_session.add(SessionModel(id=session_id, title="Execution recovery"))
    test_db_session.add_all([
        RunModel(
            id=old_run_id, session_id=session_id, user_message="older turn", status="completed",
            created_at=base_time, updated_at=base_time,
        ),
        RunModel(
            id=root_run_id, session_id=session_id, user_message="latest turn", status="waiting_for_approval",
            created_at=base_time + timedelta(seconds=1), updated_at=base_time + timedelta(seconds=2),
        ),
        RunModel(
            id=child_run_id, session_id=session_id, parent_run_id=root_run_id,
            user_message="specialist turn", status="waiting_for_approval",
            created_at=base_time + timedelta(seconds=2), updated_at=base_time + timedelta(seconds=2),
        ),
        ApprovalModel(
            id="stale-approval", run_id=old_run_id, session_id=session_id,
            tool_name="old_tool", tool_input={"command": "old"}, status="pending",
            created_at=base_time + timedelta(seconds=3),
        ),
        ApprovalModel(
            id="child-pending-approval", run_id=child_run_id, session_id=session_id,
            tool_name="shell", tool_input={"command": "inspect"}, status="pending",
            created_at=base_time + timedelta(seconds=4),
        ),
    ])
    await test_db_session.commit()

    response = await async_client.get(f"/v1/sessions/{session_id}/state")

    assert response.status_code == 200
    state = response.json()
    assert state["session_id"] == session_id
    assert state["run_id"] == root_run_id
    assert state["run_status"] == "waiting_for_approval"
    assert state["approval"] == {
        "id": "child-pending-approval",
        "run_id": child_run_id,
        "session_id": session_id,
        "tool_call_id": None,
        "tool_name": "shell",
        "tool_input": {"command": "inspect"},
        "risk_level": "HIGH",
        "status": "pending",
        "decision_notes": None,
        "created_at": state["approval"]["created_at"],
        "decided_at": None,
    }
    assert state["approval"]["created_at"].startswith("2026-01-01T00:00:04")


@pytest.mark.asyncio
async def test_session_execution_state_omits_approval_after_run_is_resolved(async_client: AsyncClient, test_db_session):
    session_id = "session-execution-resolved"
    run_id = "resolved-session-run"
    base_time = datetime(2026, 1, 1, tzinfo=timezone.utc)
    test_db_session.add(SessionModel(id=session_id))
    test_db_session.add(RunModel(
        id=run_id, session_id=session_id, user_message="resolved turn", status="completed",
        created_at=base_time, updated_at=base_time,
    ))
    test_db_session.add(ApprovalModel(
        id="resolved-approval", run_id=run_id, session_id=session_id,
        tool_name="shell", tool_input={"command": "done"}, status="approved",
        created_at=base_time, decided_at=base_time,
    ))
    await test_db_session.commit()

    response = await async_client.get(f"/v1/sessions/{session_id}/state")

    assert response.status_code == 200
    assert response.json() == {
        "session_id": session_id,
        "run_id": run_id,
        "run_status": "completed",
        "client_turn_id": None,
        "approval": None,
    }


@pytest.mark.asyncio
async def test_memory_inspector_uses_cursor_pages_without_overlap(async_client: AsyncClient, test_db_session):
    base_time = datetime(2026, 1, 1, tzinfo=timezone.utc)
    test_db_session.add_all([
        MemoryModel(
            id=str(index + 1).zfill(36),
            memory_type="semantic",
            project_name="Memory Pagination Project",
            key=f"memory-{index:02d}",
            content=f"Memory content {index}",
            created_at=base_time + timedelta(seconds=index),
        )
        for index in range(31)
    ])
    await test_db_session.commit()

    first_response = await async_client.get("/v1/memory", params={"project_name": "Memory Pagination Project"})
    assert first_response.status_code == 200
    first_page = first_response.json()
    assert [item["key"] for item in first_page] == [f"memory-{index:02d}" for index in range(30, 5, -1)]
    cursor = first_response.headers.get("X-Next-Cursor")
    assert cursor

    second_response = await async_client.get(
        "/v1/memory",
        params={"project_name": "Memory Pagination Project", "cursor": cursor},
    )
    assert second_response.status_code == 200
    second_page = second_response.json()
    assert [item["key"] for item in second_page] == [f"memory-{index:02d}" for index in range(5, -1, -1)]
    assert {item["id"] for item in first_page}.isdisjoint(item["id"] for item in second_page)
    assert second_response.headers.get("X-Next-Cursor") is None


@pytest.mark.asyncio
async def test_get_missing_session_returns_404_without_creating_it(async_client: AsyncClient, test_db_session):
    session_id = "read-only-session-lookup"

    response = await async_client.get(f"/v1/sessions/{session_id}")

    assert response.status_code == 404
    assert await test_db_session.get(SessionModel, session_id) is None


@pytest.mark.asyncio
async def test_approval_rejection_flow(async_client: AsyncClient):
    session_id = "test-reject-sess"

    # 1. Trigger approval requirement
    chat_resp = await async_client.post(
        "/v1/chat",
        json={"session_id": session_id, "message": "Write confidential to confidential.txt"},
    )
    assert chat_resp.status_code == 200
    chat_data = chat_resp.json()
    assert chat_data["status"] == "waiting_for_approval"
    approval_id = chat_data["approval_id"]

    # 2. Reject the action
    decision_resp = await async_client.post(
        f"/v1/approvals/{approval_id}/decision",
        json={"decision": "rejected", "decision_notes": "Security risk."},
    )
    assert decision_resp.status_code == 200
    data = decision_resp.json()
    assert data["status"] == "rejected"
    assert "rejected by the user" in data["final_response"]

    # 3. Trying to decide again on the same approval should fail (400)
    repeat_resp = await async_client.post(
        f"/v1/approvals/{approval_id}/decision",
        json={"decision": "approved"},
    )
    assert repeat_resp.status_code == 400


@pytest.mark.asyncio
async def test_non_existent_approval_returns_404(async_client: AsyncClient):
    resp = await async_client.get("/v1/approvals/non-existent-id")
    assert resp.status_code == 404

    dec_resp = await async_client.post(
        "/v1/approvals/non-existent-id/decision",
        json={"decision": "approved"},
    )
    assert dec_resp.status_code == 404


@pytest.mark.asyncio
async def test_non_existent_run_returns_404(async_client: AsyncClient):
    resp = await async_client.get("/v1/runs/non-existent-run-id")
    assert resp.status_code == 404


@pytest.mark.asyncio
async def test_chat_turn_cancellation_is_durable_and_idempotent(async_client: AsyncClient, test_db_session):
    session_id, turn_id, run_id = "cancel-turn-session", "cancel-turn-key", "cancel-turn-run"
    test_db_session.add_all([
        SessionModel(id=session_id),
        RunModel(
            id=run_id,
            session_id=session_id,
            client_turn_id=turn_id,
            status="running",
            user_message="A long running task",
        ),
        RoutingConfirmationModel(
            id="cancel-turn-routing-confirmation",
            root_run_id=run_id,
            execution_run_id=run_id,
            session_id=session_id,
            proposed_provider="cloud",
            proposed_model="test-model",
        ),
    ])
    await test_db_session.commit()

    payload = {"session_id": session_id, "client_turn_id": turn_id}
    response = await async_client.post("/v1/runs/cancel-turn", json=payload)
    assert response.status_code == 202, response.text
    assert response.json() == {
        "run_id": run_id,
        "status": "cancellation_requested",
        "already_requested": False,
    }

    confirmation_attempt = await async_client.post(
        "/v1/routing-confirmations/cancel-turn-routing-confirmation/decision",
        json={"decision": "rejected"},
    )
    assert confirmation_attempt.status_code == 409
    confirmation = await test_db_session.get(
        RoutingConfirmationModel, "cancel-turn-routing-confirmation"
    )
    assert confirmation.status == "pending"

    run = await test_db_session.get(RunModel, run_id)
    await test_db_session.refresh(run)
    assert run.cancel_requested_at is not None
    events = list((await test_db_session.scalars(
        select(RunEventModel).where(RunEventModel.run_id == run_id)
    )).all())
    assert [event.event_type for event in events] == ["run_cancellation_requested"]

    repeated = await async_client.post("/v1/runs/cancel-turn", json=payload)
    assert repeated.status_code == 202
    assert repeated.json()["already_requested"] is True

    run.status = "completed"
    await test_db_session.commit()
    completed = await async_client.post("/v1/runs/cancel-turn", json=payload)
    assert completed.status_code == 409


@pytest.mark.asyncio
async def test_chat_turn_cancellation_rejects_unknown_turn(async_client: AsyncClient):
    response = await async_client.post(
        "/v1/runs/cancel-turn",
        json={"session_id": "missing-session", "client_turn_id": "missing-turn"},
    )
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_run_inspector_exposes_operational_trace_without_private_payloads(
    async_client: AsyncClient,
    test_db_session,
):
    session_id, run_id = "inspector-safe-session", "inspector-safe-run"
    test_db_session.add_all([
        SessionModel(id=session_id),
        RunModel(id=run_id, session_id=session_id, status="completed", user_message="private original prompt"),
        RunEventModel(run_id=run_id, event_type="request_received", payload={"message": "private original prompt"}),
        RunEventModel(run_id=run_id, event_type="context_compiled", payload={
            "estimated_tokens": 128,
            "prompt_text": "private compiled prompt",
            "objects": [{"object_id": "note-1", "object_type": "manual_note", "selected_by_user": True, "content": "private note content"}],
        }),
        RunEventModel(run_id=run_id, event_type="tool_requested", payload={
            "tool": "workspace.read", "tool_call_id": "call-1", "arguments": {"path": "private/path.txt"},
        }),
        RunEventModel(run_id=run_id, event_type="tool_executed", payload={
            "tool": "workspace.read", "tool_call_id": "call-1",
            "result": {"success": True, "output": "private tool output", "metadata": {"secret": "private metadata"}},
        }),
        RunEventModel(run_id=run_id, event_type="internal_reasoning", payload={"text": "private hidden reasoning"}),
    ])
    await test_db_session.commit()

    response = await async_client.get(f"/v1/runs/{run_id}")
    assert response.status_code == 200
    run = response.json()
    compiled = next(event for event in run["events"] if event["event_type"] == "context_compiled")
    request = next(event for event in run["events"] if event["event_type"] == "request_received")
    tool_request = next(event for event in run["events"] if event["event_type"] == "tool_requested")
    tool_result = next(event for event in run["events"] if event["event_type"] == "tool_executed")
    assert compiled["payload"]["objects"][0]["object_id"] == "note-1"
    assert "message" not in request["payload"]
    assert tool_request["payload"]["tool"] == "workspace.read"
    assert tool_result["payload"]["result"] == {"success": True}
    for private_value in (
        "private compiled prompt", "private note content",
        "private/path.txt", "private tool output", "private metadata", "private hidden reasoning",
    ):
        assert private_value not in response.text
    for private_value in ("private original prompt", "private compiled prompt", "private note content"):
        assert private_value not in str(run["events"])


@pytest.mark.asyncio
async def test_run_inspector_paginates_trace_events_with_stable_keyset_cursor(
    async_client: AsyncClient,
    test_db_session,
):
    session_id, run_id = "inspector-page-session", "inspector-page-run"
    base_time = datetime(2026, 1, 1, tzinfo=timezone.utc)
    test_db_session.add(SessionModel(id=session_id))
    test_db_session.add(RunModel(id=run_id, session_id=session_id, status="completed", user_message="hello"))
    test_db_session.add_all([
        RunEventModel(
            id=f"trace-event-{index:03d}",
            run_id=run_id,
            event_type="run_completed",
            payload={"status": str(index)},
            created_at=base_time + timedelta(seconds=index),
        )
        for index in range(5)
    ])
    await test_db_session.commit()

    first = await async_client.get(f"/v1/runs/{run_id}?page_size=2")
    assert first.status_code == 200, first.text
    assert [event["payload"]["status"] for event in first.json()["events"]] == ["0", "1"]
    cursor = first.headers.get("X-Next-Cursor")
    assert cursor

    second = await async_client.get(f"/v1/runs/{run_id}?page_size=2&cursor={cursor}")
    assert second.status_code == 200
    assert [event["payload"]["status"] for event in second.json()["events"]] == ["2", "3"]
    cursor = second.headers.get("X-Next-Cursor")
    assert cursor

    third = await async_client.get(f"/v1/runs/{run_id}?page_size=2&cursor={cursor}")
    assert third.status_code == 200
    assert [event["payload"]["status"] for event in third.json()["events"]] == ["4"]
    assert "X-Next-Cursor" not in third.headers


@pytest.mark.asyncio
async def test_run_inspector_rejects_invalid_event_cursor(async_client: AsyncClient, test_db_session):
    session_id, run_id = "inspector-invalid-cursor-session", "inspector-invalid-cursor-run"
    test_db_session.add_all([
        SessionModel(id=session_id),
        RunModel(id=run_id, session_id=session_id, status="completed", user_message="hello"),
    ])
    await test_db_session.commit()

    response = await async_client.get(f"/v1/runs/{run_id}?cursor=invalid")
    assert response.status_code == 422


@pytest.mark.asyncio
async def test_optional_api_bearer_token_protects_routes_but_leaves_probes_public(
    async_client: AsyncClient,
    monkeypatch,
):
    token = "aura-test-token-" + "x" * 32
    monkeypatch.setattr(settings, "AURA_API_TOKEN", SecretStr(token))

    missing = await async_client.get("/v1/not-a-route")
    assert missing.status_code == 401
    assert missing.json() == {
        "detail": {
            "code": "api_auth_required",
            "message": "A valid API bearer token is required.",
        }
    }
    assert missing.headers["www-authenticate"] == "Bearer"
    assert missing.headers["cache-control"] == "no-store"

    authorized_missing = await async_client.get(
        "/v1/not-a-route",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert authorized_missing.status_code == 404
    assert authorized_missing.headers["cache-control"] == "no-store"

    wrong = await async_client.get("/v1/not-a-route", headers={"Authorization": "Bearer wrong"})
    assert wrong.status_code == 401

    health = await async_client.get("/health")
    ready = await async_client.get("/ready")
    assert health.status_code == 200
    assert ready.status_code == 200

    docs = await async_client.get("/openapi.json")
    assert docs.status_code == 401
    authorized_docs = await async_client.get(
        "/openapi.json",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert authorized_docs.status_code == 200


@pytest.mark.asyncio
async def test_api_authentication_allows_cors_preflight_without_token(async_client: AsyncClient, monkeypatch):
    monkeypatch.setattr(settings, "AURA_API_TOKEN", SecretStr("aura-test-token-" + "x" * 32))

    response = await async_client.options(
        "/v1/chat",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
        },
    )

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
async def test_api_authentication_requires_token_for_non_preflight_options(async_client: AsyncClient, monkeypatch):
    monkeypatch.setattr(settings, "AURA_API_TOKEN", SecretStr("aura-test-token-" + "x" * 32))

    response = await async_client.options("/v1/not-a-route")

    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "api_auth_required"

@pytest.mark.asyncio
async def test_shared_api_token_preserves_per_automation_webhook_authentication(
    async_client: AsyncClient,
    monkeypatch,
):
    api_token = "aura-test-token-" + "x" * 32
    monkeypatch.setattr(settings, "AURA_API_TOKEN", SecretStr(api_token))

    created = await async_client.post(
        "/v1/automations",
        headers={"Authorization": f"Bearer {api_token}"},
        json={
            "name": "Signed routine",
            "instruction": "Review the deployment.",
            "interval_seconds": 3600,
            "webhook_enabled": True,
        },
    )
    assert created.status_code in {200, 201}
    record = created.json()
    webhook_path = record["webhook_path"]

    missing_secret = await async_client.post(
        webhook_path,
        headers={"X-Aura-Event-Id": "event-1"},
    )
    assert missing_secret.status_code == 401
    assert missing_secret.json()["detail"] == "Webhook authentication failed."

    valid_webhook_secret = await async_client.post(
        webhook_path,
        headers={
            "Authorization": f"Bearer {record['webhook_secret']}",
            "X-Aura-Event-Id": "invalid event id",
        },
    )
    assert valid_webhook_secret.status_code == 422
    assert "X-Aura-Event-Id" in valid_webhook_secret.json()["detail"]


@pytest.mark.asyncio
async def test_provider_failure_and_followup_persist_without_gap_or_parallel_branch(
    async_client: AsyncClient,
    test_db_session,
    monkeypatch,
):
    from app.core.errors import ProviderError
    from app.db.models import WorkspaceEdgeModel, WorkspaceObjectModel
    from app.models.base import ModelResponse
    from app.models.mock_provider import MockModelProvider
    from app.models.router import model_router
    import app.orchestrator.graph as graph_mod

    created = await async_client.post(
        "/v1/sessions",
        json={"title": "Continuity", "project_name": "Continuity Project"},
    )
    assert created.status_code in {200, 201}
    session_id = created.json()["id"]

    real_get_graph = graph_mod.get_compiled_graph

    class FailingGraph:
        async def ainvoke(self, *_args, **_kwargs):
            raise ProviderError(
                "Provider deepseek returned status 402: secret token sk-leak",
                details={"provider": "deepseek", "status_code": 402, "body": "secret token sk-leak"},
            )

    async def get_failing_graph():
        return FailingGraph()

    monkeypatch.setattr("app.api.routes.chat.get_compiled_graph", get_failing_graph)
    first_resp = await async_client.post(
        "/v1/chat",
        json={
            "session_id": session_id,
            "project_name": "Continuity Project",
            "message": "Turn one before failure.",
        },
    )
    assert first_resp.status_code == 502
    failed_run_id = first_resp.json()["details"]["run_id"]
    assert "sk-leak" not in first_resp.text

    monkeypatch.setattr("app.api.routes.chat.get_compiled_graph", real_get_graph)
    mock = model_router.get_provider("mock")
    assert isinstance(mock, MockModelProvider)
    mock.clear_queue()
    mock.queue_response(ModelResponse(content="Turn two recovered cleanly.", finish_reason="stop"))

    followup_resp = await async_client.post(
        "/v1/chat",
        json={
            "session_id": session_id,
            "project_name": "Continuity Project",
            "message": "Tiếp tục đi",
        },
    )
    assert followup_resp.status_code == 200
    followup_data = followup_resp.json()
    assert followup_data["status"] == "completed"
    assert followup_data["response"] == "Turn two recovered cleanly."

    session_resp = await async_client.get(f"/v1/sessions/{session_id}")
    assert session_resp.status_code == 200
    msgs = session_resp.json()["messages"]
    assert [m["role"] for m in msgs] == ["user", "assistant", "user", "assistant"]
    assert msgs[0]["content"] == "Turn one before failure."
    assert msgs[1]["run_id"] == failed_run_id
    assert msgs[1]["run_status"] == "failed"
    assert msgs[1]["execution_step_count"] >= 2
    assert "DeepSeek reports insufficient API balance or quota (HTTP 402)." in msgs[1]["content"]
    assert "sk-leak" not in msgs[1]["content"]
    assert msgs[2]["content"] == "Tiếp tục đi"
    assert msgs[3]["run_id"] == followup_data["run_id"]
    assert msgs[3]["run_status"] == "completed"
    assert msgs[3]["execution_step_count"] >= 2

    run1_detail = await async_client.get(f"/v1/runs/{failed_run_id}")
    run2_detail = await async_client.get(f"/v1/runs/{followup_data['run_id']}")
    assert msgs[1]["execution_step_count"] == len(run1_detail.json()["events"])
    assert msgs[3]["execution_step_count"] == len(run2_detail.json()["events"])

    objects = {
        obj.source_message_id: obj
        for obj in (
            await test_db_session.scalars(
                select(WorkspaceObjectModel).where(WorkspaceObjectModel.session_id == session_id)
            )
        ).all()
        if obj.source_message_id
    }
    edges = (
        await test_db_session.scalars(
            select(WorkspaceEdgeModel).where(WorkspaceEdgeModel.project_name == "Continuity Project")
        )
    ).all()
    edge_tuples = {(e.source_object_id, e.relation_type, e.target_object_id) for e in edges}
    u1, a1, u2, a2 = (objects[m["id"]].id for m in msgs)
    assert (u1, "reply", a1) in edge_tuples
    assert (a1, "continues", u2) in edge_tuples
    assert (u2, "reply", a2) in edge_tuples
    assert len([e for e in edges if e.relation_type == "continues"]) == 1


@pytest.mark.asyncio
async def test_session_hydration_exposes_run_status_and_step_counts_for_all_outcomes(
    async_client: AsyncClient,
    test_db_session,
):
    from datetime import datetime, timedelta, timezone
    from app.db.models import MessageModel, SessionModel

    base_time = datetime(2026, 2, 1, tzinfo=timezone.utc)
    session = SessionModel(id="sess-all-outcomes", title="All Outcomes", metadata_json={})
    test_db_session.add(session)
    await test_db_session.flush()

    outcomes = [
        ("run-done", "completed", "Done answer", 3),
        ("run-cancel", "cancelled", "Execution was stopped by user request.", 2),
        ("run-fail", "failed", "Provider request failed.", 4),
    ]
    for idx, (run_id, run_status, answer, event_count) in enumerate(outcomes):
        test_db_session.add(
            RunModel(
                id=run_id,
                session_id=session.id,
                status=run_status,
                user_message=f"Question {idx}",
                final_response=answer,
            )
        )
        test_db_session.add(
            MessageModel(
                session_id=session.id,
                role="user",
                content=f"Question {idx}",
                metadata_json={"run_id": run_id},
                created_at=base_time + timedelta(seconds=idx * 2),
            )
        )
        test_db_session.add(
            MessageModel(
                session_id=session.id,
                role="assistant",
                content=answer,
                metadata_json={"run_id": run_id, "status": run_status},
                created_at=base_time + timedelta(seconds=idx * 2 + 1),
            )
        )
        for ev_idx in range(event_count):
            test_db_session.add(
                RunEventModel(
                    run_id=run_id,
                    event_type="step_completed" if ev_idx < event_count - 1 else f"run_{run_status}",
                    payload={"step": ev_idx + 1},
                )
            )
    await test_db_session.commit()

    resp = await async_client.get(f"/v1/sessions/{session.id}")
    assert resp.status_code == 200
    assistants = [m for m in resp.json()["messages"] if m["role"] == "assistant"]
    assert [(m["run_id"], m["run_status"], m["execution_step_count"]) for m in assistants] == [
        ("run-done", "completed", 3),
        ("run-cancel", "cancelled", 2),
        ("run-fail", "failed", 4),
    ]
