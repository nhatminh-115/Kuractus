"""Read and write workspace artifacts under the normal tool policy."""

import json
from datetime import datetime, timezone
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import update
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.approvals.capabilities import Capability
from app.artifacts import ARTIFACT_TYPE, ArtifactFormat, ArtifactKind, artifact_ref, content_digest, owned_artifact
from app.db.models import SessionModel, WorkspaceObjectModel
from app.memory.context_compiler import PRIVACY_REQUIREMENT_ORDER, stricter_privacy_requirement
from app.tools.base import RiskLevel, Tool, ToolResult
from app.web_search.sources import WebSource, merge_sources


class ArtifactWrite(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)
    title: str = Field(min_length=1, max_length=160)
    kind: ArtifactKind
    format: ArtifactFormat
    content: str = Field(min_length=1, max_length=100_000)
    artifact_id: UUID | None = None
    expected_revision: int | None = Field(default=None, strict=True, ge=1)


class ArtifactRead(BaseModel):
    model_config = ConfigDict(extra="forbid")
    artifact_id: UUID
    offset: int = Field(default=0, ge=0, strict=True)


def _error(message: str) -> ToolResult:
    return ToolResult(success=False, output="", error=message)


class CreateArtifactTool(Tool):
    name = "create_artifact"
    description = (
        "Save a standalone HTML or Markdown deliverable in the conversation's workspace. "
        "To revise an existing artifact, supply its ID and current expected_revision. "
        "HTML supports isolated declarative controls, with no custom scripts."
    )
    risk_level = RiskLevel.LOW
    required_capabilities = [Capability.WORKSPACE_ARTIFACT_WRITE.value]
    parameters_schema = ArtifactWrite.model_json_schema()

    async def execute(self, input_data: dict[str, Any], context: dict | None = None) -> ToolResult:
        context = context or {}
        db, session_id = context.get("db"), context.get("session_id")
        if db is None or not session_id or not context.get("run_id") or not context.get("tool_call_id"):
            return _error("An active workspace session is required.")
        session = await db.get(SessionModel, session_id)
        if session is None:
            return _error("Workspace session was not found.")
        try:
            request = ArtifactWrite.model_validate(input_data)
            title = request.title.strip()
            if not title or not request.content.strip() or len(request.content.encode("utf-8")) > 256_000:
                return _error("Provide a title and nonempty artifact content within the size limit.")
        except (ValidationError, UnicodeError):
            return _error("Invalid artifact content or format.")
        if (request.artifact_id is None) != (request.expected_revision is None):
            return _error("To update an artifact, provide both its ID and expected revision.")
        operation_id = str(uuid5(NAMESPACE_URL, f"kuractus:artifact:{context['run_id']}:{context['tool_call_id']}"))
        artifact_id = str(request.artifact_id) if request.artifact_id else operation_id
        existing = await owned_artifact(db, artifact_id, session)
        privacy = context.get("privacy_policy")
        if not isinstance(privacy, str) or privacy not in PRIVACY_REQUIREMENT_ORDER:
            privacy = "local_only"
        outcome_sources = context.get("web_sources") or []
        if existing:
            prior = existing.metadata_json
            # Do not change or disclose an artifact outside the model's privacy boundary.
            if not _can_read(prior.get("privacy_policy"), privacy):
                return _error("ACCESS DENIED: This artifact requires a stricter privacy policy.")
            if prior.get("operation_id") == operation_id:
                return self._saved(existing)
            if request.artifact_id is None or existing.revision != request.expected_revision:
                return _error(f"Artifact revision conflict. Current revision is {existing.revision}.")
            outcome_sources = merge_sources([
                *(WebSource.model_validate(item) for item in prior.get("sources", [])), *outcome_sources,
            ])
        elif request.artifact_id:
            return _error("Artifact was not found in this workspace.")

        digest = content_digest(request.content)
        metadata = {
            "kind": request.kind, "format": request.format, "sha256": digest, "operation_id": operation_id,
            "origin_session_id": existing.metadata_json["origin_session_id"] if existing else session.id,
            "privacy_policy": privacy,
            "sources": [source.model_dump(mode="json", exclude_none=True) for source in outcome_sources],
        }
        now = datetime.now(timezone.utc)
        if existing:
            result = await db.execute(
                update(WorkspaceObjectModel).where(
                    WorkspaceObjectModel.id == artifact_id,
                    WorkspaceObjectModel.revision == request.expected_revision,
                ).values(
                    title=title, content=request.content, metadata_json=metadata,
                    revision=WorkspaceObjectModel.revision + 1, updated_at=now,
                )
            )
            if result.rowcount != 1:
                return _error("Artifact revision conflict. Reload the artifact and try again.")
        else:
            insert = postgres_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
            await db.execute(insert(WorkspaceObjectModel).values(
                id=artifact_id, project_name=session.project_name, object_type=ARTIFACT_TYPE, created_by="agent",
                title=title, content=request.content, metadata_json=metadata, created_at=now, updated_at=now,
            ).on_conflict_do_nothing(index_elements=[WorkspaceObjectModel.id]))
        row = await db.get(WorkspaceObjectModel, artifact_id, populate_existing=True)
        if row is None or row.object_type != ARTIFACT_TYPE or row.metadata_json.get("operation_id") != operation_id:
            return _error("The artifact changed before the operation could be confirmed.")
        saved = self._saved(row)
        await db.commit()
        return saved

    @staticmethod
    def _saved(row: WorkspaceObjectModel) -> ToolResult:
        artifact = artifact_ref(row)
        return ToolResult(
            success=True,
            output="Saved workspace artifact. Refer to it as [Open " + artifact.title + "](artifact:" + artifact.id + ").\n"
            + artifact.model_dump_json(),
            metadata={"artifact": artifact.model_dump(mode="json")},
        )


def _can_read(classification: object, privacy: object) -> bool:
    return (
        isinstance(classification, str) and classification in PRIVACY_REQUIREMENT_ORDER
        and isinstance(privacy, str) and privacy in PRIVACY_REQUIREMENT_ORDER
        and stricter_privacy_requirement(privacy, classification) == privacy
    )


class ReadArtifactTool(Tool):
    name = "read_artifact"
    description = "Read an existing workspace artifact and its current revision. Use offset to continue pages of long content."
    risk_level = RiskLevel.LOW
    required_capabilities = [Capability.FILESYSTEM_READ.value]
    parameters_schema = ArtifactRead.model_json_schema()

    async def execute(self, input_data: dict[str, Any], context: dict | None = None) -> ToolResult:
        context = context or {}
        db, session_id = context.get("db"), context.get("session_id")
        if db is None or not session_id:
            return _error("An active workspace session is required.")
        try:
            request = ArtifactRead.model_validate(input_data)
        except ValidationError:
            return _error("A valid artifact identifier and offset are required.")
        session = await db.get(SessionModel, session_id)
        row = await owned_artifact(db, str(request.artifact_id), session) if session else None
        if row is None:
            return _error("Artifact was not found in this workspace.")
        if not _can_read(row.metadata_json.get("privacy_policy"), context.get("privacy_policy")):
            return _error("ACCESS DENIED: This artifact requires a stricter privacy policy.")
        end = request.offset + 12_000
        return ToolResult(
            success=True, output=json.dumps({
                "artifact": artifact_ref(row).model_dump(mode="json"),
                "content": row.content[request.offset:end],
                "next_offset": end if end < len(row.content) else None,
            }, ensure_ascii=False),
        )
