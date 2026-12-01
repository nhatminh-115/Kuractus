"""Desktop-only local runtime control endpoints."""

import os
from pathlib import Path
import tempfile
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import FileResponse
from sqlalchemy import func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_memory_service
from app.core.settings import settings
from app.db.models import MemoryModel, WorkspaceObjectModel
from app.db.session import get_db
from app.desktop_storage import library_blob_path
from app.memory.embeddings.base import EmbeddingUnavailableError
from app.memory.base import MemoryType
from app.memory.service import SQLMemoryService
from app.web_search.provider import SearchQuery, configured_search_provider
from app.web_search.sources import WebError

router = APIRouter(prefix="/v1/internal/desktop", tags=["Desktop runtime"])


def _library_path(file_id: UUID) -> Path:
    if not settings.DESKTOP_MODE or settings.AURA_DESKTOP_LOCAL_DATA_DIR is None:
        raise HTTPException(status_code=404, detail="Desktop Library storage is unavailable.")
    try:
        return library_blob_path(settings.AURA_DESKTOP_LOCAL_DATA_DIR, file_id)
    except ValueError:
        raise HTTPException(status_code=409, detail="Desktop Library storage path is invalid.") from None


@router.put("/library/{file_id}/blob", status_code=204)
async def put_library_blob(file_id: UUID, request: Request) -> Response:
    destination = _library_path(file_id)
    if destination.is_file():
        return Response(status_code=204)
    destination.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix=".import-", dir=destination.parent)
    try:
        with os.fdopen(descriptor, "wb") as output:
            async for chunk in request.stream():
                output.write(chunk)
        if not destination.exists():
            os.replace(temporary, destination)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return Response(status_code=204)


@router.head("/library/{file_id}/blob", status_code=204)
async def has_library_blob(file_id: UUID) -> Response:
    return Response(status_code=204 if _library_path(file_id).is_file() else 404)


@router.get("/library/{file_id}/blob")
async def get_library_blob(file_id: UUID) -> Response:
    path = _library_path(file_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="The imported file needs its original copy.")
    return FileResponse(path, media_type="application/octet-stream", filename=str(file_id))


@router.delete("/library/{file_id}/blob", status_code=204)
async def delete_library_blob(file_id: UUID, db: AsyncSession = Depends(get_db)) -> Response:
    # The Library reference must be removed before deleting its retained bytes.
    if await db.get(WorkspaceObjectModel, str(file_id)) is not None:
        raise HTTPException(status_code=409, detail="Remove the Library reference before deleting its file.")
    _library_path(file_id).unlink(missing_ok=True)
    return Response(status_code=204)


@router.post("/memory/reembed")
async def reembed_local_memories(
    batch_size: int = Query(default=8, ge=1, le=16),
    db: AsyncSession = Depends(get_db),
    memory: SQLMemoryService = Depends(get_memory_service),
) -> dict[str, int | str]:
    """Reindex a bounded set of active passages without overwriting newer edits."""
    if not settings.DESKTOP_MODE:
        raise HTTPException(status_code=404, detail="Not Found")
    embeddings = memory.embedding_router
    if embeddings.default_provider_name != "local":
        raise HTTPException(status_code=503, detail="The local embedding model is unavailable.")
    model = embeddings.current_model_name
    dimension = embeddings.current_dimension
    stale = (
        MemoryModel.is_active.is_(True),
        MemoryModel.memory_type.in_([MemoryType.PROJECT.value, MemoryType.SEMANTIC.value]),
        MemoryModel.content != "",
        or_(
            MemoryModel.embedding.is_(None),
            MemoryModel.embedding_model.is_(None),
            MemoryModel.embedding_dim.is_(None),
            MemoryModel.embedding_model != model,
            MemoryModel.embedding_dim != dimension,
        ),
    )
    rows = (await db.execute(
        select(MemoryModel.id, MemoryModel.content).where(*stale).order_by(MemoryModel.id).limit(batch_size)
    )).all()
    await db.rollback()
    if not rows:
        return {"model": model, "updated": 0, "remaining": 0}
    try:
        batch = await embeddings.embed([row.content for row in rows], privacy_requirement="local_only")
    except EmbeddingUnavailableError:
        raise HTTPException(status_code=503, detail="The local embedding model is unavailable.") from None
    updated = 0
    for row, vector in zip(rows, batch.embeddings, strict=True):
        record = await db.execute(
            update(MemoryModel)
            .where(MemoryModel.id == row.id, MemoryModel.content == row.content, *stale)
            .values(
                embedding=vector, embedding_model=model, embedding_dim=dimension,
                updated_at=MemoryModel.updated_at,
            )
        )
        updated += record.rowcount
    await db.commit()
    remaining = await db.scalar(select(func.count()).select_from(MemoryModel).where(*stale))
    return {"model": model, "updated": updated, "remaining": remaining or 0}


@router.post("/web-search/test", response_model=None)
async def check_web_search_connection() -> dict[str, bool | int]:
    # The application middleware validates the configured desktop bearer token.
    # Fail closed if a desktop process was started without one.
    if not settings.DESKTOP_MODE or not settings.AURA_API_TOKEN:
        raise HTTPException(status_code=404, detail="Not Found")
    provider = configured_search_provider(settings)
    if provider is None:
        raise HTTPException(status_code=409, detail="Enable Web Search and save a Tavily key first.")
    try:
        sources = await provider.search(SearchQuery(query="NASA Voyager mission", limit=1))
    except WebError as error:
        status_by_code = {
            "rate_limited": 429,
            "quota_exceeded": 402,
            "plan_unavailable": 503,
            "invalid_credentials": 502,
            "invalid_request": 502,
            "upstream_error": 503,
            "timeout": 504,
        }
        raise HTTPException(
            status_code=status_by_code.get(error.code, 502),
            detail=str(error),
        ) from None
    return {"success": True, "result_count": len(sources)}


@router.post("/shutdown", status_code=status.HTTP_202_ACCEPTED)
async def request_desktop_shutdown(request: Request) -> dict[str, str]:
    """Request a graceful sidecar exit; only registered in desktop mode."""
    if not settings.DESKTOP_MODE:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")
    shutdown_event = getattr(request.app.state, "desktop_shutdown_event", None)
    if shutdown_event is None:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Desktop shutdown is unavailable.")
    shutdown_event.set()
    return {"status": "shutting_down"}
