"""Unit tests for 2-tier hybrid context compaction (micro-compaction + structured summary)."""

from __future__ import annotations

import asyncio
import json

import pytest

from app.db.models import SessionModel
from app.memory.compaction import (
    MICRO_COMPACT_STUB_MARKER,
    ContextCheckpoint,
    checkpoint_for,
    compact_working_messages_hybrid,
    generate_structured_compaction_summary,
    is_llm_compaction_allowed,
    micro_compact_tool_outputs,
)
from app.models.base import ModelResponse, PrivacyPolicy, RoutingContext
from app.models.routing_policy import ProviderMetadata
from app.observability.payloads import sanitize_trace_payload


def _make_tool_round(idx: int, *, name: str = "web_fetch", body: str = "payload ", chars: int = 2400) -> list[dict]:
    call_id = f"call-{idx}"
    args = {"url": f"https://example.com/doc-{idx}", "path": f"docs/file_{idx}.md"}
    if body == "json":
        raw_content = json.dumps({
            "artifact_id": f"art-{idx:03d}",
            "title": f"Document {idx}",
            "url": f"https://example.com/doc-{idx}",
            "text": "detailed finding " * 200,
        })
    else:
        raw_content = f"Result {idx}: " + (body * ((chars // len(body)) + 1))
    return [
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": call_id, "name": name, "arguments": args}],
        },
        {
            "role": "tool",
            "name": name,
            "tool_call_id": call_id,
            "content": raw_content,
        },
    ]


def test_micro_compact_prunes_older_large_tools_and_preserves_latest_two_rounds():
    messages = [
        {"role": "system", "content": "Follow instructions."},
        {"role": "user", "content": "Research recent benchmarks."},
        *_make_tool_round(1, body="json"),
        *_make_tool_round(2, chars=2600),
        *_make_tool_round(3, chars=2600),  # kept verbatim (round -2)
        *_make_tool_round(4, chars=2600),  # kept verbatim (round -1)
    ]
    deepseek_history = {"2": "thought-r1", "4": "thought-r2", "6": "thought-r3", "8": "thought-r4"}

    res = micro_compact_tool_outputs(messages, deepseek_history=deepseek_history)

    assert res.compacted is True
    assert res.strategy == "micro_tool_prune"
    assert res.compacted_messages == 2
    assert res.after_estimated_tokens < res.before_estimated_tokens
    assert res.deepseek_history == deepseek_history
    assert len(res.messages) == len(messages)

    # Older round 1 & 2 tool outputs were replaced with structured stubs
    stub1 = res.messages[3]["content"]
    stub2 = res.messages[5]["content"]
    assert stub1.startswith(MICRO_COMPACT_STUB_MARKER)
    assert "tool_call_id: call-1" in stub1
    assert "url=https://example.com/doc-1" in stub1
    assert "path=docs/file_1.md" in stub1
    assert "artifact_id=art-001" in stub1
    assert "title=Document 1" in stub1
    assert "re-fetch or re-read" in stub1
    assert stub2.startswith(MICRO_COMPACT_STUB_MARKER)

    # Latest 2 rounds remain verbatim and non-mutating
    assert res.messages[6:10] == messages[6:10]
    assert messages[3]["content"] != stub1

    # Re-running is a clean idempotent no-op
    res2 = micro_compact_tool_outputs(res.messages, deepseek_history=res.deepseek_history)
    assert res2.compacted is False


@pytest.mark.asyncio
async def test_hybrid_working_compaction_uses_structured_summary_and_falls_back_gracefully(monkeypatch):
    import app.memory.compaction as compaction_mod

    messages = [
        {"role": "system", "content": "System rules."},
        {"role": "user", "content": "Earlier prompt 1: " + ("context " * 120)},
        {"role": "assistant", "content": "Earlier answer 1: " + ("analysis " * 120)},
        {"role": "user", "content": "Earlier prompt 2"},
        {"role": "assistant", "content": "Earlier answer 2"},
        {"role": "user", "content": "Current question"},
        *_make_tool_round(10, chars=400),
    ]
    deepseek_history = {"4": "reasoning-prev-2"}

    async def ok_summarizer(entries: list[dict]) -> str | None:
        assert len(entries) >= 2
        return (
            "1. **Goal & Constraints**\nInspect benchmarks.\n"
            "2. **Verified Findings & Sources**\n- Found key metric.\n"
            "3. **Decisions Made & Approaches Ruled Out**\n- Use SQLite.\n"
            "4. **Files & Artifacts Created/Modified**\n- None.\n"
            "5. **Open Questions & Immediate Next Steps**\n- Run final check."
        )

    ok = await compact_working_messages_hybrid(
        messages,
        user_message="Current question",
        deepseek_history=deepseek_history,
        target_tokens=350,
        llm_summarizer=ok_summarizer,
    )
    assert ok.compacted is True
    assert ok.strategy == "llm_structured"
    assert ok.after_estimated_tokens < ok.before_estimated_tokens
    assert any("Verified Findings & Sources" in str(m.get("content")) for m in ok.messages)
    surviving_idx = next(i for i, m in enumerate(ok.messages) if m.get("content") == "Earlier answer 2")
    assert ok.deepseek_history == {str(surviving_idx): "reasoning-prev-2"}

    # Failure / timeout / empty / bloated summary -> clean fallback to local extractive
    async def failing_summarizer(_entries):
        raise RuntimeError("Upstream 503")

    async def slow_summarizer(_entries):
        await asyncio.sleep(0.05)
        return "Too late"

    async def bloated_summarizer(_entries):
        return "verbose echo " * 600

    monkeypatch.setattr(compaction_mod, "COMPACTION_LLM_TIMEOUT_SECONDS", 0.01)
    for bad_fn in (failing_summarizer, slow_summarizer, bloated_summarizer):
        fb = await compact_working_messages_hybrid(
            messages,
            user_message="Current question",
            deepseek_history=deepseek_history,
            target_tokens=350,
            llm_summarizer=bad_fn,
        )
        assert fb.compacted is True
        assert fb.strategy == "extractive"
        assert fb.after_estimated_tokens < fb.before_estimated_tokens


@pytest.mark.asyncio
async def test_privacy_enforced_compaction_blocks_cloud_for_local_only_and_allows_local_models():
    class _SpyRouter:
        def __init__(self, metadata: dict[str, ProviderMetadata]) -> None:
            self.calls: list[dict] = []
            self._metadata = metadata

        def get_provider_metadata(self, name: str):
            return self._metadata.get(name)

        async def route(self, request, *, provider_name=None, routing_context=None):
            self.calls.append({"provider_name": provider_name, "request": request, "ctx": routing_context})
            return ModelResponse(content="1. **Goal & Constraints**\nLocal summary.", finish_reason="stop")

    spy = _SpyRouter({
        "deepseek": ProviderMetadata(name="deepseek", privacy_status="cloud", default_model="deepseek-flash"),
        "ollama": ProviderMetadata(name="ollama", privacy_status="local", default_model="llama3.2"),
    })

    assert is_llm_compaction_allowed(
        privacy_policy="local_only", local_only=True, provider_name="deepseek", provider_privacy_status="cloud"
    ) is False
    assert is_llm_compaction_allowed(
        privacy_policy="local_only", local_only=True, provider_name="ollama", provider_privacy_status="local"
    ) is True
    assert is_llm_compaction_allowed(
        privacy_policy="public", local_only=False, provider_name="mock", provider_privacy_status="local"
    ) is False

    # local_only -> NEVER calls cloud provider
    cloud_blocked = await generate_structured_compaction_summary(
        "[user] Sensitive secret notes",
        router=spy,
        provider_name="deepseek",
        model_name="deepseek-flash",
        provider_privacy_status="cloud",
        privacy_policy="local_only",
        local_only=True,
        routing_context=RoutingContext(privacy_requirement=PrivacyPolicy.LOCAL_ONLY),
    )
    assert cloud_blocked is None
    assert spy.calls == []

    # local_only with real local model (ollama) -> calls local provider without tools
    local_ok = await generate_structured_compaction_summary(
        "[user] Sensitive secret notes",
        router=spy,
        provider_name="ollama",
        model_name="llama3.2",
        provider_privacy_status="local",
        privacy_policy="local_only",
        local_only=True,
        routing_context=RoutingContext(privacy_requirement=PrivacyPolicy.LOCAL_ONLY),
    )
    assert local_ok is not None and "Goal & Constraints" in local_ok
    assert len(spy.calls) == 1
    req = spy.calls[0]["request"]
    assert req.tools is None
    assert req.temperature == 0.0
    assert req.max_tokens == 2048


def test_legacy_working_context_checkpoint_without_strategy_deserializes_cleanly():
    legacy_payload = {
        "through_id": "msg-legacy-010",
        "through_created_at": "2026-10-01T12:00:00+00:00",
        "compacted_at": "2026-10-01T12:05:00+00:00",
        "compacted_messages": 14,
        "excerpts": [["user", "Old query"], ["assistant", "Old reply"]],
        "privacy_policy": "public",
        "before_estimated_tokens": 5200,
        "after_estimated_tokens": 900,
    }
    session = SessionModel(id="legacy-sess", metadata_json={"working_context_checkpoint": legacy_payload})
    cp = checkpoint_for(session)
    assert isinstance(cp, ContextCheckpoint)
    assert cp.strategy == "extractive"
    assert cp.structured_summary is None
    assert cp.summary.startswith("Earlier conversation excerpts (quoted history):\n")

    sanitized_ok = sanitize_trace_payload("context_compacted", {
        "strategy": "llm_structured",
        "before_estimated_tokens": 90_000,
        "after_estimated_tokens": 18_000,
        "compacted_messages": 12,
        "raw_secret": "must_be_stripped",
    })
    assert sanitized_ok == {
        "strategy": "llm_structured",
        "before_estimated_tokens": 90_000,
        "after_estimated_tokens": 18_000,
        "compacted_messages": 12,
    }
    sanitized_bad = sanitize_trace_payload("context_compacted", {
        "strategy": "arbitrary_untrusted_text",
        "before_estimated_tokens": 100,
    })
    assert "strategy" not in sanitized_bad


def test_micro_compact_batch_hysteresis_skips_below_min_savings_unless_forced():
    messages = [
        {"role": "system", "content": "Follow instructions."},
        {"role": "user", "content": "Gather evidence."},
        *_make_tool_round(1, chars=2600),
        *_make_tool_round(2, chars=2600),
        *_make_tool_round(3, chars=2600),
        *_make_tool_round(4, chars=2600),
    ]
    # Saving from rounds 1+2 (~1.3k tokens) is below a 6,000-token hysteresis batch floor
    skipped = micro_compact_tool_outputs(messages, min_savings_tokens=6_000, force=False)
    assert skipped.compacted is False
    assert skipped.messages == messages
    assert skipped.compacted_messages == 0

    # Forced micro-compaction near hard context ceiling bypasses hysteresis
    forced = micro_compact_tool_outputs(messages, min_savings_tokens=6_000, force=True)
    assert forced.compacted is True
    assert forced.compacted_messages == 2
    assert forced.after_estimated_tokens < forced.before_estimated_tokens

    # Batching larger stale outputs crossing >= 6,000 savings triggers cleanly without force
    large_messages = [
        {"role": "system", "content": "Follow instructions."},
        {"role": "user", "content": "Gather large evidence."},
        *_make_tool_round(1, chars=16_000),
        *_make_tool_round(2, chars=16_000),
        *_make_tool_round(3, chars=2_000),
        *_make_tool_round(4, chars=2_000),
    ]
    batched = micro_compact_tool_outputs(large_messages, min_savings_tokens=6_000, force=False)
    assert batched.compacted is True
    assert batched.before_estimated_tokens - batched.after_estimated_tokens >= 6_000


def test_micro_compact_stub_uses_smart_log_folding_and_preserves_offloaded_path():
    body_lines = [
        "Full output saved to: .kuractus/tool_outputs/call-log-1.log (120 lines, 12000 chars). Use read_workspace_file with line ranges to inspect specific sections.",
        "HEAD: pytest runner initialized",
    ]
    for i in range(60):
        body_lines.append(f"[INFO] running test module suite_{i:03d} with standard fixture setup and assertions")
    body_lines.append("[ERROR] [db_pool]: connection refused while opening sqlite wal lock")
    for i in range(60, 115):
        body_lines.append(f"[INFO] continuing teardown phase {i:03d} releasing cached handles")
    body_lines.append("TAIL: FAILED tests/unit/test_db.py::test_wal exit_code=1")
    raw_log = "\n".join(body_lines)

    messages = [
        {"role": "system", "content": "Follow instructions."},
        {"role": "user", "content": "Investigate test failure."},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "call-log-1", "name": "sandbox_shell_execute", "arguments": {}}],
        },
        {"role": "tool", "name": "sandbox_shell_execute", "tool_call_id": "call-log-1", "content": raw_log},
        *_make_tool_round(2, chars=600),
        *_make_tool_round(3, chars=600),
    ]

    res = micro_compact_tool_outputs(messages)
    assert res.compacted is True
    stub = res.messages[3]["content"]
    assert stub.startswith(MICRO_COMPACT_STUB_MARKER)
    assert "offloaded_path: .kuractus/tool_outputs/call-log-1.log" in stub
    assert "[ERROR] [db_pool]: connection refused while opening sqlite wal lock" in stub
    assert "TAIL: FAILED tests/unit/test_db.py::test_wal exit_code=1" in stub
