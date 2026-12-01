"""Per-turn limits supplied by the user and rechecked for each execution."""

import re
import unicodedata

from pydantic import BaseModel, ConfigDict

from app.approvals.capabilities import Capability
from app.mcp.adapter import MCPToolAdapter
from app.tools.base import Tool


class ExecutionConstraints(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    local_only: bool = False
    no_files: bool = False
    no_code_changes: bool = False
    approval_required: bool = False

    def tighten_from_user_message(self, message: str) -> "ExecutionConstraints":
        """Recognize explicit restrictions before any request can leave the runtime."""
        text = " ".join(unicodedata.normalize("NFKC", message).casefold().split())
        restrictions = {
            "local_only": r"\b(?:no cloud|local.only|offline only|keep (?:this|everything) (?:local|confidential|private)|do not use (?:the )?cloud|don.t use (?:the )?cloud|không dùng cloud|không sử dụng cloud|chỉ chạy local|giữ bí mật)\b",
            "no_files": r"\b(?:no file access|do not (?:access|read|open) files|don.t (?:access|read|open) files|không (?:truy cập|đọc|mở) (?:file|tệp))\b",
            "no_code_changes": r"\b(?:research only|do not (?:edit|modify|change) (?:the )?code|don.t (?:edit|modify|change) (?:the )?code|chỉ nghiên cứu|không (?:sửa|thay đổi) (?:code|mã nguồn))\b",
            "approval_required": r"\b(?:ask (?:me )?(?:for approval )?before (?:acting|executing|running)|do not execute .{0,40}without approval|không thực thi .{0,60}(?:chưa được phê duyệt|không có phê duyệt))\b",
        }
        return self.model_copy(update={
            key: getattr(self, key) or re.search(pattern, text) is not None
            for key, pattern in restrictions.items()
        })

    def blocks(self, tool: Tool) -> bool:
        capabilities = set(tool.required_capabilities)
        if self.local_only and Capability.NETWORK_ACCESS in capabilities:
            return True
        if isinstance(tool, MCPToolAdapter) and (self.local_only or self.no_files or self.no_code_changes):
            # MCP capability declarations do not attest to a server's data handling.
            return True
        execution = {Capability.SHELL_EXECUTE, Capability.SANDBOX_EXECUTE}
        if self.no_files and capabilities & {
            Capability.FILESYSTEM_READ, Capability.FILESYSTEM_WRITE, Capability.WORKSPACE_ARTIFACT_WRITE, *execution,
        }:
            return True
        return self.no_code_changes and bool(capabilities & {
            Capability.FILESYSTEM_WRITE, Capability.GIT_WRITE, *execution,
        })
