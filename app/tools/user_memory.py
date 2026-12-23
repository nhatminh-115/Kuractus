"""Low-risk built-in agent tools for transparent Global User Memory."""

from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.memory.user_memory import (
    MAX_USER_MEMORY_BODY_CHARS,
    MAX_USER_MEMORY_DESCRIPTION_CHARS,
    UserMemoryError,
    UserMemoryStore,
    user_memory_store,
)
from app.tools.base import RiskLevel, Tool, ToolResult

USER_MEMORY_TOOL_NAMES = frozenset({
    "user_memory_read",
    "user_memory_upsert",
    "user_memory_delete",
})


class _UserMemoryReadInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(
        min_length=1,
        max_length=64,
        description="Slug name of the saved user memory topic (e.g. 'preferred_language').",
    )


class _UserMemoryUpsertInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(
        min_length=1,
        max_length=64,
        description="Lowercase slug identifier (1-64 chars: a-z, 0-9, '_', '-'). Reuse existing slugs to update instead of duplicating.",
    )
    memory_type: Literal["user", "feedback", "reference"] = Field(
        description=(
            "'user' for profile/environment/preferences, "
            "'feedback' for learned rules from corrections/confirmations (include Rule, Why, When to apply), "
            "'reference' for recurring pointers or repo conventions."
        ),
    )
    description: str = Field(
        min_length=1,
        max_length=MAX_USER_MEMORY_DESCRIPTION_CHARS,
        description="Concise 1-line summary (max 140 chars) shown in MEMORY.md.",
    )
    content: str = Field(
        min_length=1,
        max_length=MAX_USER_MEMORY_BODY_CHARS,
        description="Markdown body (max 2,000 chars). Never store secrets, API keys, or passwords.",
    )


class _UserMemoryDeleteInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(
        min_length=1,
        max_length=64,
        description="Slug name of the outdated or retracted user memory topic to remove.",
    )


def _resolve_store(context: Optional[dict[str, Any]]) -> UserMemoryStore:
    if isinstance(context, dict):
        services = context.get("services")
        if isinstance(services, dict) and isinstance(services.get("user_memory_store"), UserMemoryStore):
            return services["user_memory_store"]
        explicit = context.get("user_memory_store")
        if isinstance(explicit, UserMemoryStore):
            return explicit
    return user_memory_store


def _is_file_access_blocked(context: Optional[dict[str, Any]]) -> bool:
    if not isinstance(context, dict):
        return False
    constraints = context.get("execution_constraints")
    if isinstance(constraints, dict) and constraints.get("no_files"):
        return True
    return False


class UserMemoryReadTool(Tool):
    name = "user_memory_read"
    description = (
        "Read the full Markdown content of one saved Global User Memory topic by slug name. "
        "Check the MEMORY.md index snapshot first to pick the exact topic name."
    )
    required_capabilities: list[str] = []
    risk_level = RiskLevel.LOW
    parameters_schema = _UserMemoryReadInput.model_json_schema()

    async def execute(self, input_data: dict[str, Any], context: Optional[dict[str, Any]] = None) -> ToolResult:
        if _is_file_access_blocked(context):
            return ToolResult(success=False, output="", error="User memory access is blocked by the no_files constraint.")
        try:
            args = _UserMemoryReadInput.model_validate(input_data)
            record = _resolve_store(context).get_memory(args.name)
        except ValidationError as exc:
            return ToolResult(success=False, output="", error=f"Invalid arguments: {exc.errors()[0].get('msg', 'validation failed')}")
        except UserMemoryError as exc:
            return ToolResult(success=False, output="", error=str(exc))

        if record is None:
            return ToolResult(success=False, output="", error=f"User memory '{args.name}' was not found.")
        return ToolResult(
            success=True,
            output=record.raw_markdown or record.content,
            metadata={
                "name": record.name,
                "memory_type": record.memory_type,
                "description": record.description,
                "updated_at": record.updated_at,
            },
        )


class UserMemoryUpsertTool(Tool):
    name = "user_memory_upsert"
    description = (
        "Save (ADD) or update (UPDATE) a persistent Global User Memory topic in MEMORY.md. "
        "Always inspect the MEMORY.md index first; if a topic already exists, call user_memory_read "
        "and update/merge into that file instead of creating duplicates. "
        "For feedback, include Rule, Why, and When to apply. "
        "Skip ephemeral chat or one-off requests. Never store secrets or credentials."
    )
    required_capabilities: list[str] = []
    risk_level = RiskLevel.LOW
    parameters_schema = _UserMemoryUpsertInput.model_json_schema()

    async def execute(self, input_data: dict[str, Any], context: Optional[dict[str, Any]] = None) -> ToolResult:
        if _is_file_access_blocked(context):
            return ToolResult(success=False, output="", error="User memory writes are blocked by the no_files constraint.")
        try:
            args = _UserMemoryUpsertInput.model_validate(input_data)
            record, action = _resolve_store(context).upsert_memory(
                name=args.name,
                memory_type=args.memory_type,
                description=args.description,
                content=args.content,
            )
        except ValidationError as exc:
            return ToolResult(success=False, output="", error=f"Invalid arguments: {exc.errors()[0].get('msg', 'validation failed')}")
        except UserMemoryError as exc:
            return ToolResult(success=False, output="", error=str(exc))

        return ToolResult(
            success=True,
            output=(
                f"User memory '{record.name}' ({record.memory_type}) {action}. "
                "MEMORY.md will reflect this change on the next run."
            ),
            metadata={
                "action": action,
                "name": record.name,
                "memory_type": record.memory_type,
                "description": record.description,
                "updated_at": record.updated_at,
            },
        )


class UserMemoryDeleteTool(Tool):
    name = "user_memory_delete"
    description = (
        "Delete (DELETE) an outdated, incorrect, or user-retracted Global User Memory topic "
        "and rebuild MEMORY.md."
    )
    required_capabilities: list[str] = []
    risk_level = RiskLevel.LOW
    parameters_schema = _UserMemoryDeleteInput.model_json_schema()

    async def execute(self, input_data: dict[str, Any], context: Optional[dict[str, Any]] = None) -> ToolResult:
        if _is_file_access_blocked(context):
            return ToolResult(success=False, output="", error="User memory deletion is blocked by the no_files constraint.")
        try:
            args = _UserMemoryDeleteInput.model_validate(input_data)
            store = _resolve_store(context)
            existing = store.get_memory(args.name)
            deleted = store.delete_memory(args.name)
        except ValidationError as exc:
            return ToolResult(success=False, output="", error=f"Invalid arguments: {exc.errors()[0].get('msg', 'validation failed')}")
        except UserMemoryError as exc:
            return ToolResult(success=False, output="", error=str(exc))

        if not deleted:
            return ToolResult(success=False, output="", error=f"User memory '{args.name}' was not found.")
        return ToolResult(
            success=True,
            output=f"User memory '{args.name}' deleted. MEMORY.md will reflect this change on the next run.",
            metadata={
                "action": "deleted",
                "name": args.name,
                "memory_type": existing.memory_type if existing else None,
                "description": existing.description if existing else None,
            },
        )
