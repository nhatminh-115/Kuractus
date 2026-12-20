"""Unit tests for oversized tool-output offloading and ReadWorkspaceFileTool line ranges."""

from __future__ import annotations

import json
import re

import pytest

from app.core.settings import settings
from app.orchestrator.task_policy import ExecutionConstraints
from app.tools.offload import offload_tool_output
from app.tools.workspace import ReadWorkspaceFileTool


def _make_big_log(lines_count: int = 300) -> str:
    rows = ["HEADER: start of build execution"]
    for i in range(lines_count):
        if i == lines_count // 2:
            rows.append("[ERROR] [linker]: undefined reference to kuractus_core_init")
        elif i % 10 == 0:
            rows.append(f"[WARN] [1703012.{i:03d}] unused variable tmp_{i} in module foo")
        else:
            rows.append(f"[INFO] compiling translation unit src/module_{i:04d}.cpp with flags -O2 -Wall")
    rows.append("TAIL: build failed with exit_code=2")
    return "\n".join(rows)


def test_plain_tool_output_offloads_to_workspace_and_returns_folded_summary(setup_test_workspace):
    raw = _make_big_log(320)
    assert len(raw) > settings.TOOL_OUTPUT_OFFLOAD_CHAR_THRESHOLD

    res = offload_tool_output(
        raw,
        tool_name="sandbox_shell_execute",
        tool_call_id="shell_call-42",
        workspace_root=setup_test_workspace,
    )

    assert res.offloaded is True
    assert res.offloaded_paths == (".kuractus/tool_outputs/shell_call-42.log",)
    saved = setup_test_workspace / ".kuractus" / "tool_outputs" / "shell_call-42.log"
    assert saved.exists()
    assert saved.read_text(encoding="utf-8") == raw

    assert "Full output saved to: .kuractus/tool_outputs/shell_call-42.log" in res.content
    assert f"({res.total_lines} lines, {res.total_chars} chars)" in res.content
    assert "read_workspace_file" in res.content
    assert "[ERROR] [linker]: undefined reference to kuractus_core_init" in res.content
    assert "TAIL: build failed with exit_code=2" in res.content


def test_structured_json_output_preserves_metadata_while_offloading_large_field(setup_test_workspace):
    big_stdout = _make_big_log(320)
    payload = {
        "source_id": "src-001",
        "alternate_ids": ["alt-1", "alt-2"],
        "url": "https://docs.example.test/build",
        "artifact_id": "art-99",
        "revision": 3,
        "exit_code": 2,
        "status": "failed",
        "stdout": big_stdout,
    }
    raw_json = json.dumps(payload)

    res = offload_tool_output(
        raw_json,
        tool_name="sandbox_shell_execute",
        tool_call_id="json-call-7",
        workspace_root=setup_test_workspace,
    )

    assert res.offloaded is True
    parsed = json.loads(res.content)
    assert parsed["source_id"] == "src-001"
    assert parsed["alternate_ids"] == ["alt-1", "alt-2"]
    assert parsed["url"] == "https://docs.example.test/build"
    assert parsed["artifact_id"] == "art-99"
    assert parsed["revision"] == 3
    assert parsed["exit_code"] == 2
    assert parsed["status"] == "failed"
    assert parsed["offloaded_path"] == ".kuractus/tool_outputs/json-call-7.log"
    assert parsed["total_chars"] == len(big_stdout)
    assert "[ERROR] [linker]: undefined reference to kuractus_core_init" in parsed["stdout"]
    saved = setup_test_workspace / ".kuractus" / "tool_outputs" / "json-call-7.log"
    assert saved.read_text(encoding="utf-8") == big_stdout


def test_path_traversal_id_sanitized_and_file_access_constraint_skips_disk_write(setup_test_workspace):
    raw = _make_big_log(300)

    evil = offload_tool_output(
        raw,
        tool_name="sandbox_shell_execute",
        tool_call_id="../../evil",
        workspace_root=setup_test_workspace,
    )
    assert evil.offloaded is True
    rel_path = evil.offloaded_paths[0]
    assert re.fullmatch(r"\.kuractus/tool_outputs/call_[0-9a-f]{16}\.log", rel_path)
    assert not (setup_test_workspace.parent / "evil.log").exists()
    assert (setup_test_workspace / rel_path).exists()

    # ExecutionConstraints(no_files=True) skips disk write without crashing
    blocked = offload_tool_output(
        raw,
        tool_name="sandbox_shell_execute",
        tool_call_id="blocked-1",
        constraints=ExecutionConstraints(no_files=True),
        workspace_root=setup_test_workspace,
    )
    assert blocked.offloaded is False
    assert blocked.skipped_due_to_permissions is True
    assert not (setup_test_workspace / ".kuractus" / "tool_outputs" / "blocked-1.log").exists()
    assert "disk offload skipped (permissions)" in blocked.content
    assert "[ERROR] [linker]: undefined reference to kuractus_core_init" in blocked.content

    # block_file_access dict flag also skips disk write cleanly
    blocked_dict = offload_tool_output(
        raw,
        tool_name="sandbox_shell_execute",
        tool_call_id="blocked-2",
        constraints={"block_file_access": True},
        workspace_root=setup_test_workspace,
    )
    assert blocked_dict.offloaded is False
    assert blocked_dict.skipped_due_to_permissions is True
    assert not (setup_test_workspace / ".kuractus" / "tool_outputs" / "blocked-2.log").exists()

    # Exempt metadata-critical tools are never offloaded
    for exempt_name in ("prepare_task", "verify_task_step", "create_artifact", "web_search"):
        unchanged = offload_tool_output(
            raw,
            tool_name=exempt_name,
            tool_call_id="exempt-1",
            workspace_root=setup_test_workspace,
        )
        assert unchanged.offloaded is False
        assert unchanged.content == raw


@pytest.mark.asyncio
async def test_read_workspace_file_supports_line_ranges_on_large_offloaded_logs(setup_test_workspace):
    log_dir = setup_test_workspace / ".kuractus" / "tool_outputs"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = log_dir / "huge_output.log"
    lines = [f"line-{i:04d} " + ("x" * 90) for i in range(1, 3501)]  # > 340 KB (> 256 KB full-read cap)
    log_file.write_text("\n".join(lines), encoding="utf-8")
    assert log_file.stat().st_size > 256 * 1024

    tool = ReadWorkspaceFileTool()
    full_res = await tool.execute({"path": ".kuractus/tool_outputs/huge_output.log"})
    assert full_res.success is False
    assert "start_line/end_line" in (full_res.error or "")

    slice_res = await tool.execute({
        "path": ".kuractus/tool_outputs/huge_output.log",
        "start_line": 1200,
        "end_line": 1203,
    })
    assert slice_res.success is True
    assert "L1200: line-1200 " in slice_res.output
    assert "L1203: line-1203 " in slice_res.output
    assert "L1199:" not in slice_res.output
    assert "L1204:" not in slice_res.output
    assert slice_res.metadata["total_lines"] == 3500
    assert slice_res.metadata["start_line"] == 1200
    assert slice_res.metadata["end_line"] == 1203
