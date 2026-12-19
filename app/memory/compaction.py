"""Local, extractive compaction of a conversation's working history."""

import json
from datetime import datetime
from typing import Any, Callable, Literal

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


WORKING_COMPACTION_PREFIX = "Earlier working context (compacted):\n"
MAX_WORKING_EXCERPTS = 20


class WorkingCompactionResult(BaseModel):
    compacted: bool
    messages: list[dict[str, Any]]
    deepseek_history: dict[str, str]
    before_estimated_tokens: int
    after_estimated_tokens: int
    compacted_messages: int = 0


def _default_working_token_estimate(messages: list[dict[str, Any]]) -> int:
    total = 0
    for msg in messages:
        content = str(msg.get("content") or "")
        extra = ""
        if msg.get("tool_calls"):
            extra = json.dumps(msg["tool_calls"], ensure_ascii=False)
        total += _estimate(content + extra) + 4
    return total


def _summarize_unit_excerpts(entries: list[tuple[int, dict[str, Any]]]) -> tuple[list[tuple[str, str]], int, int]:
    rows: list[tuple[str, str]] = []
    real_count = 0
    prior_compacted_total = 0
    for _orig_idx, msg in entries:
        role = str(msg.get("role") or "user")
        content = str(msg.get("content") or "")
        if content.startswith(WORKING_COMPACTION_PREFIX):
            try:
                payload = json.loads(content[len(WORKING_COMPACTION_PREFIX):])
                prior_compacted_total += int(payload.get("compacted_messages") or 0)
                for entry in payload.get("excerpts", []):
                    if isinstance(entry, dict) and entry.get("role") and entry.get("text"):
                        rows.append((str(entry["role"]), str(entry["text"])))
                continue
            except (TypeError, ValueError):
                pass
        real_count += 1
        if role == "assistant" and msg.get("tool_calls"):
            tool_names = ", ".join(
                str(tc.get("name") or "tool")
                for tc in msg["tool_calls"]
                if isinstance(tc, dict)
            )
            summary_text = f"Called tools: [{tool_names}]"
            if content.strip():
                summary_text = f"{content.strip()} | {summary_text}"
            rows.append(_excerpt("assistant", summary_text))
        elif role == "tool":
            tool_name = str(msg.get("name") or "tool")
            _, short = _excerpt("tool", content)
            if short:
                rows.append((f"tool:{tool_name}", short))
        elif content.strip():
            rows.append(_excerpt(role, content))
    return rows, real_count, prior_compacted_total


def compact_working_messages(
    messages: list[dict[str, Any]],
    *,
    user_message: str | None = None,
    deepseek_history: dict[str, str] | None = None,
    target_tokens: int | None = None,
    count_tokens: Callable[[list[dict[str, Any]], dict[str, str]], int] | None = None,
    force: bool = False,
) -> WorkingCompactionResult:
    """Non-destructively compact older working messages/tool rounds while preserving pairing."""
    raw_history = dict(deepseek_history or {})

    def measure(cand_msgs: list[dict[str, Any]], cand_hist: dict[str, str]) -> int:
        if count_tokens is not None:
            return count_tokens(cand_msgs, cand_hist)
        return _default_working_token_estimate(cand_msgs)

    before_tokens = measure(messages, raw_history)
    if not messages:
        return WorkingCompactionResult(
            compacted=False,
            messages=[],
            deepseek_history=raw_history,
            before_estimated_tokens=before_tokens,
            after_estimated_tokens=before_tokens,
            compacted_messages=0,
        )

    # Identify active user turn (ignoring prior synthetic compaction summaries).
    current_user_idx: int | None = None
    if user_message is not None:
        for idx in range(len(messages) - 1, -1, -1):
            if (
                messages[idx].get("role") == "user"
                and not str(messages[idx].get("content") or "").startswith(WORKING_COMPACTION_PREFIX)
                and messages[idx].get("content") == user_message
            ):
                current_user_idx = idx
                break
    if current_user_idx is None:
        for idx in range(len(messages) - 1, -1, -1):
            if (
                messages[idx].get("role") == "user"
                and not str(messages[idx].get("content") or "").startswith(WORKING_COMPACTION_PREFIX)
            ):
                current_user_idx = idx
                break

    # Partition messages into atomic units so assistant(tool_calls) <-> tool results never break.
    units: list[tuple[str, list[tuple[int, dict[str, Any]]]]] = []
    idx = 0
    while idx < len(messages):
        msg = messages[idx]
        if msg.get("role") == "assistant" and msg.get("tool_calls"):
            end = idx + 1
            while end < len(messages) and messages[end].get("role") == "tool":
                end += 1
            units.append(("tool_round", [(k, messages[k]) for k in range(idx, end)]))
            idx = end
        else:
            units.append((str(msg.get("role") or "user"), [(idx, msg)]))
            idx += 1

    current_user_unit: int | None = None
    latest_tool_unit: int | None = None
    for u_idx, (kind, entries) in enumerate(units):
        if current_user_idx is not None and any(orig == current_user_idx for orig, _ in entries):
            current_user_unit = u_idx
        if kind == "tool_round":
            latest_tool_unit = u_idx

    prior_units: list[int] = []
    in_run_older_units: list[int] = []
    for u_idx, (kind, entries) in enumerate(units):
        if kind == "system":
            continue
        if current_user_unit is not None and u_idx == current_user_unit:
            continue
        if latest_tool_unit is not None and u_idx >= latest_tool_unit:
            continue
        if current_user_unit is not None and u_idx < current_user_unit:
            prior_units.append(u_idx)
        else:
            in_run_older_units.append(u_idx)

    # Prioritization: drop older prior exchanges (beyond recent 2), then older tool rounds, then remaining prior turns.
    older_prior = prior_units[:-2] if len(prior_units) > 2 else []
    recent_prior = prior_units[-2:] if len(prior_units) > 2 else list(prior_units)
    if force and target_tokens is None:
        removal_plan = older_prior + in_run_older_units
    else:
        removal_plan = older_prior + in_run_older_units + recent_prior

    if not removal_plan:
        return WorkingCompactionResult(
            compacted=False,
            messages=list(messages),
            deepseek_history=raw_history,
            before_estimated_tokens=before_tokens,
            after_estimated_tokens=before_tokens,
            compacted_messages=0,
        )

    def build_candidate(removed_set: set[int], trim_excerpts_to: int | None = None) -> tuple[list[dict[str, Any]], dict[str, str], int, int]:
        excerpts: list[tuple[str, str]] = []
        removed_real_count = 0
        prior_compacted_total = 0
        for u_idx in sorted(removed_set):
            unit_excerpts, real_cnt, prior_cnt = _summarize_unit_excerpts(units[u_idx][1])
            excerpts.extend(unit_excerpts)
            removed_real_count += real_cnt
            prior_compacted_total += prior_cnt

        # Merge any already-present synthetic summary unit immediately adjacent so we don't duplicate summaries.
        for u_idx, (_kind, entries) in enumerate(units):
            if u_idx not in removed_set and len(entries) == 1 and str(entries[0][1].get("content") or "").startswith(WORKING_COMPACTION_PREFIX):
                removed_set = {*removed_set, u_idx}
                unit_excerpts, _, prior_cnt = _summarize_unit_excerpts(entries)
                excerpts = unit_excerpts + excerpts
                prior_compacted_total += prior_cnt

        excerpts = [entry for entry in excerpts if entry[1]]
        if len(excerpts) > MAX_WORKING_EXCERPTS:
            excerpts = excerpts[:4] + excerpts[-(MAX_WORKING_EXCERPTS - 4):]
        if trim_excerpts_to is not None and len(excerpts) > trim_excerpts_to:
            if trim_excerpts_to <= 0:
                excerpts = []
            elif trim_excerpts_to <= 2:
                excerpts = excerpts[-trim_excerpts_to:]
            else:
                head = max(1, trim_excerpts_to // 3)
                excerpts = excerpts[:head] + excerpts[-(trim_excerpts_to - head):]

        removed_pre_user = any(current_user_unit is not None and u_idx < current_user_unit for u_idx in removed_set)
        summary_insert_unit: int | None = None
        if removed_pre_user:
            summary_insert_unit = current_user_unit
        elif current_user_unit is not None:
            summary_insert_unit = min(len(units), current_user_unit + 1)
        else:
            summary_insert_unit = min(removed_set)

        summary_msg: dict[str, Any] = {
            "role": "user",
            "content": WORKING_COMPACTION_PREFIX + json.dumps({
                "compacted_messages": prior_compacted_total + removed_real_count,
                "excerpts": [{"role": r, "text": t} for r, t in excerpts],
            }, ensure_ascii=False),
        }

        new_msgs: list[dict[str, Any]] = []
        new_hist: dict[str, str] = {}
        inserted = False
        for u_idx, (_kind, entries) in enumerate(units):
            if not inserted and u_idx == summary_insert_unit:
                new_msgs.append(summary_msg)
                inserted = True
            if u_idx in removed_set:
                continue
            for orig_idx, msg in entries:
                if str(orig_idx) in raw_history:
                    new_hist[str(len(new_msgs))] = raw_history[str(orig_idx)]
                new_msgs.append(msg)
        if not inserted:
            new_msgs.append(summary_msg)

        return new_msgs, new_hist, removed_real_count, len(excerpts)

    removed: set[int] = set()
    best_msgs: list[dict[str, Any]] = list(messages)
    best_hist: dict[str, str] = dict(raw_history)
    best_tokens = before_tokens
    best_compacted_count = 0

    for u_idx in removal_plan:
        if not force and target_tokens is not None and best_tokens <= target_tokens and removed:
            break
        removed.add(u_idx)
        cand_msgs, cand_hist, real_count, excerpt_count = build_candidate(removed)
        cand_tokens = measure(cand_msgs, cand_hist)
        while target_tokens is not None and cand_tokens > target_tokens and excerpt_count > 1:
            excerpt_count = max(1, excerpt_count // 2)
            cand_msgs, cand_hist, real_count, _ = build_candidate(removed, trim_excerpts_to=excerpt_count)
            cand_tokens = measure(cand_msgs, cand_hist)
            if excerpt_count == 1:
                break
        if cand_tokens < best_tokens and real_count > 0:
            best_msgs = cand_msgs
            best_hist = cand_hist
            best_tokens = cand_tokens
            best_compacted_count = real_count

    if best_tokens >= before_tokens or best_compacted_count <= 0:
        return WorkingCompactionResult(
            compacted=False,
            messages=list(messages),
            deepseek_history=raw_history,
            before_estimated_tokens=before_tokens,
            after_estimated_tokens=before_tokens,
            compacted_messages=0,
        )

    return WorkingCompactionResult(
        compacted=True,
        messages=best_msgs,
        deepseek_history=best_hist,
        before_estimated_tokens=before_tokens,
        after_estimated_tokens=best_tokens,
        compacted_messages=best_compacted_count,
    )
