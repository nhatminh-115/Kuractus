"""Standalone deliverables stored as ordinary, project-owned workspace objects."""

import hashlib
from datetime import datetime, timezone
from typing import Literal

from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import SessionModel, WorkspaceObjectModel
from app.web_search.sources import WebSource

ARTIFACT_TYPE = "conversation_artifact"
ArtifactKind = Literal["mini_app", "dashboard", "report", "document", "visualization"]
ArtifactFormat = Literal["html", "markdown"]


class ArtifactRef(BaseModel):
    id: str
    kind: ArtifactKind
    format: ArtifactFormat
    title: str
    project_name: str | None = None
    revision: int = Field(ge=1)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    created_at: datetime
    updated_at: datetime


class ArtifactRecord(ArtifactRef):
    content: str
    sources: list[WebSource] = Field(default_factory=list)


def content_digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def artifact_ref(row: WorkspaceObjectModel) -> ArtifactRef:
    metadata = row.metadata_json
    return ArtifactRef(
        id=row.id, kind=metadata["kind"], format=metadata["format"], title=row.title,
        project_name=row.project_name, revision=row.revision, sha256=metadata["sha256"],
        created_at=row.created_at.replace(tzinfo=timezone.utc),
        updated_at=row.updated_at.replace(tzinfo=timezone.utc),
    )


async def owned_artifact(db: AsyncSession, artifact_id: str, session: SessionModel) -> WorkspaceObjectModel | None:
    row = await db.get(WorkspaceObjectModel, artifact_id)
    if row is None or row.object_type != ARTIFACT_TYPE:
        return None
    if row.project_name is None:
        return row if row.metadata_json.get("origin_session_id") == session.id else None
    return row if row.project_name == session.project_name else None
