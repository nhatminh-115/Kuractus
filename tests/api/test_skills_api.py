"""API and orchestrator integration tests for global Agent Skills (/v1/skills)."""

from __future__ import annotations

from pathlib import Path
import pytest
from httpx import AsyncClient

from app.models.base import ModelResponse, ToolCallRequest
from app.models.router import model_router


@pytest.mark.asyncio
async def test_skills_api_crud_validation_and_live_chat_activation(
    async_client: AsyncClient,
    setup_test_workspace: Path,
):
    # 1. List built-ins and capabilities
    listed = await async_client.get("/v1/skills")
    assert listed.status_code == 200
    data = listed.json()
    builtin_names = [s["name"] for s in data["skills"] if s["source"] == "builtin"]
    assert builtin_names == ["artifacts", "coding", "research", "web_research", "writing"]
    cap_ids = {opt["capability"] for opt in data["available_capabilities"]}
    assert {"workspace.files.read", "web.search", "sandbox.execute"} <= cap_ids

    # 2. Validation failures (400/409/403)
    bad_slug = await async_client.post("/v1/skills", json={
        "name": "../escape",
        "description": "Invalid",
        "capabilities": [],
        "body": "Body",
    })
    assert bad_slug.status_code == 400

    bad_cap = await async_client.post("/v1/skills", json={
        "name": "good_slug",
        "description": "Bad cap",
        "capabilities": ["unknown.capability"],
        "body": "Body",
    })
    assert bad_cap.status_code == 400

    reserved_slug = await async_client.post("/v1/skills", json={
        "name": "coding",
        "description": "Collision",
        "capabilities": [],
        "body": "Body",
    })
    assert reserved_slug.status_code == 409

    forbidden_edit = await async_client.put("/v1/skills/coding", json={"description": "Tamper"})
    assert forbidden_edit.status_code == 403

    forbidden_del = await async_client.delete("/v1/skills/coding")
    assert forbidden_del.status_code == 403

    # 3. Create custom skill via structured JSON
    created = await async_client.post("/v1/skills", json={
        "name": "repo_auditor",
        "description": "Activate when auditing repository config files.",
        "capabilities": ["workspace.files.read"],
        "body": "## Repo Auditor Instructions\nAlways inspect package manifests first.",
    })
    assert created.status_code == 201
    assert created.json()["source"] == "custom"
    assert created.json()["capabilities"] == ["workspace.files.read"]

    # 4. Import instruction-only skill via raw_markdown (no capabilities)
    imported = await async_client.post("/v1/skills", json={
        "raw_markdown": (
            "---\n"
            "name: brevity_style\n"
            "description: Keep summaries tight and bulleted.\n"
            "---\n\n"
            "Use at most three bullets per section."
        ),
    })
    assert imported.status_code == 201
    assert imported.json()["capabilities"] == []

    # 5. Live hot-reload into autonomous /v1/chat turn without app restart
    (setup_test_workspace / "manifest.json").write_text('{"service": "kuractus"}', encoding="utf-8")
    provider = model_router.get_provider("mock")
    provider.queue_response(ModelResponse(
        tool_calls=[ToolCallRequest(
            id="prep-custom",
            name="prepare_task",
            arguments={"intent": "Audit manifest", "complexity": "simple", "skills": ["repo_auditor"]},
        )],
        finish_reason="tool_calls",
    ))
    provider.queue_response(ModelResponse(
        tool_calls=[ToolCallRequest(id="read-man", name="read_workspace_file", arguments={"path": "manifest.json"})],
        finish_reason="tool_calls",
    ))
    provider.queue_response(ModelResponse(content="Audited manifest.json via repo_auditor.", finish_reason="stop"))

    chat_resp = await async_client.post("/v1/chat", json={
        "session_id": "skills-live-hotreload",
        "message": "Audit manifest.json",
        "execution_constraints": {},
    })
    assert chat_resp.status_code == 200
    assert chat_resp.json()["status"] == "completed"
    # System prompt only contains metadata description, not full body
    first_sys = provider.call_history[0].messages[0].content
    assert "repo_auditor: Activate when auditing repository config files." in first_sys
    assert "## Repo Auditor Instructions" not in first_sys
    # Tool result of prepare_task loaded full Markdown instructions and unlocked read_workspace_file
    second_turn_msgs = provider.call_history[1].messages
    assert any("## Repo Auditor Instructions" in (m.content or "") for m in second_turn_msgs if m.role == "tool")

    # 6. Update custom skill, toggle built-in, duplicate built-in, and delete custom skill
    updated = await async_client.put("/v1/skills/repo_auditor", json={
        "description": "Updated repo audit trigger.",
    })
    assert updated.status_code == 200
    assert updated.json()["description"] == "Updated repo audit trigger."

    toggled = await async_client.patch("/v1/skills/writing/enabled", json={"enabled": False})
    assert toggled.status_code == 200
    assert toggled.json()["enabled"] is False
    re_enabled = await async_client.patch("/v1/skills/writing/enabled", json={"enabled": True})
    assert re_enabled.status_code == 200 and re_enabled.json()["enabled"] is True

    dup = await async_client.post("/v1/skills/writing/duplicate")
    assert dup.status_code == 201
    assert dup.json()["name"] == "writing_custom"
    assert dup.json()["source"] == "custom"

    for slug in ("repo_auditor", "brevity_style", "writing_custom"):
        deleted = await async_client.delete(f"/v1/skills/{slug}")
        assert deleted.status_code == 204
