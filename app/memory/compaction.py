"""2-Tier Hybrid Context Compaction (Tool Micro-Compaction + Privacy-Aware Structured Summary)."""

from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime
from typing import Any, Awaitable, Callable, Literal

from pydantic import BaseModel
from sqlalchemy import and_, func, literal, or_, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import ContextSelectionError
from app.db.models import MessageModel, RunModel, RunStatus, SessionModel, utc_now
from app.memory.context_compiler import PRIVACY_REQUIREMENT_ORDER, stricter_privacy_requirement
from app.memory.log_folding import fold_large_text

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

# Tier-1 Micro-Compaction constants
MICRO_COMPACT_THRESHOLD_RATIO = 0.45
MICRO_COMPACT_RECENT_TOOL_ROUNDS = 2
MICRO_COMPACT_MIN_TOOL_CHARS = 1_800
MICRO_COMPACT_EXCERPT_CHARS = 300
MICRO_COMPACT_STUB_MARKER = "[Tool output micro-compacted]"

# Tier-2 Hybrid Compaction constants
AUTO_COMPACT_THRESHOLD_RATIO = 0.80
AUTO_COMPACT_TARGET_RATIO = 0.55
COMPACTION_LLM_MAX_TOKENS = 2048
COMPACTION_LLM_TIMEOUT_SECONDS = 25.0
WORKING_COMPACTION_PREFIX = "Earlier working context (compacted):\n"
WORKING_STRUCTURED_COMPACTION_PREFIX = "Earlier working context (structured summary):\n"
MAX_WORKING_EXCERPTS = 20

CompactionStrategy = Literal["llm_structured", "extractive", "micro_tool_prune"]

STRUCTURED_COMPACTION_SYSTEM_PROMPT = """You are compacting an older portion of a working AI conversation so execution can continue accurately within budget.
Summarize ONLY facts, identifiers, decisions, and outcomes explicitly present in the provided history. Do NOT invent URLs, paths, metrics, or results.
Keep the output concise and high-signal under 2048 tokens using this exact 5-section structure:

1. **Goal & Constraints**
2. **Verified Findings & Sources** (preserve exact URLs, file paths, artifact IDs, and key metrics)
3. **Decisions Made & Approaches Ruled Out**
4. **Files & Artifacts Created/Modified**
5. **Open Questions & Immediate Next Steps**"""

_URL_RE = re.compile(r"https?://[^\s\"'<>)\]}`]+")
_OFFLOADED_PATH_RE = re.compile(r"(?:Full output saved to:\s*|\"offloaded_path\"\s*:\s*\")([^\s\"'\)]+\.log)")
_IDENTIFIER_KEY_LABELS: tuple[tuple[str, str], ...] = (
    ("url", "url"),
    ("source_url", "url"),
    ("path", "path"),
    ("file_path", "path"),
    ("relative_path", "path"),
    ("target_path", "path"),
    ("offloaded_path", "offloaded_path"),
    ("artifact_id", "artifact_id"),
    ("object_id", "object_id"),
    ("source_id", "source_id"),
    ("title", "title"),
    ("source_title", "title"),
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
    strategy: CompactionStrategy = "extractive"
    structured_summary: str | None = None

    @property
    def summary(self) -> str:
        if self.strategy == "llm_structured" and self.structured_summary and self.structured_summary.strip():
            return (
                f"Earlier conversation summary ({self.compacted_messages} messages compacted):\n"
                f"{self.structured_summary.strip()}"
            )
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
    strategy: CompactionStrategy = "extractive"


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


def _is_synthetic_compaction_content(content: str) -> bool:
    return content.startswith((
        WORKING_COMPACTION_PREFIX,
        WORKING_STRUCTURED_COMPACTION_PREFIX,
        "Earlier conversation excerpts (quoted history):\n",
        "Earlier conversation summary (",
    ))


def is_llm_compaction_allowed(
    *,
    privacy_policy: str | None,
    local_only: bool = False,
    provider_name: str | None,
    provider_privacy_status: str | None,
) -> bool:
    """Enforce privacy boundaries before sending any history for compaction summarization."""
    if not provider_name or provider_name == "mock":
        return False
    is_local_provider = provider_privacy_status in {"local", "airgap"}
    restricted_privacy = local_only or (privacy_policy in {"local_only", "confidential"})
    if restricted_privacy:
        return is_local_provider
    return True


def _truncate_text_bounds(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    head = max_chars // 2
    tail = max(256, max_chars - head - 80)
    omitted = len(text) - head - tail
    return f"{text[:head].rstrip()}\n\n... [{omitted:,} middle characters omitted for summarization budget] ...\n\n{text[-tail:].lstrip()}"


def _format_messages_for_summary(entries: list[dict[str, Any]], max_chars: int | None = None) -> str:
    lines: list[str] = []
    for msg in entries:
        role = str(msg.get("role") or "user")
        content = str(msg.get("content") or "").strip()
        if role == "tool":
            tool_name = str(msg.get("name") or "tool")
            lines.append(f"[tool:{tool_name}] {content}" if content else f"[tool:{tool_name}] (empty)")
        elif role == "assistant" and msg.get("tool_calls"):
            calls = ", ".join(
                f"{tc.get('name') or 'tool'}({json.dumps(tc.get('arguments') or {}, ensure_ascii=False)[:160]})"
                for tc in msg["tool_calls"]
                if isinstance(tc, dict)
            )
            prefix = f"[assistant] {content}\n" if content else "[assistant] "
            lines.append(f"{prefix}tool_calls: {calls}")
        elif content:
            lines.append(f"[{role}] {content}")
    rendered = "\n\n".join(lines).strip()
    if max_chars is not None and len(rendered) > max_chars:
        rendered = _truncate_text_bounds(rendered, max_chars)
    return rendered


async def generate_structured_compaction_summary(
    messages_text: str,
    *,
    router: Any,
    provider_name: str,
    model_name: str | None,
    provider_privacy_status: str | None = None,
    privacy_policy: str | None = None,
    local_only: bool = False,
    routing_context: Any | None = None,
    context_window: int | None = None,
    timeout_seconds: float = COMPACTION_LLM_TIMEOUT_SECONDS,
) -> str | None:
    """Call an eligible model with a tool-free structured compaction prompt, failing closed to None."""
    if not messages_text.strip():
        return None
    if not is_llm_compaction_allowed(
        privacy_policy=privacy_policy,
        local_only=local_only,
        provider_name=provider_name,
        provider_privacy_status=provider_privacy_status,
    ):
        return None

    from app.models.base import ChatMessage, ModelRequest, ModelRole

    if context_window is not None:
        max_prompt_tokens = max(1_024, context_window - COMPACTION_LLM_MAX_TOKENS - 1_200)
        max_input_chars = max_prompt_tokens * 3
    else:
        max_input_chars = 64_000
    bounded_text = _truncate_text_bounds(messages_text, max_input_chars)

    req_ctx = routing_context
    if req_ctx is not None:
        req_ctx = req_ctx.model_copy(update={
            "requires_tools": False,
            "require_verified_tools": False,
            "requires_structured_output": False,
            "requires_vision": False,
        })

    request = ModelRequest(
        messages=[
            ChatMessage(role=ModelRole.SYSTEM, content=STRUCTURED_COMPACTION_SYSTEM_PROMPT),
            ChatMessage(
                role=ModelRole.USER,
                content=f"Summarize this earlier conversation segment:\n\n{bounded_text}",
            ),
        ],
        tools=None,
        temperature=0.0,
        max_tokens=COMPACTION_LLM_MAX_TOKENS,
        routing_context=req_ctx,
        selected_model=model_name,
        selected_reasoning="instant",
    )
    try:
        response = await asyncio.wait_for(
            router.route(request, provider_name=provider_name, routing_context=req_ctx),
            timeout=timeout_seconds,
        )
    except Exception:
        return None

    content = (response.content or "").strip() if response is not None else ""
    if not content or getattr(response, "finish_reason", None) == "error":
        return None
    return content


async def _resolve_covered_privacy(db: AsyncSession, covered: list[Any], prior: ContextCheckpoint | None) -> str:
    privacy = prior.privacy_policy if prior else "public"
    classifications = await db.scalars(
        select(MessageModel.metadata_json["privacy_policy"].as_string()).where(*covered).distinct()
    )
    for classification in classifications:
        classification = classification if classification is not None else "local_only"
        if not isinstance(classification, str) or classification not in PRIVACY_REQUIREMENT_ORDER:
            raise ContextSelectionError("Conversation history has an unsupported privacy classification.")
        privacy = stricter_privacy_requirement(privacy, classification)
    return privacy


async def _summarize_extractive(
    db: AsyncSession,
    covered: list[Any],
    prior: ContextCheckpoint | None,
    eligible: int,
    before_tokens: int,
    retained_tokens: int,
    privacy: str,
) -> ContextCheckpoint:
    history_order = (MessageModel.created_at, MessageModel.id)
    boundary = (await db.execute(
        select(*history_order, MessageModel.metadata_json["run_id"].as_string().label("run_id"))
        .where(*covered).order_by(*(col.desc() for col in history_order)).limit(1)
    )).one()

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
        strategy="extractive",
        structured_summary=None,
    )
    # Use fewer excerpts when terse messages leave little room for a summary.
    while len(checkpoint.excerpts) > 1 and _estimate(checkpoint.summary) >= before_tokens - retained_tokens:
        checkpoint.excerpts.pop(len(checkpoint.excerpts) // 2)
    checkpoint.after_estimated_tokens = _estimate(checkpoint.summary) + retained_tokens
    return checkpoint


async def _resolve_session_compaction_route(
    db: AsyncSession,
    session: SessionModel,
    covered_privacy: str,
    *,
    router: Any | None = None,
) -> tuple[Any, str, str | None, str | None, int | None, Any, str] | None:
    """Resolve an eligible (router, provider, model, provider_privacy, window, ctx, privacy) or None."""
    from app.models.base import FallbackPolicy, PrivacyPolicy, RoutingContext
    from app.models.router import model_router
    from app.models.routing_resolver import resolve_routing_profile

    active_router = router or model_router
    effective_privacy = covered_privacy
    fallback_policy = FallbackPolicy.CLOUD_ALLOWED
    explicit_override: str | None = None

    try:
        profile, _scope = await resolve_routing_profile(
            db, session_id=session.id, project_name=session.project_name
        )
        if profile is not None:
            profile_privacy = getattr(profile.privacy_policy, "value", profile.privacy_policy)
            if isinstance(profile_privacy, str) and profile_privacy in PRIVACY_REQUIREMENT_ORDER:
                effective_privacy = stricter_privacy_requirement(effective_privacy, profile_privacy)
            if profile.fallback_policy is not None:
                fallback_policy = profile.fallback_policy
            if profile.explicit_model_override:
                explicit_override = profile.explicit_model_override
    except Exception:
        pass

    local_only = effective_privacy in {"local_only", "confidential"} or fallback_policy == FallbackPolicy.LOCAL_ONLY
    if fallback_policy == FallbackPolicy.ASK_BEFORE_CLOUD and not explicit_override:
        fallback_policy = FallbackPolicy.LOCAL_ONLY

    try:
        privacy_enum = PrivacyPolicy(effective_privacy)
    except ValueError:
        privacy_enum = PrivacyPolicy.LOCAL_ONLY
        local_only = True

    routing_ctx = RoutingContext(
        privacy_requirement=privacy_enum,
        fallback_policy=fallback_policy,
        explicit_model_override=explicit_override,
        session_id=session.id,
        requires_tools=False,
        require_cloud_confirmation=False,
    )
    try:
        provider, selection = active_router.select_model_for_task(routing_ctx)
    except Exception:
        return None

    provider_meta = active_router.get_provider_metadata(selection.provider_name)
    provider_privacy = provider_meta.privacy_status if provider_meta else None
    if not is_llm_compaction_allowed(
        privacy_policy=effective_privacy,
        local_only=local_only,
        provider_name=getattr(provider, "name", selection.provider_name),
        provider_privacy_status=provider_privacy,
    ):
        return None
    if fallback_policy == FallbackPolicy.ASK_BEFORE_CLOUD and provider_privacy not in {"local", "airgap"}:
        # Check explicit profile allowance before silent cloud use during background compaction
        return None
    return (
        active_router,
        selection.provider_name,
        selection.model_name,
        provider_privacy,
        selection.context_window,
        routing_ctx,
        effective_privacy,
    )


async def _summarize(
    db: AsyncSession,
    covered: list[Any],
    prior: ContextCheckpoint | None,
    eligible: int,
    before_tokens: int,
    retained_tokens: int,
    *,
    session: SessionModel | None = None,
    attempt_llm: bool = False,
    router: Any | None = None,
) -> ContextCheckpoint:
    privacy = await _resolve_covered_privacy(db, covered, prior)
    extractive = await _summarize_extractive(
        db, covered, prior, eligible, before_tokens, retained_tokens, privacy
    )
    if not attempt_llm or session is None:
        return extractive

    route = await _resolve_session_compaction_route(db, session, privacy, router=router)
    if route is None:
        return extractive

    active_router, provider_name, model_name, provider_privacy, context_window, routing_ctx, effective_privacy = route
    history_order = (MessageModel.created_at, MessageModel.id)
    rows = (await db.execute(
        select(MessageModel.role, MessageModel.content)
        .where(*covered, MessageModel.content != "")
        .order_by(*history_order)
    )).all()
    entries: list[dict[str, Any]] = []
    if prior is not None:
        entries.append({"role": "assistant", "content": prior.summary})
    entries.extend({"role": role, "content": text} for role, text in rows)
    transcript = _format_messages_for_summary(entries)
    structured_text = await generate_structured_compaction_summary(
        transcript,
        router=active_router,
        provider_name=provider_name,
        model_name=model_name,
        provider_privacy_status=provider_privacy,
        privacy_policy=effective_privacy,
        local_only=effective_privacy in {"local_only", "confidential"},
        routing_context=routing_ctx,
        context_window=context_window,
    )
    if not structured_text:
        return extractive

    candidate = ContextCheckpoint(
        through_id=extractive.through_id,
        through_created_at=extractive.through_created_at,
        through_run_id=extractive.through_run_id,
        compacted_at=utc_now(),
        compacted_messages=extractive.compacted_messages,
        excerpts=[],
        privacy_policy=privacy,
        before_estimated_tokens=before_tokens,
        after_estimated_tokens=0,
        strategy="llm_structured",
        structured_summary=structured_text,
    )
    candidate.after_estimated_tokens = _estimate(candidate.summary) + retained_tokens
    if candidate.after_estimated_tokens >= before_tokens:
        return extractive
    return candidate


def _excerpt(role: str, content: str) -> tuple[str, str]:
    text = " ".join(content.split())
    if len(text) > EXCERPT_CHARS:
        half = EXCERPT_CHARS // 2
        text = f"{text[:half].rstrip()} … {text[-half:].lstrip()}"
    return role, text


async def conversation_context(
    db: AsyncSession, session: SessionModel, *, compact: bool = False, router: Any | None = None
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
            db,
            covered,
            checkpoint,
            eligible,
            estimated,
            sum(_estimate(text) for text in kept_in_window),
            session=session,
            attempt_llm=compact,
            router=router,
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
        strategy=checkpoint.strategy if checkpoint else "extractive",
    )


class WorkingCompactionResult(BaseModel):
    compacted: bool
    messages: list[dict[str, Any]]
    deepseek_history: dict[str, str]
    before_estimated_tokens: int
    after_estimated_tokens: int
    compacted_messages: int = 0
    strategy: CompactionStrategy = "extractive"


def _default_working_token_estimate(messages: list[dict[str, Any]]) -> int:
    total = 0
    for msg in messages:
        content = str(msg.get("content") or "")
        extra = ""
        if msg.get("tool_calls"):
            extra = json.dumps(msg["tool_calls"], ensure_ascii=False)
        total += _estimate(content + extra) + 4
    return total


def _partition_working_units(
    messages: list[dict[str, Any]],
) -> list[tuple[str, list[tuple[int, dict[str, Any]]]]]:
    """Partition working messages into atomic units so assistant(tool_calls) <-> tool results stay paired."""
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
    return units


def _extract_tool_identifiers(
    arguments: dict[str, Any] | None,
    content: str,
) -> list[str]:
    """Extract concise provenance identifiers (URL, path, artifact_id, title) from arguments & content."""
    found: list[tuple[str, str]] = []
    seen_values: set[str] = set()

    def push(label: str, raw: Any) -> None:
        if not isinstance(raw, str):
            return
        value = " ".join(raw.split()).strip()
        if not value or value in seen_values:
            return
        seen_values.add(value)
        found.append((label, value[:160]))

    def scan_mapping(mapping: Any, depth: int = 0) -> None:
        if not isinstance(mapping, dict) or depth > 2:
            return
        for key, label in _IDENTIFIER_KEY_LABELS:
            if key in mapping:
                push(label, mapping[key])
        for nested_key in ("output", "data", "result", "metadata"):
            nested = mapping.get(nested_key)
            if isinstance(nested, dict):
                scan_mapping(nested, depth + 1)

    if isinstance(arguments, dict):
        scan_mapping(arguments)

    stripped = content.strip()
    if stripped.startswith("{") and len(stripped) <= 250_000:
        try:
            parsed = json.loads(stripped)
            if isinstance(parsed, dict):
                scan_mapping(parsed)
        except (TypeError, ValueError):
            pass

    if not any(label == "url" for label, _ in found):
        for url in _URL_RE.findall(content[:4_000])[:2]:
            push("url", url)

    return [f"{label}={value}" for label, value in found[:6]]


def _extract_offloaded_path(content: str) -> str | None:
    match = _OFFLOADED_PATH_RE.search(content[:4_000]) or _OFFLOADED_PATH_RE.search(content[-2_000:])
    return match.group(1) if match else None


def _build_micro_compacted_stub(
    *,
    tool_name: str,
    tool_call_id: str | None,
    arguments: dict[str, Any] | None,
    content: str,
) -> str:
    orig_chars = len(content)
    orig_tokens = _estimate(content)
    identifiers = _extract_tool_identifiers(arguments, content)
    offloaded_path = _extract_offloaded_path(content)

    # Size signal budget defensively so medium (~2k-3k char) outputs still shrink meaningfully.
    max_fold_budget = max(400, min(1_800, orig_chars // 2))
    folded = fold_large_text(
        content,
        head_chars=220,
        tail_chars=min(450, max(200, orig_chars // 5)),
        signal_budget_chars=max_fold_budget,
    )

    lines = [
        MICRO_COMPACT_STUB_MARKER,
        f"tool: {tool_name} | tool_call_id: {tool_call_id}" if tool_call_id else f"tool: {tool_name}",
        f"original_size: {orig_chars:,} chars (~{orig_tokens:,} tokens, {folded.total_lines:,} lines)",
    ]
    if identifiers:
        lines.append("identifiers: " + "; ".join(identifiers))
    if offloaded_path:
        lines.append(f"offloaded_path: {offloaded_path}")
    lines.append(folded.text if folded.text else "excerpt: (empty)")
    lines.append("note: Raw tool output was micro-compacted; re-fetch or re-read if full details are needed.")
    stub = "\n".join(lines)
    if len(stub) >= orig_chars:
        # Tight fallback for borderline ~1.8k-2.2k char outputs so stub strictly reduces size.
        tight_folded = fold_large_text(
            content,
            head_chars=160,
            tail_chars=220,
            signal_budget_chars=max(200, min(700, orig_chars // 3)),
            max_signal_groups=8,
        )
        tight_lines = lines[:3]
        if identifiers:
            tight_lines.append("identifiers: " + "; ".join(identifiers))
        if offloaded_path:
            tight_lines.append(f"offloaded_path: {offloaded_path}")
        tight_lines.append(tight_folded.text if tight_folded.text else "excerpt: (empty)")
        tight_lines.append("note: Raw tool output was micro-compacted; re-fetch or re-read if full details are needed.")
        stub = "\n".join(tight_lines)
    return stub


def micro_compact_tool_outputs(
    messages: list[dict[str, Any]],
    *,
    deepseek_history: dict[str, str] | None = None,
    recent_rounds_to_keep: int = MICRO_COMPACT_RECENT_TOOL_ROUNDS,
    min_tool_chars: int = MICRO_COMPACT_MIN_TOOL_CHARS,
    min_savings_tokens: int = 0,
    force: bool = False,
    count_tokens: Callable[[list[dict[str, Any]], dict[str, str]], int] | None = None,
) -> WorkingCompactionResult:
    """Tier-1: prune stale large tool outputs older than the latest N tool rounds without breaking pairing."""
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
            strategy="micro_tool_prune",
        )

    units = _partition_working_units(messages)
    tool_round_indices = [u_idx for u_idx, (kind, _entries) in enumerate(units) if kind == "tool_round"]
    if len(tool_round_indices) <= recent_rounds_to_keep:
        return WorkingCompactionResult(
            compacted=False,
            messages=list(messages),
            deepseek_history=raw_history,
            before_estimated_tokens=before_tokens,
            after_estimated_tokens=before_tokens,
            compacted_messages=0,
            strategy="micro_tool_prune",
        )

    older_round_units = set(tool_round_indices[:-recent_rounds_to_keep] if recent_rounds_to_keep > 0 else tool_round_indices)
    cand_msgs = list(messages)
    compacted_count = 0

    for u_idx in older_round_units:
        entries = units[u_idx][1]
        assistant_msg = entries[0][1]
        args_by_call_id: dict[str, dict[str, Any]] = {}
        for tc in assistant_msg.get("tool_calls") or []:
            if isinstance(tc, dict) and isinstance(tc.get("id"), str) and isinstance(tc.get("arguments"), dict):
                args_by_call_id[tc["id"]] = tc["arguments"]

        for orig_idx, msg in entries[1:]:
            if msg.get("role") != "tool":
                continue
            content = str(msg.get("content") or "")
            if content.startswith(MICRO_COMPACT_STUB_MARKER) or len(content) <= min_tool_chars:
                continue
            call_id = msg.get("tool_call_id")
            stub = _build_micro_compacted_stub(
                tool_name=str(msg.get("name") or "tool"),
                tool_call_id=str(call_id) if call_id else None,
                arguments=args_by_call_id.get(str(call_id)) if call_id else None,
                content=content,
            )
            if len(stub) < len(content):
                cand_msgs[orig_idx] = {**msg, "content": stub}
                compacted_count += 1

    if compacted_count == 0:
        return WorkingCompactionResult(
            compacted=False,
            messages=list(messages),
            deepseek_history=raw_history,
            before_estimated_tokens=before_tokens,
            after_estimated_tokens=before_tokens,
            compacted_messages=0,
            strategy="micro_tool_prune",
        )

    after_tokens = measure(cand_msgs, raw_history)
    saved_tokens = before_tokens - after_tokens
    if saved_tokens <= 0 or (not force and min_savings_tokens > 0 and saved_tokens < min_savings_tokens):
        return WorkingCompactionResult(
            compacted=False,
            messages=list(messages),
            deepseek_history=raw_history,
            before_estimated_tokens=before_tokens,
            after_estimated_tokens=before_tokens,
            compacted_messages=0,
            strategy="micro_tool_prune",
        )

    return WorkingCompactionResult(
        compacted=True,
        messages=cand_msgs,
        deepseek_history=raw_history,
        before_estimated_tokens=before_tokens,
        after_estimated_tokens=after_tokens,
        compacted_messages=compacted_count,
        strategy="micro_tool_prune",
    )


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
        if content.startswith(WORKING_STRUCTURED_COMPACTION_PREFIX):
            _, text = _excerpt("summary", content[len(WORKING_STRUCTURED_COMPACTION_PREFIX):])
            if text:
                rows.append(("summary", text))
            continue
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


def _assemble_compacted_messages(
    *,
    units: list[tuple[str, list[tuple[int, dict[str, Any]]]]],
    removed_set: set[int],
    current_user_unit: int | None,
    raw_history: dict[str, str],
    summary_content: str,
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    removed_pre_user = any(current_user_unit is not None and u_idx < current_user_unit for u_idx in removed_set)
    if removed_pre_user:
        summary_insert_unit = current_user_unit
    elif current_user_unit is not None:
        summary_insert_unit = min(len(units), current_user_unit + 1)
    else:
        summary_insert_unit = min(removed_set)

    summary_msg: dict[str, Any] = {"role": "user", "content": summary_content}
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
    return new_msgs, new_hist


def _plan_working_compaction(
    messages: list[dict[str, Any]],
    *,
    user_message: str | None = None,
    deepseek_history: dict[str, str] | None = None,
    target_tokens: int | None = None,
    count_tokens: Callable[[list[dict[str, Any]], dict[str, str]], int] | None = None,
    force: bool = False,
) -> tuple[WorkingCompactionResult, list[tuple[str, list[tuple[int, dict[str, Any]]]]], set[int], int | None, int]:
    """Compute greedy unit removal plan and extractive compaction candidate."""
    raw_history = dict(deepseek_history or {})

    def measure(cand_msgs: list[dict[str, Any]], cand_hist: dict[str, str]) -> int:
        if count_tokens is not None:
            return count_tokens(cand_msgs, cand_hist)
        return _default_working_token_estimate(cand_msgs)

    before_tokens = measure(messages, raw_history)
    if not messages:
        return (
            WorkingCompactionResult(
                compacted=False,
                messages=[],
                deepseek_history=raw_history,
                before_estimated_tokens=before_tokens,
                after_estimated_tokens=before_tokens,
                compacted_messages=0,
                strategy="extractive",
            ),
            [],
            set(),
            None,
            0,
        )

    current_user_idx: int | None = None
    if user_message is not None:
        for idx in range(len(messages) - 1, -1, -1):
            content = str(messages[idx].get("content") or "")
            if messages[idx].get("role") == "user" and not _is_synthetic_compaction_content(content) and content == user_message:
                current_user_idx = idx
                break
    if current_user_idx is None:
        for idx in range(len(messages) - 1, -1, -1):
            content = str(messages[idx].get("content") or "")
            if messages[idx].get("role") == "user" and not _is_synthetic_compaction_content(content):
                current_user_idx = idx
                break

    units = _partition_working_units(messages)
    current_user_unit: int | None = None
    latest_tool_unit: int | None = None
    for u_idx, (kind, entries) in enumerate(units):
        if current_user_idx is not None and any(orig == current_user_idx for orig, _ in entries):
            current_user_unit = u_idx
        if kind == "tool_round":
            latest_tool_unit = u_idx

    prior_units: list[int] = []
    in_run_older_units: list[int] = []
    for u_idx, (kind, _entries) in enumerate(units):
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

    older_prior = prior_units[:-2] if len(prior_units) > 2 else []
    recent_prior = prior_units[-2:] if len(prior_units) > 2 else list(prior_units)
    removal_plan = (older_prior + in_run_older_units) if (force and target_tokens is None) else (older_prior + in_run_older_units + recent_prior)

    if not removal_plan:
        return (
            WorkingCompactionResult(
                compacted=False,
                messages=list(messages),
                deepseek_history=raw_history,
                before_estimated_tokens=before_tokens,
                after_estimated_tokens=before_tokens,
                compacted_messages=0,
                strategy="extractive",
            ),
            units,
            set(),
            current_user_unit,
            0,
        )

    def build_extractive(removed_set: set[int], trim_excerpts_to: int | None = None) -> tuple[list[dict[str, Any]], dict[str, str], int, int, set[int]]:
        effective_removed = set(removed_set)
        excerpts: list[tuple[str, str]] = []
        removed_real_count = 0
        prior_compacted_total = 0
        for u_idx in sorted(effective_removed):
            unit_excerpts, real_cnt, prior_cnt = _summarize_unit_excerpts(units[u_idx][1])
            excerpts.extend(unit_excerpts)
            removed_real_count += real_cnt
            prior_compacted_total += prior_cnt

        for u_idx, (_kind, entries) in enumerate(units):
            if u_idx not in effective_removed and len(entries) == 1 and _is_synthetic_compaction_content(str(entries[0][1].get("content") or "")):
                effective_removed.add(u_idx)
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

        summary_content = WORKING_COMPACTION_PREFIX + json.dumps({
            "compacted_messages": prior_compacted_total + removed_real_count,
            "excerpts": [{"role": r, "text": t} for r, t in excerpts],
        }, ensure_ascii=False)
        new_msgs, new_hist = _assemble_compacted_messages(
            units=units,
            removed_set=effective_removed,
            current_user_unit=current_user_unit,
            raw_history=raw_history,
            summary_content=summary_content,
        )
        return new_msgs, new_hist, removed_real_count, len(excerpts), effective_removed

    removed: set[int] = set()
    best_msgs: list[dict[str, Any]] = list(messages)
    best_hist: dict[str, str] = dict(raw_history)
    best_tokens = before_tokens
    best_compacted_count = 0
    best_removed: set[int] = set()

    for u_idx in removal_plan:
        if not force and target_tokens is not None and best_tokens <= target_tokens and removed:
            break
        removed.add(u_idx)
        cand_msgs, cand_hist, real_count, excerpt_count, effective_removed = build_extractive(removed)
        cand_tokens = measure(cand_msgs, cand_hist)
        while target_tokens is not None and cand_tokens > target_tokens and excerpt_count > 1:
            excerpt_count = max(1, excerpt_count // 2)
            cand_msgs, cand_hist, real_count, _, effective_removed = build_extractive(removed, trim_excerpts_to=excerpt_count)
            cand_tokens = measure(cand_msgs, cand_hist)
            if excerpt_count == 1:
                break
        if cand_tokens < best_tokens and real_count > 0:
            best_msgs = cand_msgs
            best_hist = cand_hist
            best_tokens = cand_tokens
            best_compacted_count = real_count
            best_removed = effective_removed

    if best_tokens >= before_tokens or best_compacted_count <= 0:
        return (
            WorkingCompactionResult(
                compacted=False,
                messages=list(messages),
                deepseek_history=raw_history,
                before_estimated_tokens=before_tokens,
                after_estimated_tokens=before_tokens,
                compacted_messages=0,
                strategy="extractive",
            ),
            units,
            set(),
            current_user_unit,
            0,
        )

    return (
        WorkingCompactionResult(
            compacted=True,
            messages=best_msgs,
            deepseek_history=best_hist,
            before_estimated_tokens=before_tokens,
            after_estimated_tokens=best_tokens,
            compacted_messages=best_compacted_count,
            strategy="extractive",
        ),
        units,
        best_removed,
        current_user_unit,
        best_compacted_count,
    )


def compact_working_messages(
    messages: list[dict[str, Any]],
    *,
    user_message: str | None = None,
    deepseek_history: dict[str, str] | None = None,
    target_tokens: int | None = None,
    count_tokens: Callable[[list[dict[str, Any]], dict[str, str]], int] | None = None,
    force: bool = False,
) -> WorkingCompactionResult:
    """Non-destructively compact older working messages/tool rounds locally while preserving pairing."""
    extractive, _, _, _, _ = _plan_working_compaction(
        messages,
        user_message=user_message,
        deepseek_history=deepseek_history,
        target_tokens=target_tokens,
        count_tokens=count_tokens,
        force=force,
    )
    return extractive


async def compact_working_messages_hybrid(
    messages: list[dict[str, Any]],
    *,
    user_message: str | None = None,
    deepseek_history: dict[str, str] | None = None,
    target_tokens: int | None = None,
    count_tokens: Callable[[list[dict[str, Any]], dict[str, str]], int] | None = None,
    force: bool = False,
    llm_summarizer: Callable[[list[dict[str, Any]]], Awaitable[str | None]] | None = None,
) -> WorkingCompactionResult:
    """Tier-2 hybrid compaction: use structured LLM summary when eligible and token-saving, else extractive."""
    extractive, units, removed_set, current_user_unit, removed_real_count = _plan_working_compaction(
        messages,
        user_message=user_message,
        deepseek_history=deepseek_history,
        target_tokens=target_tokens,
        count_tokens=count_tokens,
        force=force,
    )
    if not extractive.compacted or not removed_set or llm_summarizer is None:
        return extractive

    raw_history = dict(deepseek_history or {})

    def measure(cand_msgs: list[dict[str, Any]], cand_hist: dict[str, str]) -> int:
        if count_tokens is not None:
            return count_tokens(cand_msgs, cand_hist)
        return _default_working_token_estimate(cand_msgs)

    removed_entries: list[dict[str, Any]] = []
    for u_idx in sorted(removed_set):
        for _orig_idx, msg in units[u_idx][1]:
            removed_entries.append(msg)

    try:
        structured_text = await asyncio.wait_for(
            llm_summarizer(removed_entries),
            timeout=COMPACTION_LLM_TIMEOUT_SECONDS,
        )
    except Exception:
        return extractive

    if not structured_text or not structured_text.strip():
        return extractive

    summary_content = WORKING_STRUCTURED_COMPACTION_PREFIX + structured_text.strip()
    cand_msgs, cand_hist = _assemble_compacted_messages(
        units=units,
        removed_set=removed_set,
        current_user_unit=current_user_unit,
        raw_history=raw_history,
        summary_content=summary_content,
    )
    after_tokens = measure(cand_msgs, cand_hist)
    before_tokens = extractive.before_estimated_tokens
    if after_tokens >= before_tokens:
        return extractive
    if target_tokens is not None and after_tokens > target_tokens and extractive.after_estimated_tokens <= target_tokens:
        return extractive

    return WorkingCompactionResult(
        compacted=True,
        messages=cand_msgs,
        deepseek_history=cand_hist,
        before_estimated_tokens=before_tokens,
        after_estimated_tokens=after_tokens,
        compacted_messages=removed_real_count,
        strategy="llm_structured",
    )
