"""Transparent file-backed Global User Memory REST API routes."""

from typing import NoReturn

from fastapi import APIRouter, HTTPException, Response, status

from app.api.schemas import (
    UserMemoryCreateRequest,
    UserMemoryListResponse,
    UserMemoryResponse,
    UserMemoryTypeLiteral,
    UserMemoryUpdateRequest,
    UserMemoryWriteResponse,
)
from app.memory.user_memory import (
    MAX_USER_MEMORY_FILES,
    UserMemoryError,
    UserMemoryRecord,
    user_memory_store,
    validate_user_memory_slug,
)

router = APIRouter(prefix="/v1/user-memory", tags=["User Memory"])


def _to_response(record: UserMemoryRecord) -> UserMemoryResponse:
    return UserMemoryResponse(
        name=record.name,
        memory_type=record.memory_type,
        description=record.description,
        content=record.content,
        updated_at=record.updated_at,
        raw_markdown=record.raw_markdown,
    )


def _raise_http_error(exc: UserMemoryError) -> NoReturn:
    raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None


@router.get("", response_model=UserMemoryListResponse)
async def list_user_memories(
    memory_type: UserMemoryTypeLiteral | None = None,
) -> UserMemoryListResponse:
    """List saved Global User Memory topics and the current auto-rebuilt MEMORY.md index."""
    try:
        records = user_memory_store.list_memories(memory_type=memory_type)
        index_markdown = user_memory_store.render_index()
    except UserMemoryError as exc:
        _raise_http_error(exc)
    return UserMemoryListResponse(
        memories=[_to_response(item) for item in records],
        index_markdown=index_markdown,
        max_files=MAX_USER_MEMORY_FILES,
    )


@router.post("", response_model=UserMemoryWriteResponse, status_code=status.HTTP_201_CREATED)
async def create_or_upsert_user_memory(
    payload: UserMemoryCreateRequest,
    response: Response,
) -> UserMemoryWriteResponse:
    """Create or update a Global User Memory topic file and rebuild MEMORY.md."""
    try:
        record, action = user_memory_store.upsert_memory(
            name=payload.name,
            memory_type=payload.memory_type,
            description=payload.description,
            content=payload.content,
        )
    except UserMemoryError as exc:
        _raise_http_error(exc)
    response.status_code = status.HTTP_201_CREATED if action == "created" else status.HTTP_200_OK
    return UserMemoryWriteResponse(
        name=record.name,
        memory_type=record.memory_type,
        description=record.description,
        content=record.content,
        updated_at=record.updated_at,
        raw_markdown=record.raw_markdown,
        action=action,
    )


@router.put("/{name}", response_model=UserMemoryWriteResponse)
async def update_user_memory(
    name: str,
    payload: UserMemoryUpdateRequest,
) -> UserMemoryWriteResponse:
    """Update an existing Global User Memory topic file and rebuild MEMORY.md."""
    try:
        slug = validate_user_memory_slug(name)
        existing = user_memory_store.get_memory(slug)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"User memory '{slug}' not found.")
        record, action = user_memory_store.upsert_memory(
            name=slug,
            memory_type=payload.memory_type if payload.memory_type is not None else existing.memory_type,
            description=payload.description if payload.description is not None else existing.description,
            content=payload.content if payload.content is not None else existing.content,
        )
    except UserMemoryError as exc:
        _raise_http_error(exc)
    return UserMemoryWriteResponse(
        name=record.name,
        memory_type=record.memory_type,
        description=record.description,
        content=record.content,
        updated_at=record.updated_at,
        raw_markdown=record.raw_markdown,
        action=action,
    )


@router.delete("/{name}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_user_memory(name: str) -> Response:
    """Delete a Global User Memory topic file and rebuild MEMORY.md."""
    try:
        slug = validate_user_memory_slug(name)
        deleted = user_memory_store.delete_memory(slug)
    except UserMemoryError as exc:
        _raise_http_error(exc)
    if not deleted:
        raise HTTPException(status_code=404, detail=f"User memory '{slug}' not found.")
    return Response(status_code=status.HTTP_204_NO_CONTENT)
