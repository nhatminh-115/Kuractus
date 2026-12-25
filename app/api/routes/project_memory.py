"""Transparent file-backed per-project Memory REST API routes."""

from typing import NoReturn

from fastapi import APIRouter, HTTPException, Response, status

from app.api.schemas import (
    ProjectMemoryCreateRequest,
    ProjectMemoryListResponse,
    ProjectMemoryResponse,
    ProjectMemoryTypeLiteral,
    ProjectMemoryUpdateRequest,
    ProjectMemoryWriteResponse,
)
from app.memory.project_memory import (
    MAX_PROJECT_MEMORY_FILES,
    ProjectMemoryError,
    ProjectMemoryRecord,
    project_memory_store,
    validate_project_memory_slug,
    validate_project_name,
)

router = APIRouter(prefix="/v1/projects/{project_name}/memory", tags=["Project Memory"])


def _to_response(record: ProjectMemoryRecord) -> ProjectMemoryResponse:
    return ProjectMemoryResponse(
        name=record.name,
        memory_type=record.memory_type,
        description=record.description,
        content=record.content,
        updated_at=record.updated_at,
        raw_markdown=record.raw_markdown,
    )


def _raise_http_error(exc: ProjectMemoryError) -> NoReturn:
    raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None


@router.get("", response_model=ProjectMemoryListResponse)
async def list_project_memories(
    project_name: str,
    memory_type: ProjectMemoryTypeLiteral | None = None,
) -> ProjectMemoryListResponse:
    """List saved Project Memory topics and the current auto-rebuilt PROJECT_MEMORY.md index."""
    try:
        validated_project = validate_project_name(project_name)
        records = project_memory_store.list_memories(validated_project, memory_type=memory_type)
        index_markdown = project_memory_store.render_index(validated_project)
    except ProjectMemoryError as exc:
        _raise_http_error(exc)
    return ProjectMemoryListResponse(
        project_name=validated_project,
        memories=[_to_response(item) for item in records],
        index_markdown=index_markdown,
        max_files=MAX_PROJECT_MEMORY_FILES,
    )


@router.post("", response_model=ProjectMemoryWriteResponse, status_code=status.HTTP_201_CREATED)
async def create_or_upsert_project_memory(
    project_name: str,
    payload: ProjectMemoryCreateRequest,
    response: Response,
) -> ProjectMemoryWriteResponse:
    """Create or update a Project Memory topic file and rebuild PROJECT_MEMORY.md."""
    try:
        validated_project = validate_project_name(project_name)
        record, action = project_memory_store.upsert_memory(
            project_name=validated_project,
            name=payload.name,
            memory_type=payload.memory_type,
            description=payload.description,
            content=payload.content,
        )
    except ProjectMemoryError as exc:
        _raise_http_error(exc)
    response.status_code = status.HTTP_201_CREATED if action == "created" else status.HTTP_200_OK
    return ProjectMemoryWriteResponse(
        name=record.name,
        memory_type=record.memory_type,
        description=record.description,
        content=record.content,
        updated_at=record.updated_at,
        raw_markdown=record.raw_markdown,
        action=action,
    )


@router.put("/{name}", response_model=ProjectMemoryWriteResponse)
async def update_project_memory(
    project_name: str,
    name: str,
    payload: ProjectMemoryUpdateRequest,
) -> ProjectMemoryWriteResponse:
    """Update an existing Project Memory topic file and rebuild PROJECT_MEMORY.md."""
    try:
        validated_project = validate_project_name(project_name)
        slug = validate_project_memory_slug(name)
        existing = project_memory_store.get_memory(validated_project, slug)
        if existing is None:
            raise HTTPException(
                status_code=404,
                detail=f"Project memory '{slug}' not found in '{validated_project}'.",
            )
        record, action = project_memory_store.upsert_memory(
            project_name=validated_project,
            name=slug,
            memory_type=payload.memory_type if payload.memory_type is not None else existing.memory_type,
            description=payload.description if payload.description is not None else existing.description,
            content=payload.content if payload.content is not None else existing.content,
        )
    except ProjectMemoryError as exc:
        _raise_http_error(exc)
    return ProjectMemoryWriteResponse(
        name=record.name,
        memory_type=record.memory_type,
        description=record.description,
        content=record.content,
        updated_at=record.updated_at,
        raw_markdown=record.raw_markdown,
        action=action,
    )


@router.delete("/{name}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_project_memory(project_name: str, name: str) -> Response:
    """Delete a Project Memory topic file and rebuild PROJECT_MEMORY.md."""
    try:
        validated_project = validate_project_name(project_name)
        slug = validate_project_memory_slug(name)
        deleted = project_memory_store.delete_memory(validated_project, slug)
    except ProjectMemoryError as exc:
        _raise_http_error(exc)
    if not deleted:
        raise HTTPException(
            status_code=404,
            detail=f"Project memory '{slug}' not found in '{validated_project}'.",
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
