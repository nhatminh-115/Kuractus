"""Governance Hooks & Guardrails REST API routes."""

from typing import NoReturn

from fastapi import APIRouter, HTTPException, Response, status

from app.api.schemas import (
    HookCreateRequest,
    HookEnabledUpdateRequest,
    HookResponse,
    HooksListResponse,
    HookTestRequest,
    HookTestResponse,
    HookUpdateRequest,
)
from app.governance.hooks import (
    HookContext,
    HookDefinition,
    HookError,
    hook_engine,
)

router = APIRouter(prefix="/v1/hooks", tags=["Hooks"])


def _to_hook_response(record: HookDefinition) -> HookResponse:
    return HookResponse(
        id=record.id,
        name=record.name,
        description=record.description,
        event=record.event,
        kind=record.kind,
        tool_matcher=record.tool_matcher,
        path_glob=record.path_glob,
        argument_regex=record.argument_regex,
        block_message=record.block_message,
        command=record.command,
        timeout_seconds=record.timeout_seconds,
        enabled=record.enabled,
        source=record.source,
        editable=record.editable,
        deletable=record.deletable,
    )


def _raise_hook_http_error(exc: HookError) -> NoReturn:
    raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None


@router.get("", response_model=HooksListResponse)
async def list_hooks() -> HooksListResponse:
    """List all built-in guardrails and custom governance hooks."""
    return HooksListResponse(
        hooks=[_to_hook_response(item) for item in hook_engine.list_hooks()],
    )


@router.post("", response_model=HookResponse, status_code=status.HTTP_201_CREATED)
async def create_hook(payload: HookCreateRequest) -> HookResponse:
    """Create a custom pattern-block or command hook."""
    try:
        created = hook_engine.create_hook(
            hook_id=payload.id,
            name=payload.name,
            description=payload.description,
            event=payload.event,
            kind=payload.kind,
            tool_matcher=payload.tool_matcher,
            path_glob=payload.path_glob,
            argument_regex=payload.argument_regex,
            block_message=payload.block_message,
            command=payload.command,
            timeout_seconds=payload.timeout_seconds,
            enabled=payload.enabled,
        )
    except HookError as exc:
        _raise_hook_http_error(exc)
    return _to_hook_response(created)


@router.put("/{hook_id}", response_model=HookResponse)
async def update_hook(hook_id: str, payload: HookUpdateRequest) -> HookResponse:
    """Update a custom governance hook; built-in guardrails return 403."""
    try:
        updated = hook_engine.update_hook(
            hook_id,
            name=payload.name,
            description=payload.description,
            event=payload.event,
            kind=payload.kind,
            tool_matcher=payload.tool_matcher,
            path_glob=payload.path_glob,
            argument_regex=payload.argument_regex,
            block_message=payload.block_message,
            command=payload.command,
            timeout_seconds=payload.timeout_seconds,
            enabled=payload.enabled,
        )
    except HookError as exc:
        _raise_hook_http_error(exc)
    return _to_hook_response(updated)


@router.patch("/{hook_id}/enabled", response_model=HookResponse)
async def toggle_hook_enabled(hook_id: str, payload: HookEnabledUpdateRequest) -> HookResponse:
    """Enable or disable a built-in guardrail or custom hook."""
    try:
        updated = hook_engine.set_enabled(hook_id, payload.enabled)
    except HookError as exc:
        _raise_hook_http_error(exc)
    return _to_hook_response(updated)


@router.delete("/{hook_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_hook(hook_id: str) -> Response:
    """Delete a custom governance hook; built-in guardrails return 403."""
    try:
        hook_engine.delete_hook(hook_id)
    except HookError as exc:
        _raise_hook_http_error(exc)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{hook_id}/test", response_model=HookTestResponse)
async def test_hook(hook_id: str, payload: HookTestRequest) -> HookTestResponse:
    """Dry-run a single hook against a sample tool/stop payload."""
    try:
        hook = hook_engine.get_hook(hook_id)
        if hook is None:
            raise HTTPException(status_code=404, detail=f"Hook '{hook_id}' not found.")
        ctx = HookContext(
            event=hook.event,
            tool_name=payload.tool_name,
            path=payload.path,
            arguments=payload.arguments,
            output=payload.output,
            result_success=payload.result_success,
            autonomous_task=payload.autonomous_task,
            task_assessment=payload.task_assessment,
            step_number=payload.step_number,
            max_steps=payload.max_steps,
            stop_hook_retries=payload.stop_hook_retries,
        )
        outcome = hook_engine.dry_run_hook(hook_id, ctx)
    except HookError as exc:
        _raise_hook_http_error(exc)
    return HookTestResponse(
        hook_id=outcome.hook_id,
        hook_name=outcome.hook_name,
        event=outcome.event,
        matched=outcome.matched,
        decision=outcome.decision,
        action=outcome.action,
        message=outcome.message,
        modified_output=outcome.modified_output,
        duration_ms=outcome.duration_ms,
    )
