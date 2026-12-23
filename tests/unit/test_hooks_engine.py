"""Unit tests for the deterministic Governance Hooks Engine."""

from __future__ import annotations

from pathlib import Path
import sys
import pytest

from app.governance.hooks import (
    MAX_STOP_HOOK_RETRIES,
    HookConflictError,
    HookContext,
    HookEngine,
    HookForbiddenError,
    HookValidationError,
)


def _py_cmd(code: str) -> str:
    # Quote executable and inline code safely for shlex.split on both Windows and POSIX.
    exe = sys.executable.replace("\\", "/")
    escaped = code.replace('"', '\\"')
    return f'"{exe}" -c "{escaped}"'


def test_sensitive_file_and_command_guard_builtin(tmp_path: Path):
    engine = HookEngine(config_path=tmp_path / "hooks.json")

    # Blocks .env and private key files
    env_res = engine.evaluate(
        "PreToolUse",
        HookContext(event="PreToolUse", tool_name="read_workspace_file", arguments={"path": ".env"}),
    )
    assert env_res.blocked is True
    assert env_res.blocking_hook_id == "sensitive_file_and_command_guard"

    key_res = engine.evaluate(
        "PreToolUse",
        HookContext(event="PreToolUse", tool_name="write_workspace_file", arguments={"path": "certs/server.pem"}),
    )
    assert key_res.blocked is True

    # Allows .env.example and normal files
    example_res = engine.evaluate(
        "PreToolUse",
        HookContext(event="PreToolUse", tool_name="read_workspace_file", arguments={"path": ".env.example"}),
    )
    assert example_res.blocked is False

    normal_res = engine.evaluate(
        "PreToolUse",
        HookContext(event="PreToolUse", tool_name="read_workspace_file", arguments={"path": "src/main.py"}),
    )
    assert normal_res.blocked is False

    # Blocks destructive shell command
    rm_res = engine.evaluate(
        "PreToolUse",
        HookContext(event="PreToolUse", tool_name="sandbox_shell_execute", arguments={"command": "rm -rf /"}),
    )
    assert rm_res.blocked is True
    assert "rm -rf" in rm_res.block_reason

    force_push = engine.evaluate(
        "PreToolUse",
        HookContext(event="PreToolUse", tool_name="sandbox_shell_execute", arguments={"command": "git push --force origin main"}),
    )
    assert force_push.blocked is True

    safe_cmd = engine.evaluate(
        "PreToolUse",
        HookContext(event="PreToolUse", tool_name="sandbox_shell_execute", arguments={"command": "pytest -q"}),
    )
    assert safe_cmd.blocked is False


def test_instant_syntax_verifier_builtin(tmp_path: Path):
    engine = HookEngine(config_path=tmp_path / "hooks.json")

    bad_py = engine.evaluate(
        "PostToolUse",
        HookContext(
            event="PostToolUse",
            tool_name="write_workspace_file",
            arguments={"path": "broken.py", "content": "def x(:\n    pass\n"},
            result_success=True,
            output="Wrote broken.py",
        ),
    )
    assert bad_py.blocked is False
    assert len(bad_py.feedback) == 1
    assert "instant_syntax_verifier" in bad_py.feedback[0]
    assert "line 1" in bad_py.feedback[0].lower()

    good_py = engine.evaluate(
        "PostToolUse",
        HookContext(
            event="PostToolUse",
            tool_name="write_workspace_file",
            arguments={"path": "ok.py", "content": "def ok():\n    return 42\n"},
            result_success=True,
            output="Wrote ok.py",
        ),
    )
    assert good_py.feedback == []

    bad_json = engine.evaluate(
        "PostToolUse",
        HookContext(
            event="PostToolUse",
            tool_name="write_workspace_file",
            arguments={"path": "cfg.json", "content": '{"a": 1,}'},
            result_success=True,
            output="Wrote cfg.json",
        ),
    )
    assert len(bad_json.feedback) == 1
    assert "instant_syntax_verifier" in bad_json.feedback[0]
    assert "line" in bad_json.feedback[0].lower()

    good_json = engine.evaluate(
        "PostToolUse",
        HookContext(
            event="PostToolUse",
            tool_name="write_workspace_file",
            arguments={"path": "cfg.json", "content": '{"a": 1}'},
            result_success=True,
            output="Wrote cfg.json",
        ),
    )
    assert good_json.feedback == []


def test_outbound_secret_scrubber_builtin(tmp_path: Path):
    engine = HookEngine(config_path=tmp_path / "hooks.json")
    raw = (
        "OPENAI=sk-1234567890abcdefghijklmnop\n"
        "GH=ghp_1234567890abcdefghij1234\n"
        "AWS=AKIA1234567890ABCDEF\n"
        "KEY=-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n"
    )
    res = engine.evaluate(
        "PostToolUse",
        HookContext(event="PostToolUse", tool_name="sandbox_shell_execute", output=raw, result_success=True),
    )
    assert res.blocked is False
    assert res.modified_output is not None
    assert "sk-1234567890" not in res.modified_output
    assert "ghp_1234567890" not in res.modified_output
    assert "AKIA1234567890ABCDEF" not in res.modified_output
    assert "BEGIN RSA PRIVATE KEY" not in res.modified_output
    assert res.modified_output.count("[REDACTED_SECRET]") == 4
    assert any(o.action == "redact" for o in res.outcomes)


def test_unverified_plan_gate_retry_cap(tmp_path: Path):
    engine = HookEngine(config_path=tmp_path / "hooks.json")
    pending_assessment = {
        "steps": [
            {"action": "Inspect code", "status": "verified"},
            {"action": "Run tests", "status": "pending"},
        ]
    }

    first = engine.evaluate(
        "PreStop",
        HookContext(
            event="PreStop",
            autonomous_task=True,
            task_assessment=pending_assessment,
            step_number=2,
            max_steps=10,
            stop_hook_retries=0,
        ),
    )
    assert first.blocked is True
    assert first.blocking_hook_id == "unverified_plan_gate"
    assert "2" in first.block_reason

    capped = engine.evaluate(
        "PreStop",
        HookContext(
            event="PreStop",
            autonomous_task=True,
            task_assessment=pending_assessment,
            step_number=2,
            max_steps=10,
            stop_hook_retries=MAX_STOP_HOOK_RETRIES,
        ),
    )
    assert capped.blocked is False

    at_max_steps = engine.evaluate(
        "PreStop",
        HookContext(
            event="PreStop",
            autonomous_task=True,
            task_assessment=pending_assessment,
            step_number=10,
            max_steps=10,
            stop_hook_retries=0,
        ),
    )
    assert at_max_steps.blocked is False


def test_custom_pattern_block_and_builtin_protection(tmp_path: Path):
    engine = HookEngine(config_path=tmp_path / "hooks.json")
    created = engine.create_hook(
        name="No lockfile edits",
        event="PreToolUse",
        kind="pattern_block",
        tool_matcher="write_workspace_file",
        path_glob="*lock.json",
        block_message="Do not modify lockfiles manually.",
    )
    assert created.source == "custom"

    blocked = engine.evaluate(
        "PreToolUse",
        HookContext(event="PreToolUse", tool_name="write_workspace_file", arguments={"path": "web/package-lock.json"}),
    )
    assert blocked.blocked is True
    assert blocked.block_reason == "Do not modify lockfiles manually."

    allowed = engine.evaluate(
        "PreToolUse",
        HookContext(event="PreToolUse", tool_name="write_workspace_file", arguments={"path": "web/package.json"}),
    )
    assert allowed.blocked is False

    with pytest.raises(HookForbiddenError):
        engine.update_hook("sensitive_file_and_command_guard", name="Tamper")
    with pytest.raises(HookForbiddenError):
        engine.delete_hook("sensitive_file_and_command_guard")
    with pytest.raises(HookValidationError):
        engine.create_hook(name="Bad pattern", event="PostToolUse", kind="pattern_block", path_glob="*.py")
    with pytest.raises(HookConflictError):
        engine.create_hook(hook_id=created.id, name="Dup", event="PreToolUse", kind="pattern_block", path_glob="*.txt")


def test_custom_command_hook_exit_semantics_timeout_and_constraints(tmp_path: Path):
    engine = HookEngine(config_path=tmp_path / "hooks.json")

    allow_hook = engine.create_hook(
        name="Allow with note",
        event="PreToolUse",
        kind="command",
        tool_matcher="read_workspace_file",
        command=_py_cmd("import sys; data=sys.stdin.read(); print('Checked:' + str('read_workspace_file' in data))"),
        timeout_seconds=10,
    )
    allow_res = engine.dry_run_hook(
        allow_hook.id,
        HookContext(event="PreToolUse", tool_name="read_workspace_file", arguments={"path": "a.py"}),
    )
    assert allow_res.decision == "allow"
    assert allow_res.action == "feedback"
    assert "Checked:True" in allow_res.message

    # Respects block_code_changes_and_execution constraint
    skipped = engine.evaluate(
        "PreToolUse",
        HookContext(
            event="PreToolUse",
            tool_name="read_workspace_file",
            arguments={"path": "a.py"},
            block_code_changes_and_execution=True,
        ),
    )
    assert skipped.blocked is False
    assert skipped.feedback == []

    block_hook = engine.create_hook(
        name="Block exit 2",
        event="PreToolUse",
        kind="command",
        tool_matcher="write_workspace_file",
        command=_py_cmd("import sys; sys.stderr.write('policy rejected'); sys.exit(2)"),
        timeout_seconds=10,
    )
    block_res = engine.dry_run_hook(
        block_hook.id,
        HookContext(event="PreToolUse", tool_name="write_workspace_file", arguments={"path": "b.py"}),
    )
    assert block_res.decision == "block"
    assert "policy rejected" in block_res.message

    fail_open_hook = engine.create_hook(
        name="Fail open exit 1",
        event="PreToolUse",
        kind="command",
        tool_matcher="read_workspace_file",
        command=_py_cmd("import sys; sys.stderr.write('hook crashed'); sys.exit(1)"),
        timeout_seconds=10,
    )
    fail_open_res = engine.dry_run_hook(
        fail_open_hook.id,
        HookContext(event="PreToolUse", tool_name="read_workspace_file", arguments={"path": "c.py"}),
    )
    assert fail_open_res.decision == "allow"
    assert fail_open_res.action == "fail_open"

    timeout_hook = engine.create_hook(
        name="Timeout fail open",
        event="PreToolUse",
        kind="command",
        tool_matcher="read_workspace_file",
        command=_py_cmd("import time; time.sleep(5)"),
        timeout_seconds=1,
    )
    timeout_res = engine.dry_run_hook(
        timeout_hook.id,
        HookContext(event="PreToolUse", tool_name="read_workspace_file", arguments={"path": "d.py"}),
    )
    assert timeout_res.decision == "allow"
    assert timeout_res.action == "fail_open"
    assert "timed out" in timeout_res.message.lower()
