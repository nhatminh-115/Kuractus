"""Persist oversized raw tool outputs inside the workspace and return folded summaries."""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import re
from typing import Any
import uuid

from app.core.errors import WorkspaceEscapeError
from app.core.settings import settings
from app.memory.log_folding import fold_large_text
from app.sandbox.workspace import resolve_workspace_path

TOOL_OUTPUTS_REL_DIR = ".kuractus/tool_outputs"
EXEMPT_OFFLOAD_TOOLS = frozenset({
    "prepare_task",
    "verify_task_step",
    "create_artifact",
    "web_search",
})
OFFLOADABLE_JSON_TEXT_FIELDS: tuple[str, ...] = ("stdout", "stderr", "output", "content", "text")
_SAFE_CALL_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")


@dataclass(frozen=True)
class ToolOffloadResult:
    content: str
    offloaded: bool
    offloaded_paths: tuple[str, ...] = ()
    skipped_due_to_permissions: bool = False
    total_lines: int = 0
    total_chars: int = 0


def sanitize_tool_call_id(tool_call_id: str | None) -> str:
    """Strictly validate tool_call_id against ^[A-Za-z0-9_-]+$, falling back to a UUID."""
    raw = (tool_call_id or "").strip()
    if raw and len(raw) <= 96 and _SAFE_CALL_ID_RE.fullmatch(raw):
        return raw
    return f"call_{uuid.uuid4().hex[:16]}"


def _file_access_blocked(constraints: Any) -> bool:
    if constraints is None:
        return False
    if isinstance(constraints, dict):
        return bool(constraints.get("no_files") or constraints.get("block_file_access"))
    return bool(getattr(constraints, "no_files", False) or getattr(constraints, "block_file_access", False))


def _write_offload_file(
    raw_text: str,
    *,
    filename_stem: str,
    workspace_root: Path | None = None,
) -> tuple[str | None, bool]:
    """Safely write raw_text under <workspace_root>/.kuractus/tool_outputs/<stem>.log."""
    rel_path = f"{TOOL_OUTPUTS_REL_DIR}/{filename_stem}.log"
    try:
        target = resolve_workspace_path(rel_path, custom_root=workspace_root)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(raw_text, encoding="utf-8")
        return rel_path, False
    except (WorkspaceEscapeError, OSError):
        return None, True


def _format_plain_offload_message(
    folded_text: str,
    *,
    total_lines: int,
    total_chars: int,
    offloaded_path: str | None,
    skipped_reason: str | None = None,
) -> str:
    header = (
        f"Full output saved to: {offloaded_path} ({total_lines} lines, {total_chars} chars). "
        "Use read_workspace_file with line ranges to inspect specific sections."
        if offloaded_path
        else (
            f"Raw output folded in memory ({total_lines} lines, {total_chars} chars); "
            f"disk offload skipped ({skipped_reason or 'unavailable'})."
        )
    )
    return f"{header}\n\n{folded_text}" if folded_text else header


def offload_tool_output(
    content: str,
    *,
    tool_name: str,
    tool_call_id: str | None,
    constraints: Any = None,
    threshold_chars: int | None = None,
    workspace_root: Path | None = None,
) -> ToolOffloadResult:
    """Offload oversized plain-text or JSON raw tool fields to disk, preserving structured metadata."""
    raw = content if isinstance(content, str) else str(content)
    limit = settings.TOOL_OUTPUT_OFFLOAD_CHAR_THRESHOLD if threshold_chars is None else int(threshold_chars)
    total_chars = len(raw)

    if tool_name in EXEMPT_OFFLOAD_TOOLS or total_chars <= limit:
        return ToolOffloadResult(
            content=raw,
            offloaded=False,
            total_lines=len(raw.splitlines()) if raw else 0,
            total_chars=total_chars,
        )

    blocked = _file_access_blocked(constraints)
    safe_id = sanitize_tool_call_id(tool_call_id)
    stripped = raw.strip()

    # Structured JSON tool response: offload only oversized raw text fields while keeping metadata intact.
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            parsed = json.loads(stripped)
        except (TypeError, ValueError):
            parsed = None
        if isinstance(parsed, dict):
            large_fields = [
                key
                for key in OFFLOADABLE_JSON_TEXT_FIELDS
                if isinstance(parsed.get(key), str) and len(parsed[key]) > limit
            ]
            if large_fields:
                updated = dict(parsed)
                saved_paths: list[str] = []
                skipped = False
                offloaded_fields: dict[str, dict[str, Any]] = {}
                single_field = len(large_fields) == 1
                max_lines = 0
                for key in large_fields:
                    field_text = parsed[key]
                    folded = fold_large_text(field_text)
                    max_lines = max(max_lines, folded.total_lines)
                    stem = safe_id if single_field else f"{safe_id}_{key}"
                    if blocked:
                        offloaded_path = None
                        skipped = True
                    else:
                        offloaded_path, write_failed = _write_offload_file(
                            field_text,
                            filename_stem=stem,
                            workspace_root=workspace_root,
                        )
                        if write_failed:
                            skipped = True
                    if offloaded_path:
                        saved_paths.append(offloaded_path)
                    updated[key] = _format_plain_offload_message(
                        folded.text,
                        total_lines=folded.total_lines,
                        total_chars=folded.total_chars,
                        offloaded_path=offloaded_path,
                        skipped_reason="permissions" if blocked else "write_error",
                    )
                    meta_entry: dict[str, Any] = {
                        "total_lines": folded.total_lines,
                        "total_chars": folded.total_chars,
                    }
                    if offloaded_path:
                        meta_entry["offloaded_path"] = offloaded_path
                    else:
                        meta_entry["offload_skipped"] = "permissions" if blocked else "write_error"
                    offloaded_fields[key] = meta_entry

                if single_field:
                    only_meta = offloaded_fields[large_fields[0]]
                    if "offloaded_path" in only_meta:
                        updated["offloaded_path"] = only_meta["offloaded_path"]
                    updated["total_lines"] = only_meta["total_lines"]
                    updated["total_chars"] = only_meta["total_chars"]
                else:
                    updated["offloaded_fields"] = offloaded_fields

                return ToolOffloadResult(
                    content=json.dumps(updated, ensure_ascii=False),
                    offloaded=bool(saved_paths),
                    offloaded_paths=tuple(saved_paths),
                    skipped_due_to_permissions=skipped and blocked,
                    total_lines=max_lines,
                    total_chars=total_chars,
                )

    # Plain-text tool output (or JSON without a single recognized oversized text field).
    folded = fold_large_text(raw)
    if blocked:
        offloaded_path = None
        skipped_due_to_permissions = True
        skipped_reason = "permissions"
    else:
        offloaded_path, write_failed = _write_offload_file(
            raw,
            filename_stem=safe_id,
            workspace_root=workspace_root,
        )
        skipped_due_to_permissions = False
        skipped_reason = "write_error" if write_failed else None

    summary = _format_plain_offload_message(
        folded.text,
        total_lines=folded.total_lines,
        total_chars=folded.total_chars,
        offloaded_path=offloaded_path,
        skipped_reason=skipped_reason,
    )
    return ToolOffloadResult(
        content=summary,
        offloaded=offloaded_path is not None,
        offloaded_paths=(offloaded_path,) if offloaded_path else (),
        skipped_due_to_permissions=skipped_due_to_permissions,
        total_lines=folded.total_lines,
        total_chars=folded.total_chars,
    )
