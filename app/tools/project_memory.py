"""Low-risk built-in agent tools for isolated file-backed Project Memory."""

from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.memory.project_memory import (
    MAX_PROJECT_MEMORY_BODY_CHARS,
    MAX_PROJECT_MEMORY_DESCRIPTION_CHARS,
    ProjectMemoryError,
    ProjectMemoryStore,
    project_memory_store,
)
from app.tools.base import RiskLevel, Tool, ToolResult

PROJECT_MEMORY_TOOL_NAMES = frozenset({
    "project_memory_read",
    "project_memory_upsert",
    "project_memory_delete",
})


class _ProjectMemoryReadInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(
        min_length=1,
        max_length=64,
        description="Slug name of the saved project memory topic (e.g. 'architecture_stack').",
    )


class _ProjectMemoryUpsertInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(
        min_length=1,
        max_length=64,
        description="Lowercase slug identifier (1-64 chars: a-z, 0-9, '_', '-'). Reuse existing slugs to update instead of duplicating.",
    )
    memory_type: Literal["architecture", "decision", "convention", "status"] = Field(
        description=(
            "'architecture' for stack/module boundaries/data flow, "
            "'decision' for technical/product ADRs and rationale, "
            "'convention' for build/test commands and repo gotchas, "
            "'status' for active milestones, known bugs, and next steps."
        ),
    )
    description: str = Field(
        min_length=1,
        max_length=MAX_PROJECT_MEMORY_DESCRIPTION_CHARS,
        description="Concise 1-line summary (max 140 chars) shown in PROJECT_MEMORY.md.",
    )
    content: str = Field(
        min_length=1,
        max_length=MAX_PROJECT_MEMORY_BODY_CHARS,
        description="Markdown body (max 2,000 chars). Never store secrets, API keys, or passwords.",
    )


class _ProjectMemoryDeleteInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(
        min_length=1,
        max_length=64,
        description="Slug name of the outdated or superseded project memory topic to remove.",
    )


def _resolve_store(context: Optional[dict[str, Any]]) -> ProjectMemoryStore:
    if isinstance(context, dict):
        services = context.get("services")
        if isinstance(services, dict) and isinstance(services.get("project_memory_store"), ProjectMemoryStore):
            return services["project_memory_store"]
        explicit = context.get("project_memory_store")
        if isinstance(explicit, ProjectMemoryStore):
            return explicit
    return project_memory_store


def _resolve_project_name(context: Optional[dict[str, Any]]) -> str | None:
    if not isinstance(context, dict):
        return None
    raw = context.get("project_name")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return None


def _is_file_access_blocked(context: Optional[dict[str, Any]]) -> bool:
    if not isinstance(context, dict):
        return False
    constraints = context.get("execution_constraints")
    if isinstance(constraints, dict) and constraints.get("no_files"):
        return True
    return False


class ProjectMemoryReadTool(Tool):
    name = "project_memory_read"
    description = (
        "Read the full Markdown content of one saved Project Memory topic for the active project. "
        "Check the PROJECT_MEMORY.md index snapshot first to pick the exact topic slug. "
        "Project scope is assigned automatically by the runtime."
    )
    required_capabilities: list[str] = []
    risk_level = RiskLevel.LOW
    parameters_schema = _ProjectMemoryReadInput.model_json_schema()

    async def execute(self, input_data: dict[str, Any], context: Optional[dict[str, Any]] = None) -> ToolResult:
        if _is_file_access_blocked(context):
            return ToolResult(success=False, output="", error="Project memory access is blocked by the no_files constraint.")
        project_name = _resolve_project_name(context)
        if not project_name:
            return ToolResult(success=False, output="", error="Project memory is only available inside a project conversation.")
        try:
            args = _ProjectMemoryReadInput.model_validate(input_data)
            record = _resolve_store(context).get_memory(project_name, args.name)
        except ValidationError as exc:
            return ToolResult(success=False, output="", error=f"Invalid arguments: {exc.errors()[0].get('msg', 'validation failed')}")
        except ProjectMemoryError as exc:
            return ToolResult(success=False, output="", error=str(exc))

        if record is None:
            return ToolResult(success=False, output="", error=f"Project memory '{args.name}' was not found in '{project_name}'.")
        return ToolResult(
            success=True,
            output=record.raw_markdown or record.content,
            metadata={
                "project_name": project_name,
                "name": record.name,
                "memory_type": record.memory_type,
                "description": record.description,
                "updated_at": record.updated_at,
            },
        )


class ProjectMemoryUpsertTool(Tool):
    name = "project_memory_upsert"
    description = (
        "Save (ADD) or update (UPDATE) a persistent Project Memory topic in PROJECT_MEMORY.md for the active project. "
        "Use this for project-specific architecture, decisions, conventions, and status "
        "(use user_memory_upsert instead for personal user preferences or global rules). "
        "Always inspect the PROJECT_MEMORY.md index first and consolidate into existing slugs instead of duplicating. "
        "Project scope is assigned automatically by the runtime. Never store secrets or credentials."
    )
    required_capabilities: list[str] = []
    risk_level = RiskLevel.LOW
    parameters_schema = _ProjectMemoryUpsertInput.model_json_schema()

    async def execute(self, input_data: dict[str, Any], context: Optional[dict[str, Any]] = None) -> ToolResult:
        if _is_file_access_blocked(context):
            return ToolResult(success=False, output="", error="Project memory writes are blocked by the no_files constraint.")
        project_name = _resolve_project_name(context)
        if not project_name:
            return ToolResult(success=False, output="", error="Project memory is only available inside a project conversation.")
        try:
            args = _ProjectMemoryUpsertInput.model_validate(input_data)
            record, action = _resolve_store(context).upsert_memory(
                project_name=project_name,
                name=args.name,
                memory_type=args.memory_type,
                description=args.description,
                content=args.content,
            )
        except ValidationError as exc:
            return ToolResult(success=False, output="", error=f"Invalid arguments: {exc.errors()[0].get('msg', 'validation failed')}")
        except ProjectMemoryError as exc:
            return ToolResult(success=False, output="", error=str(exc))

        return ToolResult(
            success=True,
            output=(
                f"Project memory '{record.name}' ({record.memory_type}) {action} in '{project_name}'. "
                "PROJECT_MEMORY.md will reflect this change on the next run."
            ),
            metadata={
                "action": action,
                "project_name": project_name,
                "name": record.name,
                "memory_type": record.memory_type,
                "description": record.description,
                "updated_at": record.updated_at,
            },
        )


class ProjectMemoryDeleteTool(Tool):
    name = "project_memory_delete"
    description = (
        "Delete (DELETE) an outdated or superseded Project Memory topic for the active project "
        "and rebuild PROJECT_MEMORY.md. Project scope is assigned automatically by the runtime."
    )
    required_capabilities: list[str] = []
    risk_level = RiskLevel.LOW
    parameters_schema = _ProjectMemoryDeleteInput.model_json_schema()

    async def execute(self, input_data: dict[str, Any], context: Optional[dict[str, Any]] = None) -> ToolResult:
        if _is_file_access_blocked(context):
            return ToolResult(success=False, output="", error="Project memory deletion is blocked by the no_files constraint.")
        project_name = _resolve_project_name(context)
        if not project_name:
            return ToolResult(success=False, output="", error="Project memory is only available inside a project conversation.")
        try:
            args = _ProjectMemoryDeleteInput.model_validate(input_data)
            store = _resolve_store(context)
            existing = store.get_memory(project_name, args.name)
            deleted = store.delete_memory(project_name, args.name)
        except ValidationError as exc:
            return ToolResult(success=False, output="", error=f"Invalid arguments: {exc.errors()[0].get('msg', 'validation failed')}")
        except ProjectMemoryError as exc:
            return ToolResult(success=False, output="", error=str(exc))

        if not deleted:
            return ToolResult(success=False, output="", error=f"Project memory '{args.name}' was not found in '{project_name}'.")
        return ToolResult(
            success=True,
            output=(
                f"Project memory '{args.name}' deleted from '{project_name}'. "
                "PROJECT_MEMORY.md will reflect this change on the next run."
            ),
            metadata={
                "action": "deleted",
                "project_name": project_name,
                "name": args.name,
                "memory_type": existing.memory_type if existing else None,
                "description": existing.description if existing else None,
            },
        )
