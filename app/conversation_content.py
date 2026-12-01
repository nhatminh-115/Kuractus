"""Rich response references issued by the runtime, independent of Markdown text."""

from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.artifacts import ArtifactRef
from app.db.models import MessageModel, RunModel
from app.web_search.sources import WebSource


class RichContent(BaseModel):
    sources: list[WebSource] = Field(default_factory=list)
    artifacts: list[ArtifactRef] = Field(default_factory=list)
    attachment_ids: list[str] = Field(default_factory=list)

    @classmethod
    def from_metadata(cls, metadata: dict | None) -> "RichContent | None":
        if not isinstance(metadata, dict) or not metadata.get("rich_content"):
            return None
        try:
            return cls.model_validate(metadata["rich_content"])
        except ValidationError:
            return None


async def completed_run_content(db: AsyncSession, run: RunModel) -> RichContent | None:
    if run.status != "completed":
        return None
    metadata = await db.scalar(
        select(MessageModel.metadata_json).where(
            MessageModel.session_id == run.session_id,
            MessageModel.role == "assistant",
            MessageModel.metadata_json["run_id"].as_string() == run.id,
        ).order_by(MessageModel.created_at.desc()).limit(1)
    )
    return RichContent.from_metadata(metadata)
