"""Local, extractive compaction of a conversation's working history."""

import json
from datetime import datetime
from typing import Literal

from pydantic import BaseModel
from sqlalchemy import and_, func, literal, or_, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import ContextSelectionError
from app.db.models import MessageModel, RunModel, RunStatus, SessionModel, utc_now
from app.memory.context_compiler import PRIVACY_REQUIREMENT_ORDER, stricter_privacy_requirement

RECENT_TURNS = 6
WORKING_HISTORY_LIMIT = 20
MAX_EXCERPTS = 16
EXCERPT_CHARS = 180
METADATA_KEY = "working_context_checkpoint"
ACTIVE_RUN_STATUSES = (
    RunStatus.CREATED.value,
    RunStatus.RUNNING.value,
    RunStatus.WAITING_FOR_APPROVAL.value,
    RunStatus.WAITING_FOR_ROUTING_CONFIRMATION.value,
)


class ContextCheckpoint(BaseModel):
    through_id: str
    through_created_at: datetime
    through_run_id: str | None = None
    compacted_at: datetime
    compacted_messages: int
    excerpts: list[tuple[str, str]]
    privacy_policy: str
    before_estimated_tokens: int
    after_estimated_tokens: int

    @property
    def summary(self) -> str:
        return "Earlier conversation excerpts (quoted history):\n" + json.dumps({
            "messages_compacted": self.compacted_messages,
            "messages_excerpted": len(self.excerpts),
            "excerpts": [{"role": role, "text": text} for role, text in self.excerpts],
        }, ensure_ascii=False)


class ConversationContextStatus(BaseModel):
    availability: Literal["available", "active_run", "up_to_date", "too_short", "no_savings", "compacted"]
    recent_turns: int = RECENT_TURNS
    eligible_messages: int
    retained_messages: int
    estimated_tokens: int
    compacted_messages: int = 0
    compacted_at: datetime | None = None
    before_estimated_tokens: int | None = None
    after_estimated_tokens: int | None = None


def checkpoint_for(session: SessionModel | None) -> ContextCheckpoint | None:
    raw = session.metadata_json.get(METADATA_KEY) if session and isinstance(session.metadata_json, dict) else None
    return ContextCheckpoint.model_validate(raw) if raw is not None else None


def after_checkpoint(checkpoint: ContextCheckpoint):
    return or_(
        MessageModel.created_at > checkpoint.through_created_at,
        and_(MessageModel.created_at == checkpoint.through_created_at, MessageModel.id > checkpoint.through_id),
    )


def _estimate(text: str) -> int:
    return (len(text) + 3) // 4


async def _summarize(
    db: AsyncSession,
    covered,
    prior: ContextCheckpoint | None,
    eligible: int,
    before_tokens: int,
    retained_tokens: int,
) -> ContextCheckpoint:
    history_order = (MessageModel.created_at, MessageModel.id)
    boundary = (await db.execute(
        select(*history_order, MessageModel.metadata_json["run_id"].as_string().label("run_id"))
        .where(*covered).order_by(*(col.desc() for col in history_order)).limit(1)
    )).one()

    privacy = prior.privacy_policy if prior else "public"
    classifications = await db.scalars(
        select(MessageModel.metadata_json["privacy_policy"].as_string()).where(*covered).distinct()
    )
    for classification in classifications:
        classification = classification if classification is not None else "local_only"
        if not isinstance(classification, str) or classification not in PRIVACY_REQUIREMENT_ORDER:
            raise ContextSelectionError("Conversation history has an unsupported privacy classification.")
        privacy = stricter_privacy_requirement(privacy, classification)

    query = select(MessageModel.role, MessageModel.content).where(*covered, MessageModel.content != "")
    excerpts = list(prior.excerpts) if prior else []
    if not prior and eligible > MAX_EXCERPTS:
        first = await db.execute(query.order_by(*history_order).limit(4))
        excerpts.extend(_excerpt(role, text) for role, text in first)
    limit = MAX_EXCERPTS if eligible <= MAX_EXCERPTS else MAX_EXCERPTS - 4
    latest = (await db.execute(query.order_by(*(col.desc() for col in history_order)).limit(limit))).all()
    excerpts.extend(_excerpt(role, text) for role, text in reversed(latest))
    excerpts = [entry for entry in excerpts if entry[1]]
    if len(excerpts) > MAX_EXCERPTS:
        excerpts = excerpts[:4] + excerpts[-(MAX_EXCERPTS - 4):]

    checkpoint = ContextCheckpoint(
        through_id=boundary.id,
        through_created_at=boundary.created_at,
        through_run_id=boundary.run_id,
        compacted_at=utc_now(),
        compacted_messages=(prior.compacted_messages if prior else 0) + eligible,
        excerpts=excerpts,
        privacy_policy=privacy,
        before_estimated_tokens=before_tokens,
        after_estimated_tokens=0,
    )
    # Use fewer excerpts when terse messages leave little room for a summary.
    while len(checkpoint.excerpts) > 1 and _estimate(checkpoint.summary) >= before_tokens - retained_tokens:
        checkpoint.excerpts.pop(len(checkpoint.excerpts) // 2)
    checkpoint.after_estimated_tokens = _estimate(checkpoint.summary) + retained_tokens
    return checkpoint


def _excerpt(role: str, content: str) -> tuple[str, str]:
    text = " ".join(content.split())
    if len(text) > EXCERPT_CHARS:
        half = EXCERPT_CHARS // 2
        text = f"{text[:half].rstrip()} … {text[-half:].lstrip()}"
    return role, text


async def conversation_context(
    db: AsyncSession, session: SessionModel, *, compact: bool = False
) -> ConversationContextStatus:
    checkpoint = checkpoint_for(session)
    in_window = [MessageModel.session_id == session.id]
    if checkpoint:
        in_window.append(after_checkpoint(checkpoint))
    columns = (MessageModel.created_at, MessageModel.id)
    chronological_key = tuple_(*columns)
    order = (MessageModel.created_at.desc(), MessageModel.id.desc())
    # Count against the full transcript, while loading only the bounded model
    # window and a small set of excerpts into the API process.
    recent_user = (await db.execute(
        select(*columns).where(*in_window, MessageModel.role == "user").order_by(*order).offset(RECENT_TURNS - 1).limit(1)
    )).one_or_none()
    boundary = tuple_(literal(recent_user.created_at, MessageModel.created_at.type), recent_user.id) if recent_user else None
    covered = [*in_window, chronological_key < boundary] if boundary is not None else []
    eligible = await db.scalar(select(func.count()).select_from(MessageModel).where(*covered)) if covered else 0
    working = (await db.execute(
        select(MessageModel.content, chronological_key >= boundary if boundary is not None else MessageModel.id.is_not(None))
        .where(*in_window)
        .order_by(*order)
        .limit(WORKING_HISTORY_LIMIT)
    )).all()
    estimated = sum(_estimate(text) for text, _ in working) + (_estimate(checkpoint.summary) if checkpoint else 0)
    active_run = await db.scalar(
        select(RunModel.id).where(RunModel.session_id == session.id, RunModel.status.in_(ACTIVE_RUN_STATUSES)).limit(1)
    )

    availability = "active_run" if active_run else "up_to_date" if checkpoint else "too_short"
    retained_count = len(working)
    if eligible and not active_run:
        kept_in_window = [text for text, keep in working if keep]
        candidate = await _summarize(
            db, covered, checkpoint, eligible, estimated, sum(_estimate(text) for text in kept_in_window)
        )
        if candidate.after_estimated_tokens < candidate.before_estimated_tokens:
            availability = "available"
            if compact:
                checkpoint = candidate
                session.metadata_json = {**(session.metadata_json or {}), METADATA_KEY: checkpoint.model_dump(mode="json")}
                eligible = 0
                estimated = checkpoint.after_estimated_tokens
                retained_count = len(kept_in_window)
                availability = "compacted"
        else:
            availability = "no_savings"

    return ConversationContextStatus(
        availability=availability,
        eligible_messages=eligible,
        retained_messages=retained_count,
        estimated_tokens=estimated,
        compacted_messages=checkpoint.compacted_messages if checkpoint else 0,
        compacted_at=checkpoint.compacted_at if checkpoint else None,
        before_estimated_tokens=checkpoint.before_estimated_tokens if checkpoint else None,
        after_estimated_tokens=checkpoint.after_estimated_tokens if checkpoint else None,
    )
