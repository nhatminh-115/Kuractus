"""Global Agent Skills management REST API routes."""

from typing import NoReturn

from fastapi import APIRouter, Body, HTTPException, Response, status

from app.api.schemas import (
    CapabilityOptionResponse,
    SkillCreateRequest,
    SkillDuplicateRequest,
    SkillEnabledUpdateRequest,
    SkillResponse,
    SkillsListResponse,
    SkillUpdateRequest,
)
from app.orchestrator.skills_registry import (
    SkillError,
    SkillRecord,
    SkillValidationError,
    available_capabilities,
    skill_registry,
    validate_skill_slug,
)

router = APIRouter(prefix="/v1/skills", tags=["Skills"])


def _to_skill_response(record: SkillRecord) -> SkillResponse:
    return SkillResponse(
        name=record.name,
        description=record.description,
        capabilities=list(record.capabilities),
        body=record.body,
        raw_markdown=record.raw_markdown,
        enabled=record.enabled,
        source=record.source,
        editable=record.editable,
        deletable=record.deletable,
        updated_at=record.updated_at,
    )


def _raise_skill_http_error(exc: SkillError) -> NoReturn:
    raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None


@router.get("", response_model=SkillsListResponse)
async def list_skills() -> SkillsListResponse:
    """List all built-in and custom global skills along with valid capability options."""
    skills = [_to_skill_response(record) for record in skill_registry.list_skills()]
    caps = [CapabilityOptionResponse(**item) for item in available_capabilities()]
    return SkillsListResponse(skills=skills, available_capabilities=caps)


@router.post("", response_model=SkillResponse, status_code=status.HTTP_201_CREATED)
async def create_skill(payload: SkillCreateRequest) -> SkillResponse:
    """Create a custom global SKILL.md entry from structured fields or raw SKILL.md text."""
    try:
        if payload.raw_markdown is not None:
            created = skill_registry.import_skill_markdown(
                payload.raw_markdown,
                enabled=payload.enabled,
            )
        else:
            if payload.name is None:
                raise SkillValidationError("Skill name is required.")
            if payload.description is None:
                raise SkillValidationError("Skill description is required.")
            if payload.body is None:
                raise SkillValidationError("Skill Markdown instructions are required.")
            created = skill_registry.create_skill(
                name=payload.name,
                description=payload.description,
                capabilities=payload.capabilities or [],
                body=payload.body,
                enabled=True if payload.enabled is None else payload.enabled,
            )
    except SkillError as exc:
        _raise_skill_http_error(exc)
    return _to_skill_response(created)


@router.put("/{name}", response_model=SkillResponse)
async def update_skill(name: str, payload: SkillUpdateRequest) -> SkillResponse:
    """Update a custom global skill's metadata, capabilities, or Markdown body."""
    try:
        validate_skill_slug(name)
        if payload.raw_markdown is not None:
            updated = skill_registry.update_skill(
                name,
                raw_markdown=payload.raw_markdown,
                enabled=payload.enabled,
            )
        else:
            updated = skill_registry.update_skill(
                name,
                description=payload.description,
                capabilities=payload.capabilities,
                body=payload.body,
                enabled=payload.enabled,
            )
    except SkillError as exc:
        _raise_skill_http_error(exc)
    return _to_skill_response(updated)


@router.patch("/{name}/enabled", response_model=SkillResponse)
async def toggle_skill_enabled(name: str, payload: SkillEnabledUpdateRequest) -> SkillResponse:
    """Enable or disable a built-in or custom skill globally."""
    try:
        validate_skill_slug(name)
        updated = skill_registry.set_enabled(name, payload.enabled)
    except SkillError as exc:
        _raise_skill_http_error(exc)
    return _to_skill_response(updated)


@router.post("/{name}/duplicate", response_model=SkillResponse, status_code=status.HTTP_201_CREATED)
async def duplicate_skill(
    name: str,
    payload: SkillDuplicateRequest | None = Body(default=None),
) -> SkillResponse:
    """Clone a built-in or custom skill into a new editable custom skill."""
    try:
        validate_skill_slug(name)
        copied = skill_registry.duplicate_skill(
            name,
            new_name=payload.name if payload is not None else None,
        )
    except SkillError as exc:
        _raise_skill_http_error(exc)
    return _to_skill_response(copied)


@router.delete("/{name}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_skill(name: str) -> Response:
    """Delete a custom global skill; built-in skills remain protected."""
    try:
        validate_skill_slug(name)
        skill_registry.delete_skill(name)
    except SkillError as exc:
        _raise_skill_http_error(exc)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
