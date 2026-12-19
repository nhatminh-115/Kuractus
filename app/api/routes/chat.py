"""Chat endpoint: POST /v1/chat."""

from contextlib import AsyncExitStack
import hashlib
import json
import uuid
from typing import Any, Dict, Optional
from fastapi import APIRouter, Depends, HTTPException, Response, status
from fastapi.responses import JSONResponse
from sqlalchemy import and_, delete, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import (
    get_approval_service,
    get_memory_service,
    get_model_router,
    get_tool_registry,
    get_trace_service,
)
from app.api.schemas import ChatRequest, ChatResponse
from app.api.run_recovery import persist_run_messages
from app.api.run_resume_lock import lock_run_execution, lock_run_resume, try_lock_run_execution
from app.approvals.service import ApprovalService
from app.core.logging import logger
from app.db.models import (
    ApprovalModel,
    DeepSeekMessageStateModel,
    DelegationModel,
    MessageModel,
    RoutingConfirmationModel,
    RunModel,
    RunStatus,
    WorkspaceObjectModel,
    WorkspaceObjectProjectLinkModel,
    utc_now,
)
from app.conversation_content import RichContent
from app.db.session import get_db
from app.db.session_turns import lock_session_turns
from app.memory.base import MemoryService
from app.models.router import ModelRouter
from app.core.errors import (
    AuraError,
    ContextSelectionError,
    INTERNAL_EXECUTION_FAILURE_MESSAGE,
    INTERNAL_EXECUTION_FAILURE_STORAGE_MESSAGE,
    MODEL_PROVIDER_FAILURE_CODE,
    MODEL_PROVIDER_FAILURE_MESSAGE,
    MODEL_PROVIDER_FAILURE_STORAGE_MESSAGE,
    ModelCapabilityMismatch,
    ModelUnavailable,
    NoEligibleRoute,
    ProviderError,
    PrivacyBoundaryViolation,
    ReasoningControlUnsupported,
    RoutingConfirmationRequired,
)
from app.observability.tracer import TraceService
from app.orchestrator.graph import get_compiled_graph
from app.orchestrator.state import AgentState, create_initial_agent_state
from app.orchestrator.task_policy import ExecutionConstraints
from app.tools.registry import ToolRegistry

router = APIRouter(prefix="/v1", tags=["Chat"])


def _safe_provider_failure(exc: Exception, run_id: str) -> tuple[str, dict[str, str | int]]:
    safe_provider_details: dict[str, str | int] = {"run_id": run_id}
    provider_label = "Model provider"
    if not isinstance(exc, ProviderError):
        return MODEL_PROVIDER_FAILURE_MESSAGE, safe_provider_details

    raw_details = exc.details if isinstance(exc.details, dict) else {}
    provider = raw_details.get("provider")
    if provider in {"deepseek", "openai", "anthropic", "gemini", "ollama", "lmstudio", "local"}:
        provider_label = str(provider).replace("deepseek", "DeepSeek").replace("openai", "OpenAI").replace("anthropic", "Anthropic").replace("gemini", "Gemini").replace("ollama", "Ollama").replace("lmstudio", "LM Studio").replace("local", "Local")
        safe_provider_details["provider"] = str(provider)
    status_code = raw_details.get("status_code")
    failure_kind = raw_details.get("failure_kind")
    if type(status_code) is int and 400 <= status_code <= 599:
        safe_provider_details["status_code"] = status_code
        if status_code in {400, 422}:
            provider_message = f"{provider_label} rejected the inference request (HTTP {status_code}). The request format or one of its parameters may be unsupported."
        elif status_code == 401:
            provider_message = f"{provider_label} rejected the API credentials (HTTP 401)."
        elif status_code == 402:
            provider_message = f"{provider_label} reports insufficient API balance or quota (HTTP 402)."
        elif status_code == 403:
            provider_message = f"{provider_label} denied this API request (HTTP 403). Check account access."
        elif status_code == 429:
            provider_message = f"{provider_label} rate limit reached (HTTP 429). Retry after the provider's cooldown."
        elif status_code in {500, 502, 503, 504}:
            provider_message = f"{provider_label} returned an upstream service error (HTTP {status_code}). Retry later."
        else:
            provider_message = f"{provider_label} returned HTTP {status_code} while processing the inference request."
    elif failure_kind in {"timeout", "connection", "tls_verification", "invalid_response"}:
        safe_provider_details["failure_kind"] = str(failure_kind)
        if failure_kind == "timeout":
            provider_message = f"{provider_label} inference request timed out."
        elif failure_kind == "connection":
            provider_message = f"Could not establish a connection to {provider_label}."
        elif failure_kind == "tls_verification":
            provider_message = f"TLS certificate verification failed for {provider_label}. Check system certificates, antivirus HTTPS scanning, or proxy settings."
        else:
            provider_message = f"{provider_label} returned an invalid inference response."
    else:
        provider_message = MODEL_PROVIDER_FAILURE_MESSAGE
    return provider_message, safe_provider_details


def _chat_request_fingerprint(req: ChatRequest) -> str:
    payload = req.model_dump(mode="json", exclude={"client_turn_id"})
    if req.execution_constraints is None:
        payload.pop("execution_constraints")
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


async def _existing_chat_response(
    db: AsyncSession,
    run: RunModel,
    *,
    request_fingerprint: Optional[str],
) -> ChatResponse:
    stopped_before_admission = (
        run.status == RunStatus.CANCELLED.value
        and (run.routing_snapshot_json or {}).get("execution_source") == "chat_cancelled_before_admission"
    )
    if request_fingerprint is not None and run.request_fingerprint != request_fingerprint and not stopped_before_admission:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "ChatTurnIdConflict",
                "message": "This client turn ID is already bound to a different chat request.",
            },
        )

    message_result = await db.execute(
        select(MessageModel.role, MessageModel.id, MessageModel.metadata_json).where(
            MessageModel.session_id == run.session_id,
            MessageModel.metadata_json["run_id"].as_string() == run.id,
        )
    )
    messages_by_role = {role: (message_id, metadata) for role, message_id, metadata in message_result.all()}
    user_message_id, _ = messages_by_role.get("user", (None, None))
    assistant_message_id, assistant_metadata = messages_by_role.get("assistant", (None, None))

    approval_id = None
    if run.status == RunStatus.WAITING_FOR_APPROVAL.value:
        child_run_ids = select(RunModel.id).where(
            or_(RunModel.id == run.id, RunModel.parent_run_id == run.id)
        )
        approval_id = await db.scalar(
            select(ApprovalModel.id)
            .where(
                ApprovalModel.run_id.in_(child_run_ids),
                ApprovalModel.status == "pending",
            )
            .order_by(ApprovalModel.created_at.desc(), ApprovalModel.id.desc())
            .limit(1)
        )

    confirmation = None
    if run.status == RunStatus.WAITING_FOR_ROUTING_CONFIRMATION.value:
        confirmation = await db.scalar(
            select(RoutingConfirmationModel)
            .where(
                RoutingConfirmationModel.root_run_id == run.id,
                RoutingConfirmationModel.status == "pending",
            )
            .order_by(RoutingConfirmationModel.created_at.desc(), RoutingConfirmationModel.id.desc())
            .limit(1)
        )

    return ChatResponse(
        run_id=run.id,
        session_id=run.session_id,
        status=run.status,
        response=run.final_response or (
            MODEL_PROVIDER_FAILURE_STORAGE_MESSAGE
            if run.status == RunStatus.FAILED.value and run.error_message == MODEL_PROVIDER_FAILURE_STORAGE_MESSAGE
            else None
        ),
        approval_id=approval_id,
        routing_confirmation_id=confirmation.id if confirmation else None,
        proposed_provider=confirmation.proposed_provider if confirmation else None,
        proposed_model=confirmation.proposed_model if confirmation else None,
        user_message_id=user_message_id,
        assistant_message_id=assistant_message_id,
        rich_content=RichContent.from_metadata(assistant_metadata) if run.status == RunStatus.COMPLETED.value else None,
        # Tool results remain available from persisted run details; replays do
        # not reconstruct or execute tool calls.
        tool_results=[],
    )


async def _close_pending_decisions_for_cancelled_run(db: AsyncSession, run_id: str) -> None:
    """Prevent an approval/confirmation racing with cancellation from resuming a terminal run."""
    child_run_ids = select(RunModel.id).where(
        or_(RunModel.id == run_id, RunModel.parent_run_id == run_id)
    )
    decided_at = utc_now()
    await db.execute(
        update(ApprovalModel)
        .where(ApprovalModel.run_id.in_(child_run_ids), ApprovalModel.status == "pending")
        .values(status="rejected", decision_notes="Run cancelled before approval.", decided_at=decided_at)
    )
    await db.execute(
        update(RoutingConfirmationModel)
        .where(
            or_(
                RoutingConfirmationModel.root_run_id == run_id,
                RoutingConfirmationModel.execution_run_id.in_(child_run_ids),
            ),
            RoutingConfirmationModel.status == "pending",
        )
        .values(status="rejected", decision_notes="Run cancelled before routing confirmation.", decided_at=decided_at)
    )


async def _replace_cancelled_run_response(db: AsyncSession, session_id: str, run_id: str, response: str) -> None:
    """Keep a late cancellation response consistent with any already-persisted assistant turn."""
    matching = (
        MessageModel.session_id == session_id,
        MessageModel.role == "assistant",
        MessageModel.metadata_json["run_id"].as_string() == run_id,
    )
    await db.execute(delete(DeepSeekMessageStateModel).where(
        DeepSeekMessageStateModel.message_id.in_(select(MessageModel.id).where(*matching))
    ))
    await db.execute(
        update(MessageModel)
        .where(*matching)
        .values(content=response)
    )


async def _persist_cancelled_chat_turn(
    db: AsyncSession,
    *,
    run: RunModel,
    session_id: str,
    trace_service: TraceService,
    result_state: Dict[str, Any],
) -> ChatResponse:
    already_cancelled = result_state.get("execution_status") == RunStatus.CANCELLED.value
    await _close_pending_decisions_for_cancelled_run(db, run.id)
    active_children = list((await db.scalars(
        select(RunModel).where(
            RunModel.parent_run_id == run.id,
            RunModel.status.in_([
                RunStatus.CREATED.value,
                RunStatus.RUNNING.value,
                RunStatus.WAITING_FOR_APPROVAL.value,
                RunStatus.WAITING_FOR_ROUTING_CONFIRMATION.value,
            ]),
        )
    )).all())
    cancellation_response = "Run cancelled with its parent chat turn."
    for child in active_children:
        child.status = RunStatus.CANCELLED.value
        child.final_response = cancellation_response
        child.error_message = None
        await trace_service.record_event(
            run_id=child.id,
            session_id=session_id,
            event_type="run_cancelled",
            payload={"status": RunStatus.CANCELLED.value, "source": "parent_run_cancellation"},
        )
    if active_children:
        child_ids = [child.id for child in active_children]
        await db.execute(
            update(DelegationModel)
            .where(DelegationModel.child_run_id.in_(child_ids))
            .values(
                status=RunStatus.CANCELLED.value,
                result_summary=cancellation_response,
                pending_approval_id=None,
            )
        )
    run.status = RunStatus.CANCELLED.value
    run.final_response = (
        "Run cancelled. An operation already in progress may have completed "
        "before Kuractus observed the request."
    )
    run.error_message = None
    await _replace_cancelled_run_response(db, session_id, run.id, run.final_response)
    if not already_cancelled:
        await trace_service.record_event(
            run_id=run.id,
            session_id=session_id,
            event_type="run_cancelled",
            payload={"status": RunStatus.CANCELLED.value},
        )
    await db.commit()
    return ChatResponse(
        run_id=run.id,
        session_id=session_id,
        status=RunStatus.CANCELLED.value,
        response=run.final_response,
        tool_results=result_state.get("tool_results", []),
    )


async def _finalize_cancelled_chat_turn_if_idle(
    db: AsyncSession,
    run: RunModel,
    *,
    trace_service: TraceService,
) -> bool:
    """Finish a persisted cancellation after its original chat executor has exited."""
    child_run_ids = list((await db.scalars(
        select(RunModel.id).where(RunModel.parent_run_id == run.id)
    )).all())
    async with AsyncExitStack() as lock_stack:
        for run_id in sorted({run.id, *child_run_ids}):
            await lock_stack.enter_async_context(lock_run_resume(db, run_id))

        async with try_lock_run_execution(db, run.id) as acquired:
            if not acquired:
                return False
            await db.refresh(run)
            if run.status != RunStatus.RUNNING.value or run.cancel_requested_at is None:
                return run.status == RunStatus.CANCELLED.value
            await _persist_cancelled_chat_turn(
                db,
                run=run,
                session_id=run.session_id,
                trace_service=trace_service,
                result_state={},
            )
            return True


@router.get("/chat/turns/{session_id}/{client_turn_id}", response_model=ChatResponse)
async def inspect_chat_turn(
    session_id: str,
    client_turn_id: str,
    response: Response,
    db: AsyncSession = Depends(get_db),
) -> ChatResponse:
    """Reattach to one durable turn without submitting or invoking anything."""
    run = await db.scalar(select(RunModel).where(
        RunModel.session_id == session_id,
        RunModel.client_turn_id == client_turn_id,
    ))
    response.headers["Cache-Control"] = "no-store"
    if run is None:
        raise HTTPException(status_code=404, detail="Chat turn not found.", headers={"Cache-Control": "no-store"})
    return await _existing_chat_response(db, run, request_fingerprint=None)


@router.post("/chat", response_model=ChatResponse, status_code=status.HTTP_200_OK)
async def chat_endpoint(
    req: ChatRequest,
    db: AsyncSession = Depends(get_db),
    mem_service: MemoryService = Depends(get_memory_service),
    approval_service: ApprovalService = Depends(get_approval_service),
    trace_service: TraceService = Depends(get_trace_service),
    tool_registry: ToolRegistry = Depends(get_tool_registry),
    model_router: ModelRouter = Depends(get_model_router),
) -> ChatResponse:
    """
    Main entry point for agent interaction turn.
    """
    request_fingerprint = _chat_request_fingerprint(req) if req.client_turn_id else None
    if req.client_turn_id:
        existing = await db.scalar(
            select(RunModel).where(
                RunModel.session_id == req.session_id,
                RunModel.client_turn_id == req.client_turn_id,
            )
        )
        if existing is not None:
            if existing.status == RunStatus.RUNNING.value and existing.cancel_requested_at is not None:
                await _finalize_cancelled_chat_turn_if_idle(
                    db,
                    existing,
                    trace_service=trace_service,
                )
                await db.refresh(existing)
            return await _existing_chat_response(
                db,
                existing,
                request_fingerprint=request_fingerprint,
            )

    run_id = str(uuid.uuid4())

    constraints = (req.execution_constraints or ExecutionConstraints()).tighten_from_user_message(req.message)
    if constraints.no_files and req.context_attachments:
        raise HTTPException(status_code=422, detail="This turn disallows file access. Remove its file attachments.")

    context_object_ids = list(dict.fromkeys(req.context_object_ids))
    if context_object_ids and not req.project_name:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="context_object_ids require a project_name scope.",
        )

    # 1. Ensure session exists
    session = await mem_service.get_or_create_session(req.session_id)
    if session.title in {"New Session", f"Session {session.id[:8]}"}:
        title = " ".join(req.message.split())
        if title:
            session.title = title[:255]
    session.updated_at = utc_now()
    if req.project_name and session.project_name != req.project_name:
        try:
            await mem_service.attach_session_to_project(req.session_id, req.project_name)
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc

    from app.models.routing_resolver import resolve_routing_profile, apply_routing_profile_to_context
    from app.models.base import RoutingContext

    profile, scope = await resolve_routing_profile(db, session_id=req.session_id, project_name=req.project_name)
    
    # Base routing context for Root
    root_context = RoutingContext(
        session_id=req.session_id,
        run_id=run_id,
        task_type=req.task_type,
    )
    root_context = apply_routing_profile_to_context(
        profile,
        role="root",
        context=root_context,
        winning_scope=scope,
        message_override=req.model_override,
        reasoning_override=req.reasoning_override,
    )
    if constraints.local_only:
        from app.models.base import FallbackPolicy, PrivacyPolicy
        root_context.privacy_requirement = PrivacyPolicy.LOCAL_ONLY
        root_context.fallback_policy = FallbackPolicy.LOCAL_ONLY
    attachment_titles: dict[str, str] = {}
    if req.context_attachments:
        if not req.project_name:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="File content attachments require a project workspace scope.",
            )
        attachment_ids = [attachment.object_id for attachment in req.context_attachments]
        linked_ids = select(WorkspaceObjectProjectLinkModel.object_id).where(
            WorkspaceObjectProjectLinkModel.project_name == req.project_name
        )
        visible_attachment = or_(
            WorkspaceObjectModel.project_name == req.project_name,
            and_(
                WorkspaceObjectModel.project_name.is_(None),
                WorkspaceObjectModel.id.in_(linked_ids),
            ),
        )
        result = await db.execute(
            select(WorkspaceObjectModel).where(
                WorkspaceObjectModel.id.in_(attachment_ids),
                WorkspaceObjectModel.object_type == "file_reference",
                WorkspaceObjectModel.created_by == "user",
                visible_attachment,
            )
        )
        visible_files = {item.id: item for item in result.scalars()}
        if set(visible_files) != set(attachment_ids):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="A file content attachment is not a visible Library reference in this project.",
            )
        attachment_titles = {object_id: item.title for object_id, item in visible_files.items()}
        # File text is user data. A cloud route must pause at the durable
        # routing-confirmation boundary before any provider receives it.
        root_context.require_cloud_confirmation = True

    # 2. Persist Run entity in database
    run_record = RunModel(
        id=run_id,
        session_id=req.session_id,
        client_turn_id=req.client_turn_id,
        request_fingerprint=request_fingerprint,
        status=RunStatus.RUNNING.value,
        user_message=req.message,
        routing_snapshot_json={
            "execution_source": "chat",
            "profile_id": profile.id,
            "profile_version": profile.version,
            "winning_scope": root_context.winning_scope,
            "role": "root",
            "is_lock_all": root_context.is_lock_all,
            "privacy_policy": root_context.privacy_requirement.value,
            "fallback_policy": root_context.fallback_policy.value,
            "execution_constraints": constraints.model_dump(),
            "require_cloud_confirmation": root_context.require_cloud_confirmation,
            "explicit_model_override": root_context.explicit_model_override,
            "reasoning_policy": root_context.reasoning_policy.value if root_context.reasoning_policy else None,
            "reasoning_effort": root_context.reasoning_effort.value if root_context.reasoning_effort else None,
            "reasoning_bounds": {
                "min": root_context.reasoning_effort_min.value if root_context.reasoning_effort_min else None,
                "max": root_context.reasoning_effort_max.value if root_context.reasoning_effort_max else None,
            } if root_context.reasoning_policy and root_context.reasoning_policy.value == "adaptive" else None,
        }
    )
    if not await lock_session_turns(db, req.session_id):
        raise HTTPException(status_code=404, detail="Conversation not found.")
    db.add(run_record)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        if not req.client_turn_id:
            raise
        existing = await db.scalar(
            select(RunModel).where(
                RunModel.session_id == req.session_id,
                RunModel.client_turn_id == req.client_turn_id,
            )
        )
        if existing is None:
            raise
        return await _existing_chat_response(
            db,
            existing,
            request_fingerprint=request_fingerprint,
        )

    # 3. Emit initial audit trace
    await trace_service.record_event(
        run_id=run_id,
        session_id=req.session_id,
        event_type="request_received",
        payload={"message": req.message},
    )
    
    await trace_service.record_event(
        run_id=run_id,
        session_id=req.session_id,
        event_type="routing_profile_resolved",
        payload=run_record.routing_snapshot_json,
    )

    # 4. Construct initial state for LangGraph
    merged_metadata = dict(req.metadata or {})
    merged_metadata.pop("delegation_context", None)
    merged_metadata["routing_context_dict"] = root_context.model_dump(mode="json")
    merged_metadata["profile_id"] = profile.id
    merged_metadata["winning_scope"] = root_context.winning_scope
    merged_metadata["is_lock_all"] = root_context.is_lock_all
    merged_metadata["global_fallback_policy"] = profile.global_fallback_policy.value
    
    if req.model_override:
        merged_metadata["model_override"] = req.model_override
    if req.reasoning_override:
        merged_metadata["reasoning_override"] = req.reasoning_override

    initial_state = create_initial_agent_state(
        run_id=run_id,
        session_id=req.session_id,
        user_message=req.message,
        project_name=req.project_name,
        metadata=merged_metadata,
    )
    initial_state["context_object_ids"] = context_object_ids
    initial_state["execution_constraints"] = constraints.model_dump()
    # Clients sending the control contract use the metadata-first runtime.
    # Earlier API clients keep their existing tool-discovery behavior.
    initial_state["autonomous_task"] = req.execution_constraints is not None
    initial_state["context_attachments"] = [
        {
            "object_id": attachment.object_id,
            "title": attachment_titles[attachment.object_id],
            "text": attachment.text,
        }
        for attachment in req.context_attachments
    ]

    config = {
        "configurable": {
            "thread_id": run_id,
            "db": db,
            "memory_service": mem_service,
            "approval_service": approval_service,
            "trace_service": trace_service,
            "tool_registry": tool_registry,
            "model_router": model_router,
        }
    }

    try:
        # 5. Invoke LangGraph orchestrator with durable checkpointer
        graph = await get_compiled_graph()
        async with lock_run_execution(db, run_id):
            # Recovery can close this run while request setup is still in progress.
            await db.refresh(run_record)
            if run_record.status != RunStatus.RUNNING.value:
                return await _existing_chat_response(
                    db,
                    run_record,
                    request_fingerprint=request_fingerprint,
                )
            await trace_service.record_event(
                run_id=run_id,
                session_id=req.session_id,
                event_type="run_executor_started",
                payload={"source": "chat"},
            )
            result_state = await graph.ainvoke(initial_state, config=config)

            await db.refresh(run_record)
            if run_record.cancel_requested_at is not None:
                return await _persist_cancelled_chat_turn(
                    db,
                    run=run_record,
                    session_id=req.session_id,
                    trace_service=trace_service,
                    result_state=result_state,
                )

        response_details: Dict[str, Any] = {}
        execution_run_id: Optional[str] = None
        # 6. Check if execution was suspended via interrupt()
        if "__interrupt__" in result_state and len(result_state["__interrupt__"]) > 0:
            interrupt_val = result_state["__interrupt__"][0].value
            if isinstance(interrupt_val, dict) and interrupt_val.get("kind") == "routing_confirmation":
                next_status = RunStatus.WAITING_FOR_ROUTING_CONFIRMATION.value
                next_response = "Cloud routing requires your confirmation."
                execution_run_id = interrupt_val.get("execution_run_id")
                response_details = {
                    "routing_confirmation_id": interrupt_val.get("confirmation_id"),
                    "proposed_provider": interrupt_val.get("proposed_provider"),
                    "proposed_model": interrupt_val.get("proposed_model"),
                    "tool_results": [],
                }
            else:
                approval_id = interrupt_val.get("approval_id")
                tool_name = interrupt_val.get("tool_name")
                risk_level = interrupt_val.get("risk_level")
                next_status = RunStatus.WAITING_FOR_APPROVAL.value
                next_response = f"Action requires human approval: Tool '{tool_name}' has risk level '{risk_level}'. Approval ID: {approval_id}"
                response_details = {"approval_id": approval_id, "tool_results": []}
        else:
            next_status = result_state.get("execution_status", RunStatus.COMPLETED.value)
            next_response = result_state.get("final_response")
            response_details = {
                "user_message_id": result_state.get("persisted_user_message_id"),
                "assistant_message_id": result_state.get("persisted_assistant_message_id"),
                "rich_content": result_state.get("rich_content") if next_status == RunStatus.COMPLETED.value else None,
                "tool_results": result_state.get("tool_results", []),
            }

        # A cancellation request and any terminal/waiting transition contend on
        # one conditional update. Exactly one can win the run row.
        finalized = await db.execute(
            update(RunModel)
            .where(
                RunModel.id == run_id,
                RunModel.status == RunStatus.RUNNING.value,
                RunModel.cancel_requested_at.is_(None),
            )
            .values(status=next_status, final_response=next_response)
            .execution_options(synchronize_session=False)
        )
        if finalized.rowcount != 1:
            await db.refresh(run_record)
            if run_record.cancel_requested_at is not None:
                async with lock_run_execution(db, run_id):
                    await db.refresh(run_record)
                    if run_record.status == RunStatus.CANCELLED.value:
                        return await _existing_chat_response(
                            db,
                            run_record,
                            request_fingerprint=request_fingerprint,
                        )
                    if run_record.cancel_requested_at is not None:
                        return await _persist_cancelled_chat_turn(
                            db,
                            run=run_record,
                            session_id=req.session_id,
                            trace_service=trace_service,
                            result_state=result_state,
                        )
            return await _existing_chat_response(
                db,
                run_record,
                request_fingerprint=request_fingerprint,
            )

        run_record.status = next_status
        run_record.final_response = next_response
        if isinstance(execution_run_id, str) and execution_run_id != run_id:
            execution_run = await db.get(RunModel, execution_run_id)
            if execution_run is not None:
                execution_run.status = RunStatus.WAITING_FOR_ROUTING_CONFIRMATION.value
        await db.commit()

        return ChatResponse(
            run_id=run_id,
            session_id=req.session_id,
            status=next_status,
            response=next_response,
            **response_details,
        )

    except Exception as e:
        provider_failure = isinstance(e, ProviderError)
        if provider_failure:
            logger.error("Model provider failed while executing run '%s'.", run_id)
        else:
            logger.error(
                "Chat run failed.",
                extra={
                    "run_id": run_id,
                    "details": {"exception_type": type(e).__name__},
                },
            )
        await db.refresh(run_record)
        if run_record.cancel_requested_at is not None:
            async with lock_run_execution(db, run_id):
                await db.refresh(run_record)
                if run_record.status == RunStatus.CANCELLED.value:
                    return await _existing_chat_response(
                        db,
                        run_record,
                        request_fingerprint=request_fingerprint,
                    )
                if run_record.cancel_requested_at is not None:
                    return await _persist_cancelled_chat_turn(
                        db,
                        run=run_record,
                        session_id=req.session_id,
                        trace_service=trace_service,
                        result_state={},
                    )
        run_record.status = RunStatus.FAILED.value
        safe_provider_details: dict[str, str | int] = {"run_id": run_id}
        if provider_failure:
            provider_message, safe_provider_details = _safe_provider_failure(e, run_id)
            run_record.error_message = MODEL_PROVIDER_FAILURE_STORAGE_MESSAGE
            failure_response = provider_message
        elif isinstance(e, AuraError):
            run_record.error_message = str(e)
            failure_response = e.message
        else:
            run_record.error_message = INTERNAL_EXECUTION_FAILURE_STORAGE_MESSAGE
            failure_response = INTERNAL_EXECUTION_FAILURE_MESSAGE
        run_record.final_response = failure_response
        await persist_run_messages(
            db,
            run_record,
            failure_response,
            assistant_status=RunStatus.FAILED.value,
            context_object_ids=context_object_ids,
        )
        await db.commit()
        await trace_service.record_event(
            run_id=run_id,
            session_id=req.session_id,
            event_type="run_failed",
            payload={"error_category": "provider_failure" if provider_failure else "graph_failure"},
        )
        if provider_failure:
            return JSONResponse(
                status_code=status.HTTP_502_BAD_GATEWAY,
                content={
                    "error": MODEL_PROVIDER_FAILURE_CODE,
                    "code": MODEL_PROVIDER_FAILURE_CODE,
                    "message": provider_message,
                    "details": safe_provider_details,
                },
            )
        if isinstance(e, AuraError):
            if isinstance(e, RoutingConfirmationRequired):
                code, http_status = "RoutingConfirmationRequired", status.HTTP_409_CONFLICT
            elif isinstance(e, ContextSelectionError):
                code, http_status = "ContextSelectionError", status.HTTP_422_UNPROCESSABLE_CONTENT
            elif isinstance(e, PrivacyBoundaryViolation):
                code, http_status = "PrivacyBoundaryViolation", status.HTTP_403_FORBIDDEN
            elif isinstance(e, ModelUnavailable):
                code, http_status = "ModelUnavailable", status.HTTP_422_UNPROCESSABLE_ENTITY
            elif isinstance(e, ModelCapabilityMismatch):
                code, http_status = "ModelCapabilityMismatch", status.HTTP_422_UNPROCESSABLE_ENTITY
            elif isinstance(e, ReasoningControlUnsupported):
                code, http_status = "ReasoningControlUnsupported", status.HTTP_422_UNPROCESSABLE_ENTITY
            elif isinstance(e, NoEligibleRoute):
                code, http_status = "NoEligibleRoute", status.HTTP_422_UNPROCESSABLE_ENTITY
            else:
                code, http_status = e.__class__.__name__, status.HTTP_400_BAD_REQUEST
            return JSONResponse(status_code=http_status, content={"error": code, "code": code, "message": e.message, "details": e.details})
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Agent execution failed because an internal error occurred.",
        )

