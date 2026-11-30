from pathlib import Path
import uuid

from sqlalchemy import select

from app.db.models import RunEventModel
from app.models.base import ModelResponse, ToolCallRequest
from app.models.router import model_router


def tool_turn(provider, name, call_id, arguments):
    provider.queue_response(ModelResponse(
        tool_calls=[ToolCallRequest(id=call_id, name=name, arguments=arguments)],
        finish_reason="tool_calls",
    ))


async def test_simple_autonomous_turn_answers_without_loading_a_skill(async_client):
    provider = model_router.get_provider("mock")
    response = await async_client.post("/v1/chat", json={
        "session_id": "autonomous-simple", "message": "What is 2 plus 2?",
        "execution_constraints": {},
    })
    assert response.json()["status"] == "completed"
    assert len(provider.call_history) == 1
    assert [tool.name for tool in provider.call_history[0].tools] == ["prepare_task"]


async def test_autonomous_turn_loads_only_requested_skill_and_verifies_plan(
    async_client, test_db_session, setup_test_workspace: Path,
):
    (setup_test_workspace / "sample.py").write_text("VERSION = 3", encoding="utf-8")
    provider = model_router.get_provider("mock")
    tool_turn(provider, "prepare_task", "prepare", {
        "intent": "Inspect the sample and explain its version",
        "complexity": "medium",
        "skills": ["coding", "writing"],
        "steps": [
            {"action": "Read sample", "check": "Observe VERSION in the file", "tool_backed": True},
            {"action": "Summarize", "check": "Report the observed version", "tool_backed": False},
        ],
    })
    tool_turn(provider, "read_workspace_file", "read-sample", {"path": "sample.py"})
    tool_turn(provider, "verify_task_step", "check-sample", {
        "step": 1, "status": "verified", "observations": ["read-sample"], "finding": "File says VERSION = 3.",
    })
    tool_turn(provider, "verify_task_step", "check-summary", {
        "step": 2, "status": "verified", "finding": "The summary states the observed version.",
    })
    provider.queue_response(ModelResponse(content="The sample sets VERSION to 3."))
    response = await async_client.post("/v1/chat", json={
        "session_id": "autonomous-plan", "message": "Read sample.py and summarize the version. Don't edit code.",
        "execution_constraints": {"approval_required": True},
    })
    paused = response.json()
    assert paused["status"] == "waiting_for_approval"
    assert "read_workspace_file" in paused["response"]
    available = {tool.name for tool in provider.call_history[1].tools}
    assert "read_workspace_file" in available
    assert available.isdisjoint({"write_workspace_file", "sandbox_shell_execute", "delegate_task", "research_search"})
    resumed = await async_client.post(f"/v1/approvals/{paused['approval_id']}/decision", json={"decision": "approved"})
    assert resumed.status_code == 200
    assert len(provider.call_history) == 5
    assert any("Observation ID: read-sample" in msg.content for msg in provider.call_history[2].messages)
    event = await test_db_session.scalar(select(RunEventModel).where(
        RunEventModel.run_id == paused["run_id"], RunEventModel.event_type == "task_step_recorded"
    ).order_by(RunEventModel.created_at.desc()).limit(1))
    assert [step["status"] for step in event.payload["steps"]] == ["verified", "verified"]


async def test_tool_before_skill_load_is_blocked_even_when_the_model_invents_it(async_client):
    provider = model_router.get_provider("mock")
    tool_turn(provider, "read_workspace_file", "unscoped", {"path": "private.txt"})
    provider.queue_response(ModelResponse(content="No file was accessed."))
    response = await async_client.post("/v1/chat", json={
        "session_id": "autonomous-guard", "message": "No file access. Give me a short greeting.",
        "execution_constraints": {},
    })
    assert response.json()["status"] == "completed"
    result = response.json()["tool_results"][0]["result"]
    assert result["success"] is False
    assert "unavailable in the active scope" in result["error"]


async def test_model_cannot_complete_plan_without_verification(async_client):
    provider = model_router.get_provider("mock")
    tool_turn(provider, "prepare_task", "prepare", {
        "intent": "Inspect a project file",
        "complexity": "medium",
        "skills": ["coding"],
        "steps": [{"action": "Read", "check": "Find the version", "tool_backed": True}],
    })
    provider.queue_response(ModelResponse(content="Looks complete."))
    response = await async_client.post("/v1/chat", json={
        "session_id": "autonomous-unverified", "message": "Inspect the project version.",
        "execution_constraints": {},
    })
    assert response.json()["status"] == "failed"
    assert response.json()["response"].startswith("Some plan steps could not be verified.")


async def test_local_only_library_reference_blocks_cloud_even_with_explicit_model(async_client, monkeypatch):
    cloud = model_router.get_provider("openai")

    async def unexpected_cloud_call(*args, **kwargs):
        raise AssertionError("Local-only attachment reached the cloud adapter.")

    monkeypatch.setattr(cloud, "generate", unexpected_cloud_call)
    project_name = "Kuractus Project"
    file_id = str(uuid.uuid4())
    created = await async_client.post("/v1/workspace/library", json={
        "id": file_id, "name": "Private source", "kind": "TXT", "collection": "Reference",
        "privacy_policy": "local_only", "project_names": [project_name],
    })
    assert created.status_code == 201
    response = await async_client.post("/v1/chat", json={
        "session_id": "private-library-turn", "project_name": project_name,
        "message": "Use the attached source.", "model_override": "openai:gpt-4o-mini",
        "execution_constraints": {}, "context_object_ids": [file_id],
        "context_attachments": [{"object_id": file_id, "text": "confidential file contents"}],
    })
    assert response.status_code == 403
    assert "confidential file contents" not in response.text


async def test_malformed_internal_tool_arguments_are_rejected_before_approval(async_client):
    provider = model_router.get_provider("mock")
    tool_turn(provider, "prepare_task", "prepare", {
        "intent": "Write a project note", "complexity": "simple", "skills": ["writing"],
    })
    tool_turn(provider, "write_workspace_file", "malformed", {"path": 123, "content": "note"})
    provider.queue_response(ModelResponse(content="I could not save the note because the file path is invalid."))
    response = (await async_client.post("/v1/chat", json={
        "session_id": "autonomous-malformed", "message": "Save a project note.",
        "execution_constraints": {},
    })).json()
    assert response["status"] == "completed"
    assert response["approval_id"] is None
    assert response["tool_results"][0]["result"]["error_category"] == "invalid_arguments"
