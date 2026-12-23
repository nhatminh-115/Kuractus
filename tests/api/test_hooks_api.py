"""API tests for Governance Hooks & Guardrails (/v1/hooks)."""

from __future__ import annotations

import pytest
from httpx import AsyncClient


@pytest.mark.asyncio
async def test_hooks_api_crud_builtin_protection_and_dry_run(async_client: AsyncClient):
    listed = await async_client.get("/v1/hooks")
    assert listed.status_code == 200
    hooks = listed.json()["hooks"]
    builtin_ids = {h["id"] for h in hooks if h["source"] == "builtin"}
    assert builtin_ids == {
        "sensitive_file_and_command_guard",
        "instant_syntax_verifier",
        "outbound_secret_scrubber",
        "unverified_plan_gate",
    }

    # Built-in edit & delete return 403
    assert (await async_client.put("/v1/hooks/sensitive_file_and_command_guard", json={"name": "Nope"})).status_code == 403
    assert (await async_client.delete("/v1/hooks/sensitive_file_and_command_guard")).status_code == 403

    # Validation error returns 400
    bad = await async_client.post("/v1/hooks", json={
        "name": "Invalid pattern",
        "event": "PostToolUse",
        "kind": "pattern_block",
        "path_glob": "*.py",
    })
    assert bad.status_code == 400

    # Create custom pattern_block hook
    created = await async_client.post("/v1/hooks", json={
        "name": "Block DROP TABLE",
        "event": "PreToolUse",
        "kind": "pattern_block",
        "tool_matcher": "sandbox_shell_execute",
        "argument_regex": r"DROP\s+TABLE",
        "block_message": "Destructive SQL blocked.",
    })
    assert created.status_code == 201
    hook_id = created.json()["id"]
    assert created.json()["source"] == "custom"

    # Dry-run test blocks matching payload and allows benign payload
    blocked_test = await async_client.post(f"/v1/hooks/{hook_id}/test", json={
        "tool_name": "sandbox_shell_execute",
        "arguments": {"command": "psql -c 'DROP TABLE users;'"},
    })
    assert blocked_test.status_code == 200
    assert blocked_test.json()["matched"] is True
    assert blocked_test.json()["decision"] == "block"
    assert blocked_test.json()["message"] == "Destructive SQL blocked."

    allowed_test = await async_client.post(f"/v1/hooks/{hook_id}/test", json={
        "tool_name": "sandbox_shell_execute",
        "arguments": {"command": "psql -c 'SELECT 1;'"},
    })
    assert allowed_test.status_code == 200
    assert allowed_test.json()["decision"] == "allow"

    # Dry-run test on built-in secret scrubber
    scrub_test = await async_client.post("/v1/hooks/outbound_secret_scrubber/test", json={
        "tool_name": "sandbox_shell_execute",
        "output": "API_KEY=sk-1234567890abcdefghijklmnop",
    })
    assert scrub_test.status_code == 200
    assert scrub_test.json()["action"] == "redact"
    assert "[REDACTED_SECRET]" in scrub_test.json()["modified_output"]

    # Toggle built-in enabled state and restore
    disabled = await async_client.patch("/v1/hooks/unverified_plan_gate/enabled", json={"enabled": False})
    assert disabled.status_code == 200
    assert disabled.json()["enabled"] is False
    restored = await async_client.patch("/v1/hooks/unverified_plan_gate/enabled", json={"enabled": True})
    assert restored.status_code == 200
    assert restored.json()["enabled"] is True

    # Update custom hook
    updated = await async_client.put(f"/v1/hooks/{hook_id}", json={"block_message": "SQL drop denied."})
    assert updated.status_code == 200
    assert updated.json()["block_message"] == "SQL drop denied."

    # Delete custom hook and confirm 404 afterwards
    deleted = await async_client.delete(f"/v1/hooks/{hook_id}")
    assert deleted.status_code == 204
    missing = await async_client.post(f"/v1/hooks/{hook_id}/test", json={"tool_name": "sandbox_shell_execute"})
    assert missing.status_code == 404
