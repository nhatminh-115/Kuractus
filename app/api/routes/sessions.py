"""Sessions inspection endpoint: GET /v1/sessions."""

from typing import List, Optional
from uuid import NAMESPACE_URL, UUID, uuid5

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.pagination import decode_timestamp_id_cursor, encode_timestamp_id_cursor
from app.api.schemas import (
    ApprovalResponse,
    MessageResponse,
    SessionDetailResponse,
    SessionExecutionStateResponse,
    SessionSummaryResponse,
    SessionTitleUpdateRequest,
)
from app.db.models import (
    ApprovalModel, DeepSeekMessageStateModel, MessageModel, RunEventModel, RunModel, RunStatus, SessionModel,
    WorkspaceEdgeModel, WorkspaceLayoutModel, WorkspaceObjectModel,
)
from app.db.session import get_db
from app.db.session_turns import lock_session_turns
from app.artifacts import ArtifactRecord, artifact_ref, content_digest, owned_artifact
from app.conversation_content import RichContent
from app.memory.compaction import ACTIVE_RUN_STATUSES, ConversationContextStatus, conversation_context

router = APIRouter(prefix="/v1/sessions", tags=["Sessions"])


class BranchRequest(BaseModel):
    message_id: str = Field(min_length=1, max_length=36)


@router.post("/{session_id}/branches", response_model=SessionSummaryResponse)
async def branch_conversation(
    session_id: str, body: BranchRequest, db: AsyncSession = Depends(get_db)
) -> SessionSummaryResponse:
    """Snapshot a saved conversation through one canonical message."""
    if not await lock_session_turns(db, session_id):
        raise HTTPException(status_code=404, detail="Source conversation not found.")
    source = await db.get(SessionModel, session_id)
    fork = await db.get(MessageModel, body.message_id)
    if fork is None or fork.session_id != session_id or fork.role not in {"user", "assistant"}:
        raise HTTPException(status_code=404, detail="Saved fork message not found in this conversation.")

    branch_uuid = uuid5(NAMESPACE_URL, f"kuractus:branch:{session_id}:{fork.id}")
    branch = await db.get(SessionModel, str(branch_uuid))
    if branch is not None:
        return SessionSummaryResponse.model_validate(branch, from_attributes=True)

    branch = SessionModel(
        id=str(branch_uuid), title=f"Branch of {source.title}"[:255], project_name=source.project_name,
        routing_profile_id=source.routing_profile_id,
        metadata_json={"fork_session_id": session_id, "fork_message_id": fork.id},
    )
    db.add(branch)
    await db.flush()
    history = await db.execute(
        select(MessageModel, DeepSeekMessageStateModel.reasoning)
        .outerjoin(DeepSeekMessageStateModel, DeepSeekMessageStateModel.message_id == MessageModel.id)
        .where(
            MessageModel.session_id == session_id,
            or_(
                MessageModel.created_at < fork.created_at,
                and_(MessageModel.created_at == fork.created_at, MessageModel.id <= fork.id),
            ),
        )
        .order_by(MessageModel.created_at, MessageModel.id)
    )
    continuation_states = []
    for index, (message, reasoning) in enumerate(history):
        # Keep stable chronology even when multiple source messages have the
        # same timestamp. The ID suffix sorts snapshots in source order.
        copied_id = str(UUID(hex=f"{branch_uuid.hex[:20]}{index:012x}"))
        metadata = {}
        source_metadata = message.metadata_json or {}
        if "privacy_policy" in source_metadata:
            metadata["privacy_policy"] = source_metadata["privacy_policy"]
        rich = RichContent.from_metadata(message.metadata_json) if message.role == "assistant" else None
        if rich:
            # Workspace artifacts belong to the source run. Inline rich content
            # remains visible; copied turns don't grant access to those files.
            metadata["rich_content"] = rich.model_copy(update={"artifacts": []}).model_dump(mode="json")
        db.add(MessageModel(
            id=copied_id, session_id=branch.id, role=message.role, content=message.content,
            token_count=message.token_count, metadata_json=metadata, created_at=message.created_at,
        ))
        if reasoning:
            continuation_states.append(DeepSeekMessageStateModel(message_id=copied_id, reasoning=reasoning))
    await db.flush()
    db.add_all(continuation_states)

    if branch.project_name:
        marker = WorkspaceObjectModel(
            id=str(uuid5(branch_uuid, "board-card")), project_name=branch.project_name,
            session_id=branch.id, object_type="conversation_branch", created_by="user",
            title=branch.title, content="Open this conversation to continue from the saved fork.",
            metadata_json={"fork_session_id": session_id, "fork_message_id": fork.id},
        )
        db.add(marker)
        await db.flush()
        fork_object = await db.scalar(select(WorkspaceObjectModel.id).where(
            WorkspaceObjectModel.source_message_id == fork.id,
            WorkspaceObjectModel.project_name == branch.project_name,
        ))
        if fork_object:
            db.add(WorkspaceEdgeModel(
                project_name=branch.project_name, source_object_id=fork_object, target_object_id=marker.id,
                relation_type="branches_to", edge_family="context", created_by="system",
            ))
    await db.commit()
    return SessionSummaryResponse.model_validate(branch, from_attributes=True)


@router.get("/{session_id}/context", response_model=ConversationContextStatus)
async def inspect_session_context(session_id: str, db: AsyncSession = Depends(get_db)) -> ConversationContextStatus:
    session = await db.get(SessionModel, session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return await conversation_context(db, session)


@router.post("/{session_id}/context/compact", response_model=ConversationContextStatus)
async def compact_session_context(session_id: str, db: AsyncSession = Depends(get_db)) -> ConversationContextStatus:
    if not await lock_session_turns(db, session_id):
        raise HTTPException(status_code=404, detail="Conversation not found.")
    session = await db.get(SessionModel, session_id, populate_existing=True)
    result = await conversation_context(db, session, compact=True)
    if result.availability == "compacted":
        await db.commit()
    else:
        await db.rollback()
    return result


@router.post("", status_code=status.HTTP_201_CREATED, response_model=SessionSummaryResponse)
async def create_session(
    body: SessionTitleUpdateRequest,
    db: AsyncSession = Depends(get_db),
) -> SessionSummaryResponse:
    """Persist an empty conversation with a server-assigned ID."""
    project_name = body.project_name.strip() if body.project_name else None
    session = SessionModel(title=body.title, project_name=project_name or None)
    db.add(session)
    await db.commit()
    await db.refresh(session)
    return SessionSummaryResponse.model_validate(session, from_attributes=True)


@router.get("/{session_id}/artifacts/{artifact_id}", response_model=ArtifactRecord)
async def get_artifact(
    session_id: str, artifact_id: UUID, response: Response, db: AsyncSession = Depends(get_db),
) -> ArtifactRecord:
    session = await db.get(SessionModel, session_id)
    row = await owned_artifact(db, str(artifact_id), session) if session else None
    if row is None:
        raise HTTPException(status_code=404, detail="Artifact was not found in this workspace.")
    ref = artifact_ref(row)
    if content_digest(row.content) != ref.sha256:
        raise HTTPException(status_code=409, detail="The artifact failed its content integrity check.")
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return ArtifactRecord(**ref.model_dump(), content=row.content, sources=row.metadata_json.get("sources", []))


@router.patch("/{session_id}", response_model=SessionSummaryResponse)
async def rename_session(
    session_id: str,
    body: SessionTitleUpdateRequest,
    db: AsyncSession = Depends(get_db),
) -> SessionSummaryResponse:
    if not session_id or len(session_id) > 36:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Invalid session ID.")
    session = await db.get(SessionModel, session_id)
    if session is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found.")
    session.title = body.title
    await db.commit()
    await db.refresh(session)
    return SessionSummaryResponse.model_validate(session, from_attributes=True)


@router.delete("/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_session(
    session_id: str,
    db: AsyncSession = Depends(get_db),
) -> Response:
    if not await lock_session_turns(db, session_id):
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    session = await db.get(SessionModel, session_id, populate_existing=True)
    active_run = await db.scalar(
        select(RunModel.id)
        .where(
            RunModel.session_id == session_id,
            RunModel.status.in_(ACTIVE_RUN_STATUSES),
        )
        .limit(1)
    )
    if active_run is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This chat has an active run. Stop or finish it before deleting the chat.")
    if session.project_name and (session.metadata_json or {}).get("fork_session_id"):
        object_ids = set(await db.scalars(
            select(WorkspaceObjectModel.id).where(WorkspaceObjectModel.session_id == session.id)
        ))
        layout = await db.get(WorkspaceLayoutModel, session.project_name, with_for_update=True)
        if layout:
            cleaned = {
                key: {node: value for node, value in data.items() if node not in object_ids}
                if key in {"positions", "densities"} and isinstance(data, dict) else data
                for key, data in layout.layout_json.items()
            }
            if cleaned != layout.layout_json:
                layout.layout_json = cleaned
                layout.revision += 1
    await db.delete(session)
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{session_id}/state", response_model=SessionExecutionStateResponse)
async def get_session_execution_state(
    session_id: str,
    db: AsyncSession = Depends(get_db),
    client_turn_id: str | None = Query(None, min_length=1, max_length=64),
) -> SessionExecutionStateResponse:
    """Return one durable chat turn, or the latest root run by default."""
    session = await db.get(SessionModel, session_id)
    if session is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found.")

    query = select(RunModel).where(RunModel.session_id == session_id, RunModel.parent_run_id.is_(None))
    if client_turn_id is not None:
        query = query.where(RunModel.client_turn_id == client_turn_id)
    result = await db.execute(
        query
        .order_by(RunModel.updated_at.desc(), RunModel.created_at.desc(), RunModel.id.desc())
        .limit(1)
    )
    run = result.scalar_one_or_none()
    if run is None:
        return SessionExecutionStateResponse(session_id=session_id)

    approval_response = None
    if run.status == "waiting_for_approval":
        run_ids_result = await db.execute(
            select(RunModel.id).where((RunModel.id == run.id) | (RunModel.parent_run_id == run.id))
        )
        run_ids = list(run_ids_result.scalars())
        approval_result = await db.execute(
            select(ApprovalModel)
            .where(ApprovalModel.status == "pending", ApprovalModel.run_id.in_(run_ids))
            .order_by(ApprovalModel.created_at.desc(), ApprovalModel.id.desc())
            .limit(1)
        )
        approval = approval_result.scalar_one_or_none()
        if approval is not None:
            approval_response = ApprovalResponse.model_validate(approval, from_attributes=True)

    return SessionExecutionStateResponse(
        session_id=session_id,
        run_id=run.id,
        run_status=(
            "cancellation_requested"
            if run.cancel_requested_at is not None and run.status == "running"
            else run.status
        ),
        client_turn_id=run.client_turn_id if run.status == "running" else None,
        approval=approval_response,
    )


@router.get("", response_model=List[SessionSummaryResponse])
async def list_sessions(
    response: Response,
    project_name: Optional[str] = Query(default=None, max_length=128),
    cursor: Optional[str] = Query(default=None, max_length=512),
    page_size: int = Query(default=25, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
) -> List[SessionSummaryResponse]:
    """List one bounded page of recent sessions, optionally scoped to a project."""
    stmt = select(SessionModel)
    if project_name:
        stmt = stmt.where(SessionModel.project_name == project_name)
    if cursor:
        cursor_updated_at, cursor_id = decode_timestamp_id_cursor(cursor)
        stmt = stmt.where(
            or_(
                SessionModel.updated_at < cursor_updated_at,
                and_(SessionModel.updated_at == cursor_updated_at, SessionModel.id < cursor_id),
            )
        )
    stmt = stmt.order_by(SessionModel.updated_at.desc(), SessionModel.id.desc()).limit(page_size + 1)
    result = await db.execute(stmt)
    rows = list(result.scalars().all())
    has_next_page = len(rows) > page_size
    sessions = rows[:page_size]
    if has_next_page and sessions:
        last = sessions[-1]
        response.headers["X-Next-Cursor"] = encode_timestamp_id_cursor(last.updated_at, last.id)
    return [
        SessionSummaryResponse(
            id=s.id,
            title=s.title,
            project_name=s.project_name,
            created_at=s.created_at,
            updated_at=s.updated_at,
        )
        for s in sessions
    ]


@router.get("/{session_id}", response_model=SessionDetailResponse)
async def get_session_details(
    session_id: str,
    cursor: Optional[str] = Query(default=None, max_length=512),
    limit: int = Query(default=100, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
) -> SessionDetailResponse:
    """Inspect conversation history and state of a session."""
    session = await db.get(SessionModel, session_id)
    if session is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found.")
    message_query = select(MessageModel).where(MessageModel.session_id == session_id)
    if cursor:
        cursor_created_at, cursor_id = decode_timestamp_id_cursor(cursor)
        message_query = message_query.where(
            or_(
                MessageModel.created_at < cursor_created_at,
                and_(MessageModel.created_at == cursor_created_at, MessageModel.id < cursor_id),
            )
        )
    message_query = message_query.order_by(MessageModel.created_at.desc(), MessageModel.id.desc()).limit(limit + 1)
    message_result = await db.execute(message_query)
    descending_messages = list(message_result.scalars().all())
    has_older_messages = len(descending_messages) > limit
    page_descending = descending_messages[:limit]
    messages = list(reversed(page_descending))
    messages_next_cursor = (
        encode_timestamp_id_cursor(page_descending[-1].created_at, page_descending[-1].id)
        if has_older_messages and page_descending else None
    )
    run_id_by_message = {
        message.id: run_id
        for message in messages
        if isinstance(message.metadata_json, dict)
        and isinstance((run_id := message.metadata_json.get("run_id")), str)
    }
    run_ids = set(run_id_by_message.values())
    run_status_by_run: dict[str, str] = {}
    step_count_by_run: dict[str, int] = {}
    manifest_by_run: dict[str, dict] = {}
    routing_by_run: dict[str, dict] = {}
    plan_by_run: dict[str, dict] = {}
    if run_ids:
        status_result = await db.execute(
            select(RunModel.id, RunModel.status).where(RunModel.id.in_(run_ids))
        )
        run_status_by_run = {run_id: status_value for run_id, status_value in status_result.all()}

        count_result = await db.execute(
            select(RunEventModel.run_id, func.count(RunEventModel.id))
            .where(RunEventModel.run_id.in_(run_ids))
            .group_by(RunEventModel.run_id)
        )
        step_count_by_run = {run_id: int(count) for run_id, count in count_result.all()}

        result = await db.execute(
            select(RunEventModel)
            .where(
                RunEventModel.run_id.in_(run_ids),
                RunEventModel.event_type.in_({
                    "context_compiled",
                    "context_package_compiled",
                    "model_selected",
                    "reasoning_effort_selected",
                    "model_response_received",
                    "task_prepared",
                    "task_step_recorded",
                }),
            )
            .order_by(RunEventModel.created_at, RunEventModel.id)
        )
        for event in result.scalars():
            payload = event.payload if isinstance(event.payload, dict) else {}
            if event.event_type in {"task_prepared", "task_step_recorded"}:
                from app.observability.payloads import sanitize_trace_payload
                safe_plan = sanitize_trace_payload(event.event_type, payload)
                if safe_plan.get("steps"):
                    plan_by_run[event.run_id] = safe_plan
                continue
            if event.event_type == "model_selected":
                routing = routing_by_run.setdefault(event.run_id, {})
                for key in ("provider", "model", "agent_role"):
                    value = payload.get(key)
                    if isinstance(value, str):
                        routing[{"agent_role": "role"}.get(key, key)] = value
            elif event.event_type == "reasoning_effort_selected":
                effort = payload.get("selected_effort")
                if isinstance(effort, str):
                    routing_by_run.setdefault(event.run_id, {})["reasoning_effort"] = effort
            elif event.event_type == "model_response_received":
                routing = routing_by_run.setdefault(event.run_id, {})
                for key in ("prompt_tokens", "cached_prompt_tokens", "cache_creation_tokens"):
                    value = payload.get(key)
                    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
                        existing_total = routing.get(key)
                        routing[key] = (existing_total if isinstance(existing_total, int) else 0) + value
            if event.event_type == "context_package_compiled":
                from app.observability.payloads import sanitize_trace_payload
                manifest_by_run[event.run_id] = sanitize_trace_payload(event.event_type, payload)
                continue
            if event.event_type != "context_compiled":
                continue
            raw_objects = payload.get("objects")
            objects = []
            if isinstance(raw_objects, list):
                for item in raw_objects:
                    if not isinstance(item, dict):
                        continue
                    object_id = item.get("object_id")
                    object_type = item.get("object_type")
                    if not isinstance(object_id, str) or not isinstance(object_type, str):
                        continue
                    compiled_item = {
                        "object_id": object_id,
                        "object_type": object_type,
                        "selected_by_user": item.get("selected_by_user") is True,
                    }
                    source_ids = item.get("source_object_ids")
                    if isinstance(source_ids, list):
                        compiled_item["source_object_ids"] = [value for value in source_ids if isinstance(value, str)]
                    selected_sections = item.get("selected_sections")
                    if isinstance(selected_sections, dict):
                        compiled_item["selected_sections"] = {
                            key: value for key, value in selected_sections.items()
                            if isinstance(key, str) and (isinstance(value, bool) or value is None)
                        }
                    objects.append(compiled_item)
            estimated_tokens = payload.get("estimated_tokens")
            manifest_by_run[event.run_id] = {
                "objects": objects,
                **({"estimated_tokens": estimated_tokens} if isinstance(estimated_tokens, int) and not isinstance(estimated_tokens, bool) else {}),
            }

    return SessionDetailResponse(
        id=session.id,
        title=session.title,
        project_name=session.project_name,
        created_at=session.created_at,
        updated_at=session.updated_at,
        messages_next_cursor=messages_next_cursor,
        messages=[
            MessageResponse(
                id=m.id,
                role=m.role,
                content=m.content,
                created_at=m.created_at,
                run_id=(msg_run_id := run_id_by_message.get(m.id)),
                run_status=(
                    run_status_by_run.get(msg_run_id)
                    or (
                        m.metadata_json.get("status")
                        if isinstance(m.metadata_json, dict) and isinstance(m.metadata_json.get("status"), str)
                        else None
                    )
                ) if msg_run_id else None,
                execution_step_count=step_count_by_run.get(msg_run_id, 0) if m.role == "assistant" and msg_run_id else 0,
                context_manifest=manifest_by_run.get(msg_run_id or ""),
                routing_provenance=routing_by_run.get(msg_run_id or ""),
                task_plan=plan_by_run.get(msg_run_id or "") if m.role == "assistant" else None,
                rich_content=RichContent.from_metadata(m.metadata_json) if m.role == "assistant" else None,
            )
            for m in messages
        ],
    )
