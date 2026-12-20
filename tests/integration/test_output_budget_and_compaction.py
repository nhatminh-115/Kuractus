"""Tests for output token budgets, length continuation/errors, and in-run auto-compaction."""

import httpx
import pytest
from sqlalchemy import select

from app.core.settings import settings
from app.db.models import MessageModel, SessionModel
from app.memory.compaction import compact_working_messages
from app.models.base import ModelResponse, ToolCallRequest
from app.models.openai_provider import OpenAICompatibleProvider
from app.models.router import model_router
from app.models.routing_policy import ProviderMetadata


def test_compact_working_messages_preserves_pairing_system_user_latest_and_history():
    messages = [
        {"role": "system", "content": "Follow workspace rules."},
        {"role": "user", "content": "Earlier exchange 1: " + ("alpha " * 80)},
        {"role": "assistant", "content": "Earlier reply 1: " + ("beta " * 80)},
        {"role": "user", "content": "Earlier exchange 2: recent turn"},
        {"role": "assistant", "content": "Earlier reply 2: keep index remap"},
        {"role": "user", "content": "Current task: analyze multiple files"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "call-old-1", "name": "web_fetch", "arguments": {"url": "https://a.example"}}],
        },
        {"role": "tool", "name": "web_fetch", "tool_call_id": "call-old-1", "content": "Old fetch " + ("x" * 1600)},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "call-latest", "name": "read_workspace_file", "arguments": {"path": "b.txt"}}],
        },
        {"role": "tool", "name": "read_workspace_file", "tool_call_id": "call-latest", "content": "Latest evidence value"},
    ]
    deepseek_history = {"4": "reasoning-for-earlier-reply-2"}

    result = compact_working_messages(
        messages,
        user_message="Current task: analyze multiple files",
        deepseek_history=deepseek_history,
        target_tokens=300,
    )

    assert result.compacted is True
    assert result.after_estimated_tokens < result.before_estimated_tokens
    assert result.compacted_messages >= 2

    compacted = result.messages
    assert compacted[0] == messages[0]
    assert any(m.get("role") == "user" and m.get("content") == "Current task: analyze multiple files" for m in compacted)
    assert compacted[-2:] == messages[-2:]

    # Verify assistant<->tool pairing integrity
    pending_tool_ids: set[str] = set()
    for msg in compacted:
        if msg.get("role") == "assistant" and msg.get("tool_calls"):
            pending_tool_ids = {tc["id"] for tc in msg["tool_calls"]}
        elif msg.get("role") == "tool":
            assert msg["tool_call_id"] in pending_tool_ids
        else:
            pending_tool_ids = set()

    # Verify deepseek_history position index remapping for surviving assistant turn
    surviving_idx = next(i for i, m in enumerate(compacted) if m.get("content") == "Earlier reply 2: keep index remap")
    assert result.deepseek_history == {str(surviving_idx): "reasoning-for-earlier-reply-2"}


@pytest.mark.asyncio
async def test_output_token_budget_default_boost_and_small_window_clamp(async_client, monkeypatch):
    mock = model_router.get_provider("mock")
    meta = model_router.get_provider_metadata("mock")
    assert meta is not None

    # 1. Default mock (32,768 window) uses settings.MODEL_MAX_TOKENS == 16384
    mock.clear_queue()
    mock.queue_response(ModelResponse(content="Default 16k ok.", finish_reason="stop"))
    resp1 = await async_client.post("/v1/chat", json={
        "session_id": "budget-default-sess",
        "message": "Short question.",
    })
    assert resp1.status_code == 200
    assert mock.call_history[-1].max_tokens == 16384

    # 2. Small context window (4096) clamps reserved output tokens safely to 2048 instead of failing
    prev_window = meta.context_window
    prev_model_win = meta.model_context_windows.get("mock-default")
    meta.context_window = 4096
    meta.model_context_windows["mock-default"] = 4096
    try:
        mock.clear_queue()
        mock.queue_response(ModelResponse(content="Clamped 4k ok.", finish_reason="stop"))
        resp2 = await async_client.post("/v1/chat", json={
            "session_id": "budget-small-4k-sess",
            "message": "Answer concisely.",
            "model_override": "mock:mock-default",
            "execution_constraints": {},
        })
        assert resp2.status_code == 200, resp2.text
        assert mock.call_history[-1].max_tokens == 2048
    finally:
        meta.context_window = prev_window
        if prev_model_win is None:
            meta.model_context_windows.pop("mock-default", None)
        else:
            meta.model_context_windows["mock-default"] = prev_model_win

    # 3. Large-context DeepSeek (1M) thinking boosts to 131_072 (128k), instant stays at 65_536 (64k)
    seen_payloads = []

    async def fake_deepseek(request: httpx.Request):
        import json
        body = json.loads(request.content)
        seen_payloads.append(body)
        return httpx.Response(200, json={"choices": [{
            "finish_reason": "stop",
            "message": {"content": "DeepSeek budget check ok.", "reasoning_content": "thought"},
        }]})

    adapter = OpenAICompatibleProvider(provider_name="deepseek", api_key="mock-key", transport=httpx.MockTransport(fake_deepseek))
    monkeypatch.setitem(model_router._providers, "deepseek", adapter)
    monkeypatch.setitem(model_router._metadata, "deepseek", ProviderMetadata(
        name="deepseek",
        privacy_status="cloud",
        default_model="deepseek-flash",
        reasoning_support={"deepseek-flash": "max"},
        tool_support={"deepseek-flash": "supported"},
        model_context_windows={"deepseek-flash": 1_048_576},
    ))

    resp_think = await async_client.post("/v1/chat", json={
        "session_id": "budget-deepseek-think",
        "message": "Think carefully.",
        "model_override": "deepseek:deepseek-flash",
        "reasoning_override": "high",
    })
    assert resp_think.status_code == 200
    assert seen_payloads[-1]["max_tokens"] == 131_072

    resp_instant = await async_client.post("/v1/chat", json={
        "session_id": "budget-deepseek-instant",
        "message": "Answer immediately.",
        "model_override": "deepseek:deepseek-flash",
        "reasoning_override": "instant",
    })
    assert resp_instant.status_code == 200
    assert seen_payloads[-1]["max_tokens"] == 65_536


@pytest.mark.asyncio
async def test_length_truncation_continues_text_or_reports_tool_limit(async_client, monkeypatch):
    mock = model_router.get_provider("mock")

    # 1. Text-only response hitting finish_reason="length" continues automatically up to completion
    mock.clear_queue()
    mock.queue_response(ModelResponse(content="Section 1: Overview. ", finish_reason="length"))
    mock.queue_response(ModelResponse(content="Section 2: Complete conclusions.", finish_reason="stop"))
    cont_ok = await async_client.post("/v1/chat", json={
        "session_id": "length-cont-ok",
        "message": "Write a two-section summary.",
    })
    assert cont_ok.status_code == 200
    ok_data = cont_ok.json()
    assert ok_data["status"] == "completed"
    assert ok_data["response"] == "Section 1: Overview. Section 2: Complete conclusions."

    # 2. Still truncated after 2 continuations -> preserves accumulated text with notice instead of failing
    mock.clear_queue()
    mock.queue_response(ModelResponse(content="Part 1. ", finish_reason="length"))
    mock.queue_response(ModelResponse(content="Part 2. ", finish_reason="length"))
    mock.queue_response(ModelResponse(content="Part 3.", finish_reason="length"))
    cont_capped = await async_client.post("/v1/chat", json={
        "session_id": "length-cont-capped",
        "message": "Write a very long report.",
    })
    assert cont_capped.status_code == 200
    capped_data = cont_capped.json()
    assert capped_data["status"] == "completed"
    assert capped_data["response"].startswith("Part 1. Part 2. Part 3.")
    assert "truncated" in capped_data["response"].lower()

    # 3. Truncated tool call fails with explicit message naming max output token limit
    mock.clear_queue()
    mock.queue_response(ModelResponse(
        content=None,
        tool_calls=[],
        finish_reason="length",
        provider_diagnostics={"truncated_tool_call": True},
    ))
    tool_trunc = await async_client.post("/v1/chat", json={
        "session_id": "length-tool-trunc",
        "message": "Create a huge artifact.",
    })
    assert tool_trunc.status_code == 200
    trunc_data = tool_trunc.json()
    assert trunc_data["status"] == "failed"
    assert "16384 tokens" in trunc_data["response"]
    assert "tool call" in trunc_data["response"].lower()


@pytest.mark.asyncio
async def test_in_run_auto_compaction_prevents_context_overflow_and_preserves_db_history(
    async_client,
    test_db_session,
    setup_test_workspace,
):
    from datetime import timedelta
    from app.db.models import utc_now

    # Seed multi-round workspace files so 3 reads cross 85% of a 12288-token window
    # (6144 output reserve + 4500+ accumulated input > 10444 threshold), while keeping
    # the latest observation intact fits cleanly inside 12288 after older rounds compact.
    for idx in range(1, 5):
        words = 260 if idx <= 3 else 40
        (setup_test_workspace / f"note{idx}.txt").write_text(
            f"Note {idx}: " + (f"observation_payload_{idx} " * words),
            encoding="utf-8",
        )

    session_id = "auto-compact-run-session"
    old_user = MessageModel(
        id="db-old-user",
        session_id=session_id,
        role="user",
        content="Earlier persisted DB turn " + ("history " * 120),
        metadata_json={"privacy_policy": "public"},
        created_at=utc_now() - timedelta(minutes=5),
    )
    old_asst = MessageModel(
        id="db-old-asst",
        session_id=session_id,
        role="assistant",
        content="Earlier persisted DB assistant reply " + ("answer " * 120),
        metadata_json={"privacy_policy": "public"},
        created_at=utc_now() - timedelta(minutes=4),
    )
    test_db_session.add(SessionModel(id=session_id))
    test_db_session.add_all([old_user, old_asst])
    await test_db_session.commit()

    mock = model_router.get_provider("mock")
    meta = model_router.get_provider_metadata("mock")
    assert meta is not None
    prev_window = meta.context_window
    prev_model_win = meta.model_context_windows.get("mock-default")
    meta.context_window = 12_288
    meta.model_context_windows["mock-default"] = 12_288

    try:
        mock.clear_queue()
        mock.queue_response(ModelResponse(
            tool_calls=[ToolCallRequest(
                id="prepare-1",
                name="prepare_task",
                arguments={"intent": "Read notes", "complexity": "medium", "skills": ["coding"]},
            )],
            finish_reason="tool_calls",
        ))
        for idx in range(1, 5):
            mock.queue_response(ModelResponse(
                tool_calls=[ToolCallRequest(
                    id=f"read-{idx}",
                    name="read_workspace_file",
                    arguments={"path": f"note{idx}.txt"},
                )],
                finish_reason="tool_calls",
            ))
        mock.queue_response(ModelResponse(
            content="Synthesized all four notes after automatic compaction.",
            finish_reason="stop",
        ))

        response = await async_client.post("/v1/chat", json={
            "session_id": session_id,
            "message": "Read all four note files and summarize them.",
            "model_override": "mock:mock-default",
            "execution_constraints": {},
        })
        assert response.status_code == 200, response.text
        data = response.json()
        assert data["status"] == "completed"
        assert data["response"] == "Synthesized all four notes after automatic compaction."

        # Check context_compacted event is recorded and sanitized cleanly via /v1/runs/{run_id}
        run_resp = await async_client.get(f"/v1/runs/{data['run_id']}")
        assert run_resp.status_code == 200
        compacted_events = [
            ev for ev in run_resp.json()["events"]
            if ev["event_type"] == "context_compacted"
        ]
        assert compacted_events, "Expected context_compacted trace event"
        payload = compacted_events[0]["payload"]
        assert payload["before_estimated_tokens"] > payload["after_estimated_tokens"] > 0
        assert payload["compacted_messages"] >= 1

        # Verify persisted raw DB messages were NOT mutated or deleted
        persisted = (
            await test_db_session.scalars(
                select(MessageModel)
                .where(MessageModel.session_id == session_id)
                .order_by(MessageModel.created_at)
            )
        ).all()
        assert any(m.id == "db-old-user" and m.content == old_user.content for m in persisted)
        assert any(m.id == "db-old-asst" and m.content == old_asst.content for m in persisted)

        # Verify final model invocation still kept system, current user request, and latest tool pair intact
        last_messages = mock.call_history[-1].messages
        assert last_messages[0].role == "system"
        assert any(m.role == "user" and m.content == "Read all four note files and summarize them." for m in last_messages)
        assert any(m.role == "tool" and m.tool_call_id == "read-4" for m in last_messages)

        # Verify that when a single latest prompt truly exceeds context_window even after compaction,
        # it still fails cleanly with 422 ModelCapabilityMismatch rather than calling the provider.
        too_huge = await async_client.post("/v1/chat", json={
            "session_id": "uncompactable-too-huge-session",
            "message": "Analyze: " + ("word " * 9000),
            "model_override": "mock:mock-default",
            "execution_constraints": {},
        })
        assert too_huge.status_code == 422
        assert too_huge.json()["code"] == "ModelCapabilityMismatch"
    finally:
        meta.context_window = prev_window
        if prev_model_win is None:
            meta.model_context_windows.pop("mock-default", None)
        else:
            meta.model_context_windows["mock-default"] = prev_model_win


@pytest.mark.asyncio
async def test_soft_threshold_triggers_hybrid_compaction_and_local_only_never_calls_cloud(
    async_client,
    test_db_session,
    monkeypatch,
):
    """Verify 120k soft cap on 1M DeepSeek, structured LLM compaction, extractive fallback, and local_only isolation."""
    import json
    from datetime import timedelta
    from app.db.models import utc_now
    from app.memory import compaction

    compaction_requests = []
    chat_requests = []
    fail_compaction = False

    async def fake_deepseek(request: httpx.Request):
        body = json.loads(request.content)
        sys_text = (body.get("messages") or [{}])[0].get("content", "")
        is_compaction = "Summarize this earlier conversation segment" in "\n".join(
            str(m.get("content") or "") for m in body.get("messages", [])
        ) or "compacting an older portion" in sys_text
        if is_compaction:
            compaction_requests.append(body)
            if fail_compaction:
                return httpx.Response(503, json={"error": {"message": "Compaction overloaded"}})
            return httpx.Response(200, json={"choices": [{
                "finish_reason": "stop",
                "message": {
                    "content": (
                        "1. **Goal & Constraints**\nAnalyze long research.\n"
                        "2. **Verified Findings & Sources**\n- Preserved URL https://docs.kuractus.test/spec.\n"
                        "3. **Decisions Made & Approaches Ruled Out**\n- Use soft compaction cap.\n"
                        "4. **Files & Artifacts Created/Modified**\n- None.\n"
                        "5. **Open Questions & Immediate Next Steps**\n- Return answer."
                    ),
                },
            }]})
        chat_requests.append(body)
        return httpx.Response(200, json={"choices": [{
            "finish_reason": "stop",
            "message": {"content": "Completed with soft-threshold compaction.", "reasoning_content": "done"},
        }]})

    adapter = OpenAICompatibleProvider(
        provider_name="deepseek", api_key="mock-key", transport=httpx.MockTransport(fake_deepseek),
    )
    monkeypatch.setitem(model_router._providers, "deepseek", adapter)
    monkeypatch.setitem(model_router._metadata, "deepseek", ProviderMetadata(
        name="deepseek",
        privacy_status="cloud",
        default_model="deepseek-flash",
        reasoning_support={"deepseek-flash": "max"},
        tool_support={"deepseek-flash": "supported"},
        model_context_windows={"deepseek-flash": 1_048_576},
    ))

    # Lower soft thresholds in settings so test runs fast while verifying 1M-window cap logic (< 80% of 1M)
    monkeypatch.setattr(settings, "COMPACTION_MICRO_TOKEN_THRESHOLD", 6_000)
    monkeypatch.setattr(settings, "COMPACTION_SOFT_TOKEN_THRESHOLD", 9_000)
    monkeypatch.setattr(settings, "COMPACTION_TARGET_TOKEN_BUDGET", 4_500)

    start = utc_now() - timedelta(minutes=30)
    # 1. Public DeepSeek 1M session (~12k tokens < 891k window, > 9k soft cap) -> triggers llm_structured!
    pub_sess = "soft-cap-deepseek-public"
    test_db_session.add(SessionModel(id=pub_sess))
    for i in range(10):
        role = "user" if i % 2 == 0 else "assistant"
        test_db_session.add(MessageModel(
            id=f"pub-{i:02d}",
            session_id=pub_sess,
            role=role,
            content=f"Turn {i}: " + ("detailed_benchmark_metrics_and_urls " * 260),
            metadata_json={"privacy_policy": "public"},
            created_at=start + timedelta(seconds=i),
        ))
    await test_db_session.commit()

    resp = await async_client.post("/v1/chat", json={
        "session_id": pub_sess,
        "message": "Continue synthesizing the benchmarks.",
        "model_override": "deepseek:deepseek-flash",
        "reasoning_override": "instant",
        "execution_constraints": {},
    })
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"] == "completed"
    assert len(compaction_requests) == 1
    assert compaction_requests[0].get("tools") is None
    assert compaction_requests[0].get("temperature") == 0.0
    assert compaction_requests[0].get("max_tokens") == 2048

    run_events = (await async_client.get(f"/v1/runs/{resp.json()['run_id']}")).json()["events"]
    compacted = [ev for ev in run_events if ev["event_type"] == "context_compacted"]
    assert compacted and compacted[0]["payload"]["strategy"] == "llm_structured"
    assert compacted[0]["payload"]["before_estimated_tokens"] > compacted[0]["payload"]["after_estimated_tokens"]

    # 2. Provider error during structured compaction gracefully falls back to extractive without failing the run
    fail_compaction = True
    fallback_sess = "soft-cap-deepseek-fallback"
    test_db_session.add(SessionModel(id=fallback_sess))
    for i in range(10):
        test_db_session.add(MessageModel(
            id=f"fb-{i:02d}",
            session_id=fallback_sess,
            role="user" if i % 2 == 0 else "assistant",
            content=f"Fallback turn {i}: " + ("metrics_token_block " * 260),
            metadata_json={"privacy_policy": "public"},
            created_at=start + timedelta(seconds=i),
        ))
    await test_db_session.commit()

    resp_fb = await async_client.post("/v1/chat", json={
        "session_id": fallback_sess,
        "message": "Summarize now.",
        "model_override": "deepseek:deepseek-flash",
        "reasoning_override": "instant",
        "execution_constraints": {},
    })
    assert resp_fb.status_code == 200, resp_fb.text
    assert resp_fb.json()["status"] == "completed"
    fb_events = (await async_client.get(f"/v1/runs/{resp_fb.json()['run_id']}")).json()["events"]
    fb_compacted = [ev for ev in fb_events if ev["event_type"] == "context_compacted"]
    assert fb_compacted and fb_compacted[-1]["payload"]["strategy"] == "extractive"

    # 3. Session compaction: public session upgrades via DeepSeek when eligible,
    # while local_only session NEVER calls cloud even when DeepSeek is registered as default provider.
    fail_compaction = False
    monkeypatch.setattr(model_router, "_default_provider_name", "deepseek")

    comp_before = len(compaction_requests)
    local_sess = "session-compact-local-only"
    test_db_session.add(SessionModel(id=local_sess))
    for i in range(20):
        test_db_session.add(MessageModel(
            id=f"loc-{i:02d}",
            session_id=local_sess,
            role="user" if i % 2 == 0 else "assistant",
            content=f"Local-only turn {i}: " + ("sensitive_local_data " * 120),
            metadata_json={"privacy_policy": "local_only" if i == 0 else "public"},
            created_at=start + timedelta(seconds=i),
        ))
    await test_db_session.commit()

    local_compact = await async_client.post(f"/v1/sessions/{local_sess}/context/compact")
    assert local_compact.status_code == 200
    assert local_compact.json()["availability"] == "compacted"
    assert local_compact.json()["strategy"] == "extractive"
    assert len(compaction_requests) == comp_before  # Cloud never called for local_only!

    cloud_sess = "session-compact-public-cloud"
    test_db_session.add(SessionModel(id=cloud_sess))
    for i in range(20):
        test_db_session.add(MessageModel(
            id=f"cld-{i:02d}",
            session_id=cloud_sess,
            role="user" if i % 2 == 0 else "assistant",
            content=f"Public turn {i}: " + ("public_research_text " * 120),
            metadata_json={"privacy_policy": "public"},
            created_at=start + timedelta(seconds=i),
        ))
    await test_db_session.commit()

    # GET inspect remains read-only with 0 LLM calls
    inspect_res = await async_client.get(f"/v1/sessions/{cloud_sess}/context")
    assert inspect_res.status_code == 200
    assert len(compaction_requests) == comp_before

    # POST compact calls eligible cloud structured summary cleanly
    cloud_compact = await async_client.post(f"/v1/sessions/{cloud_sess}/context/compact")
    assert cloud_compact.status_code == 200
    cloud_body = cloud_compact.json()
    assert cloud_body["availability"] == "compacted"
    assert cloud_body["strategy"] == "llm_structured"
    assert cloud_body["after_estimated_tokens"] < cloud_body["before_estimated_tokens"]
    assert len(compaction_requests) == comp_before + 1
    assert isinstance(compaction.checkpoint_for(await test_db_session.get(SessionModel, cloud_sess)), compaction.ContextCheckpoint)


@pytest.mark.asyncio
async def test_proactive_tier1_micro_compaction_during_deepseek_tool_loop(
    async_client,
    setup_test_workspace,
    monkeypatch,
):
    """Tier-1 micro-compaction prunes older stale tool outputs before Tier-2 while preserving DeepSeek thinking + pairing."""
    import json

    for idx in range(1, 5):
        (setup_test_workspace / f"doc_{idx}.txt").write_text(
            f"Document {idx}: " + (f"finding_token_{idx}_details " * 180),
            encoding="utf-8",
        )

    round_payloads: list[dict] = []

    async def fake_deepseek_tools(request: httpx.Request):
        body = json.loads(request.content)
        round_payloads.append(body)
        step = len(round_payloads)
        if step == 1:
            return httpx.Response(200, json={"choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "content": "",
                    "reasoning_content": "thinking-prepare",
                    "tool_calls": [{
                        "id": "ds-prepare-1",
                        "type": "function",
                        "function": {
                            "name": "prepare_task",
                            "arguments": json.dumps({
                                "intent": "Read docs",
                                "complexity": "medium",
                                "skills": ["coding"],
                            }),
                        },
                    }],
                },
            }]})
        if 2 <= step <= 5:
            doc_idx = step - 1
            return httpx.Response(200, json={"choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "content": "",
                    "reasoning_content": f"thinking-step-{doc_idx}",
                    "tool_calls": [{
                        "id": f"ds-call-{doc_idx}",
                        "type": "function",
                        "function": {
                            "name": "read_workspace_file",
                            "arguments": json.dumps({"path": f"doc_{doc_idx}.txt"}),
                        },
                    }],
                },
            }]})
        return httpx.Response(200, json={"choices": [{
            "finish_reason": "stop",
            "message": {
                "content": "Synthesized doc_1..doc_4 cleanly.",
                "reasoning_content": "thinking-final",
            },
        }]})

    adapter = OpenAICompatibleProvider(
        provider_name="deepseek", api_key="mock-key", transport=httpx.MockTransport(fake_deepseek_tools),
    )
    monkeypatch.setitem(model_router._providers, "deepseek", adapter)
    monkeypatch.setitem(model_router._metadata, "deepseek", ProviderMetadata(
        name="deepseek",
        privacy_status="cloud",
        default_model="deepseek-flash",
        reasoning_support={"deepseek-flash": "max"},
        tool_support={"deepseek-flash": "supported"},
        model_context_windows={"deepseek-flash": 1_048_576},
    ))

    # Micro-compact threshold (2200) triggers proactively before Tier-2 soft cap (50_000)
    monkeypatch.setattr(settings, "COMPACTION_MICRO_TOKEN_THRESHOLD", 2_200)
    monkeypatch.setattr(settings, "COMPACTION_MICRO_MIN_SAVINGS_TOKENS", 1_500)
    monkeypatch.setattr(settings, "COMPACTION_SOFT_TOKEN_THRESHOLD", 50_000)
    monkeypatch.setattr(settings, "COMPACTION_TARGET_TOKEN_BUDGET", 40_000)

    resp = await async_client.post("/v1/chat", json={
        "session_id": "tier1-micro-deepseek-tools",
        "message": "Read doc_1.txt through doc_4.txt and summarize.",
        "model_override": "deepseek:deepseek-flash",
        "reasoning_override": "high",
        "execution_constraints": {},
    })
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"] == "completed"
    assert resp.json()["response"] == "Synthesized doc_1..doc_4 cleanly."

    # Verify micro_tool_prune trace event ran cleanly
    events = (await async_client.get(f"/v1/runs/{resp.json()['run_id']}")).json()["events"]
    micro_events = [
        ev for ev in events
        if ev["event_type"] == "context_compacted" and ev["payload"].get("strategy") == "micro_tool_prune"
    ]
    assert micro_events, f"Expected micro_tool_prune event, got {[e['payload'] for e in events if e['event_type'] == 'context_compacted']}"
    assert micro_events[0]["payload"]["after_estimated_tokens"] < micro_events[0]["payload"]["before_estimated_tokens"]

    # Inspect the final model request: doc_1 & doc_2 pruned, latest 2 rounds (doc_3, doc_4) intact, reasoning_content preserved on assistant calls
    final_messages = round_payloads[-1]["messages"]
    tool_msgs = [m for m in final_messages if m["role"] == "tool"]
    assert len(tool_msgs) == 5
    assert "[Tool output micro-compacted]" in tool_msgs[1]["content"]
    assert "path=doc_1.txt" in tool_msgs[1]["content"]
    assert "[Tool output micro-compacted]" in tool_msgs[2]["content"]
    assert "finding_token_3_details" in tool_msgs[3]["content"]
    assert "finding_token_4_details" in tool_msgs[4]["content"]
    assistant_calls = [m for m in final_messages if m["role"] == "assistant" and m.get("tool_calls")]
    assert len(assistant_calls) == 5
    assert all(m.get("reasoning_content") for m in assistant_calls)


@pytest.mark.asyncio
async def test_kv_cache_hygiene_immutable_system_with_plan_updates_and_provider_cache_events(
    async_client,
    setup_test_workspace,
    monkeypatch,
):
    """System prompt and sorted tools stay identical across plan steps while tail notices and cache hits record cleanly."""
    import json

    (setup_test_workspace / "spec.txt").write_text("KV cache hygiene test data.", encoding="utf-8")
    round_payloads: list[dict] = []

    async def fake_deepseek_cached(request: httpx.Request):
        body = json.loads(request.content)
        round_payloads.append(body)
        step = len(round_payloads)
        if step == 1:
            return httpx.Response(200, json={
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "content": "",
                        "reasoning_content": "thought-1-plan",
                        "tool_calls": [{
                            "id": "call-prep",
                            "type": "function",
                            "function": {
                                "name": "prepare_task",
                                "arguments": json.dumps({
                                    "intent": "Verify KV cache immutability",
                                    "complexity": "complex",
                                    "skills": ["coding"],
                                    "steps": [
                                        {"action": "Read spec file", "check": "spec read", "tool_backed": True},
                                        {"action": "Deliver summary", "check": "summary written", "tool_backed": False},
                                    ],
                                }),
                            },
                        }],
                    },
                }],
                "usage": {
                    "prompt_tokens": 5000,
                    "completion_tokens": 80,
                    "total_tokens": 5080,
                    "prompt_cache_hit_tokens": 0,
                },
            })
        if step == 2:
            return httpx.Response(200, json={
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "content": "",
                        "reasoning_content": "thought-2-read",
                        "tool_calls": [{
                            "id": "call-read",
                            "type": "function",
                            "function": {
                                "name": "read_workspace_file",
                                "arguments": json.dumps({"path": "spec.txt"}),
                            },
                        }],
                    },
                }],
                "usage": {
                    "prompt_tokens": 6000,
                    "completion_tokens": 60,
                    "total_tokens": 6060,
                    "prompt_cache_hit_tokens": 4800,
                },
            })
        if step == 3:
            return httpx.Response(200, json={
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "content": "",
                        "reasoning_content": "thought-3-verify",
                        "tool_calls": [{
                            "id": "call-verify",
                            "type": "function",
                            "function": {
                                "name": "verify_task_step",
                                "arguments": json.dumps({
                                    "step": 1,
                                    "status": "verified",
                                    "finding": "Read spec file successfully",
                                    "observations": ["call-read"],
                                }),
                            },
                        }],
                    },
                }],
                "usage": {
                    "prompt_tokens": 7000,
                    "completion_tokens": 70,
                    "total_tokens": 7070,
                    "prompt_cache_hit_tokens": 5950,
                },
            })
        if step == 4:
            return httpx.Response(200, json={
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "content": "",
                        "reasoning_content": "thought-4-verify-2",
                        "tool_calls": [{
                            "id": "call-verify-2",
                            "type": "function",
                            "function": {
                                "name": "verify_task_step",
                                "arguments": json.dumps({
                                    "step": 2,
                                    "status": "verified",
                                    "finding": "Ready to summarize",
                                }),
                            },
                        }],
                    },
                }],
                "usage": {
                    "prompt_tokens": 7500,
                    "completion_tokens": 40,
                    "total_tokens": 7540,
                    "prompt_cache_hit_tokens": 6800,
                },
            })
        return httpx.Response(200, json={
            "choices": [{
                "finish_reason": "stop",
                "message": {
                    "content": "Completed plan cleanly.",
                    "reasoning_content": "thought-5-final",
                },
            }],
            "usage": {
                "prompt_tokens": 8000,
                "completion_tokens": 50,
                "total_tokens": 8050,
                "prompt_cache_hit_tokens": 7200,
            },
        })

    adapter = OpenAICompatibleProvider(
        provider_name="deepseek", api_key="mock-key", transport=httpx.MockTransport(fake_deepseek_cached),
    )
    monkeypatch.setitem(model_router._providers, "deepseek", adapter)
    monkeypatch.setitem(model_router._metadata, "deepseek", ProviderMetadata(
        name="deepseek",
        privacy_status="cloud",
        default_model="deepseek-flash",
        reasoning_support={"deepseek-flash": "high"},
        tool_support={"deepseek-flash": "supported"},
        model_context_windows={"deepseek-flash": 1_048_576},
    ))

    resp = await async_client.post("/v1/chat", json={
        "session_id": "kv-cache-hygiene-sess",
        "message": "Read spec.txt and verify plan step.",
        "model_override": "deepseek:deepseek-flash",
        "reasoning_override": "high",
        "execution_constraints": {},
        "metadata": {"max_steps": 6},
    })
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"] == "completed"
    assert len(round_payloads) == 5

    # 1) System message (messages[0]) must stay byte-for-byte identical across all 5 rounds
    #    (even across prepare_task, verify_task_step, public_web_tainted flip, and step wrap-up nudge)
    system_contents = [payload["messages"][0]["content"] for payload in round_payloads]
    assert len(set(system_contents)) == 1
    assert "Recorded plan status" not in system_contents[0]
    assert "approaching the step limit" not in system_contents[0]

    # 2) Dynamic plan status and penultimate wrap-up nudge sit at the tail of outbound messages
    assert "Recorded plan status: 1: pending, 2: pending" in round_payloads[1]["messages"][-1]["content"]
    assert "Recorded plan status: 1: verified, 2: pending" in round_payloads[3]["messages"][-1]["content"]
    assert "Recorded plan status: 1: verified, 2: verified" in round_payloads[4]["messages"][-1]["content"]
    assert "approaching the step limit (step 5 of 6)" in round_payloads[4]["messages"][-1]["content"]

    # 3) Tool definitions sorted deterministically by name
    for payload in round_payloads:
        tool_names = [entry["function"]["name"] for entry in payload["tools"]]
        assert tool_names == sorted(tool_names)

    # 4) DeepSeek tool_calls <-> tool pairing + reasoning_content intact
    final_msgs = round_payloads[-1]["messages"]
    for idx, msg in enumerate(final_msgs):
        if msg["role"] == "assistant" and msg.get("tool_calls"):
            assert msg.get("reasoning_content")
            assert final_msgs[idx + 1]["role"] == "tool"
            assert final_msgs[idx + 1]["tool_call_id"] == msg["tool_calls"][0]["id"]

    # 5) Run events & Session routing_provenance record cached_prompt_tokens
    run_events = (await async_client.get(f"/v1/runs/{resp.json()['run_id']}")).json()["events"]
    resp_events = [e for e in run_events if e["event_type"] == "model_response_received"]
    assert [e["payload"]["cached_prompt_tokens"] for e in resp_events] == [0, 4800, 5950, 6800, 7200]

    sess_detail = (await async_client.get("/v1/sessions/kv-cache-hygiene-sess")).json()
    assistant_msg = next(m for m in sess_detail["messages"] if m["role"] == "assistant")
    assert assistant_msg["routing_provenance"]["prompt_tokens"] == 33500
    assert assistant_msg["routing_provenance"]["cached_prompt_tokens"] == 24750


@pytest.mark.asyncio
async def test_micro_compaction_batch_hysteresis_in_deepseek_tool_loop(
    async_client,
    setup_test_workspace,
    monkeypatch,
):
    """Micro-compaction skips below min_savings_tokens and batches once stale savings cross threshold."""
    import json

    for idx in range(1, 5):
        (setup_test_workspace / f"hyst_{idx}.txt").write_text(
            f"Hyst {idx}: " + (f"chunk_{idx}_value " * 180),
            encoding="utf-8",
        )

    round_count = 0

    async def fake_deepseek_hysteresis(_req: httpx.Request):
        nonlocal round_count
        round_count += 1
        if round_count == 1:
            return httpx.Response(200, json={"choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "content": "",
                    "reasoning_content": "plan",
                    "tool_calls": [{
                        "id": "h-prep",
                        "type": "function",
                        "function": {
                            "name": "prepare_task",
                            "arguments": json.dumps({"intent": "Read docs", "complexity": "medium", "skills": ["coding"]}),
                        },
                    }],
                },
            }]})
        if 2 <= round_count <= 5:
            doc_idx = round_count - 1
            return httpx.Response(200, json={"choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "content": "",
                    "reasoning_content": f"read-{doc_idx}",
                    "tool_calls": [{
                        "id": f"h-call-{doc_idx}",
                        "type": "function",
                        "function": {"name": "read_workspace_file", "arguments": json.dumps({"path": f"hyst_{doc_idx}.txt"})},
                    }],
                },
            }]})
        return httpx.Response(200, json={"choices": [{
            "finish_reason": "stop",
            "message": {"content": "Finished without busting KV cache.", "reasoning_content": "done"},
        }]})

    adapter = OpenAICompatibleProvider(
        provider_name="deepseek", api_key="mock-key", transport=httpx.MockTransport(fake_deepseek_hysteresis),
    )
    monkeypatch.setitem(model_router._providers, "deepseek", adapter)
    monkeypatch.setitem(model_router._metadata, "deepseek", ProviderMetadata(
        name="deepseek",
        privacy_status="cloud",
        default_model="deepseek-flash",
        reasoning_support={"deepseek-flash": "max"},
        tool_support={"deepseek-flash": "supported"},
        model_context_windows={"deepseek-flash": 1_048_576},
    ))

    # Threshold exceeded (1,500), yet total stale savings (~2,200) stays below min_savings (6,000) -> no micro-prune!
    monkeypatch.setattr(settings, "COMPACTION_MICRO_TOKEN_THRESHOLD", 1_500)
    monkeypatch.setattr(settings, "COMPACTION_MICRO_MIN_SAVINGS_TOKENS", 6_000)
    monkeypatch.setattr(settings, "COMPACTION_SOFT_TOKEN_THRESHOLD", 160_000)

    resp = await async_client.post("/v1/chat", json={
        "session_id": "hysteresis-skip-sess",
        "message": "Read hyst_1.txt through hyst_4.txt.",
        "model_override": "deepseek:deepseek-flash",
        "reasoning_override": "high",
    })
    assert resp.status_code == 200, resp.text
    events = (await async_client.get(f"/v1/runs/{resp.json()['run_id']}")).json()["events"]
    assert not [e for e in events if e["event_type"] == "context_compacted"]


@pytest.mark.asyncio
async def test_decoupled_compaction_reserve_prevents_premature_compaction_and_clamps_output(
    async_client,
    test_db_session,
    monkeypatch,
):
    """128k request_max_tokens does NOT trigger Tier-2 compaction at 50k input, and clamps cleanly when window is tight."""
    import json
    from datetime import timedelta
    from app.db.models import utc_now

    seen_payloads: list[dict] = []

    async def fake_deepseek_decoupled(request: httpx.Request):
        body = json.loads(request.content)
        seen_payloads.append(body)
        return httpx.Response(200, json={"choices": [{
            "finish_reason": "stop",
            "message": {"content": "Decoupled budget verified.", "reasoning_content": "ok"},
        }]})

    adapter = OpenAICompatibleProvider(
        provider_name="deepseek", api_key="mock-key", transport=httpx.MockTransport(fake_deepseek_decoupled),
    )
    monkeypatch.setitem(model_router._providers, "deepseek", adapter)
    monkeypatch.setitem(model_router._metadata, "deepseek", ProviderMetadata(
        name="deepseek",
        privacy_status="cloud",
        default_model="deepseek-flash",
        reasoning_support={"deepseek-flash": "max"},
        tool_support={"deepseek-flash": "supported"},
        model_context_windows={"deepseek-flash": 1_048_576},
    ))

    # Build a ~50k-token session: 50k + 16,384 reserve = ~66k << 160k trigger,
    # whereas coupling with 131,072 max_tokens would have hit ~181k >= 160k!
    start = utc_now() - timedelta(minutes=20)
    sess_id = "decoupled-1m-50k-sess"
    test_db_session.add(SessionModel(id=sess_id))
    for i in range(10):
        test_db_session.add(MessageModel(
            id=f"dec-{i:02d}",
            session_id=sess_id,
            role="user" if i % 2 == 0 else "assistant",
            content=f"Turn {i}: " + ("alpha beta gamma delta epsilon " * 600),
            metadata_json={"privacy_policy": "public"},
            created_at=start + timedelta(seconds=i),
        ))
    await test_db_session.commit()

    monkeypatch.setattr(settings, "COMPACTION_MICRO_TOKEN_THRESHOLD", 60_000)
    monkeypatch.setattr(settings, "COMPACTION_SOFT_TOKEN_THRESHOLD", 160_000)
    monkeypatch.setattr(settings, "COMPACTION_TARGET_TOKEN_BUDGET", 50_000)

    resp = await async_client.post("/v1/chat", json={
        "session_id": sess_id,
        "message": "Continue without premature compaction.",
        "model_override": "deepseek:deepseek-flash",
        "reasoning_override": "high",
        "execution_constraints": {},
    })
    assert resp.status_code == 200, resp.text
    assert seen_payloads[-1]["max_tokens"] == 131_072
    events = (await async_client.get(f"/v1/runs/{resp.json()['run_id']}")).json()["events"]
    assert not [e for e in events if e["event_type"] == "context_compacted"]

    # Tight window clamping: when input leaves less headroom than request_max_tokens, clamp max_tokens cleanly
    monkeypatch.setitem(model_router._metadata, "deepseek", ProviderMetadata(
        name="deepseek",
        privacy_status="cloud",
        default_model="deepseek-flash",
        reasoning_support={"deepseek-flash": "max"},
        tool_support={"deepseek-flash": "supported"},
        model_context_windows={"deepseek-flash": 150_000},
    ))
    tight_sess = "decoupled-tight-clamp-sess"
    test_db_session.add(SessionModel(id=tight_sess))
    await test_db_session.commit()

    resp_tight = await async_client.post("/v1/chat", json={
        "session_id": tight_sess,
        "message": "Prompt: " + ("word " * 15_000),
        "model_override": "deepseek:deepseek-flash",
        "reasoning_override": "high",
        "execution_constraints": {},
    })
    assert resp_tight.status_code == 200, resp_tight.text
    tight_events = (await async_client.get(f"/v1/runs/{resp_tight.json()['run_id']}")).json()["events"]
    model_sel = next(e for e in tight_events if e["event_type"] == "model_selected")
    est_in = model_sel["payload"]["estimated_input_tokens"]
    sent_max = seen_payloads[-1]["max_tokens"]
    assert sent_max < 131_072
    assert est_in + sent_max <= 150_000
