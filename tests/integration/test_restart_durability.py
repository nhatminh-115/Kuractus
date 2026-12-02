"""Integration test proving waiting approval survives complete application restart."""

from pathlib import Path
import aiosqlite
import pytest
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
from langgraph.graph import END, StateGraph
from langgraph.types import Command, interrupt
from sqlalchemy import select

from app.approvals.service import ApprovalService
from app.db.models import RunEventModel, RunStatus
from app.memory.service import SQLMemoryService
from app.memory.context_engineering import ContextItem
from app.models.router import model_router
from app.observability.tracer import TraceService
from app.orchestrator.graph import build_orchestrator_graph
from app.orchestrator.nodes import _build_model_messages
from app.orchestrator.state import AgentState
from app.tools.registry import tool_registry


@pytest.mark.asyncio
async def test_waiting_approval_survives_restart(test_db_session, setup_test_workspace: Path, tmp_path: Path):
    checkpoint_db = tmp_path / "durable_checkpoints.db"
    run_id = "restart-durability-run"
    session_id = "restart-durability-sess"
    target_file = setup_test_workspace / "durable_output.txt"

    mem_service = SQLMemoryService(test_db_session)
    appr_service = ApprovalService(test_db_session)
    trace_service = TraceService(test_db_session)

    # --- PROCESS LIFECYCLE 1: INITIAL RUN LEADING TO APPROVAL PAUSE ---
    conn1 = await aiosqlite.connect(str(checkpoint_db))
    cp1 = AsyncSqliteSaver(conn1)
    await cp1.setup()
    app1 = build_orchestrator_graph().compile(checkpointer=cp1)

    initial_state: AgentState = {
        "run_id": run_id,
        "session_id": session_id,
        "user_message": "Write persistent test to durable_output.txt",
        "messages": [],
        "retrieved_context": ["User preferences: durable checkpointing"],
        "context_candidates": [ContextItem(
            item_id="durable-note-1",
            source_type="manual_note",
            source_id="durable-note-1",
            scope="global",
            content="Durable context candidate survives process restart.",
            user_authored=True,
        ).model_dump(mode="json")],
        "current_plan": None,
        "tool_requests": [],
        "tool_results": [],
        "approval_id": None,
        "approval_state": "none",
        "execution_status": RunStatus.RUNNING.value,
        "errors": [],
        "final_response": None,
    }

    config = {
        "configurable": {
            "thread_id": run_id,
            "memory_service": mem_service,
            "approval_service": appr_service,
            "trace_service": trace_service,
            "tool_registry": tool_registry,
            "model_router": model_router,
        }
    }

    res1 = await app1.ainvoke(initial_state, config=config)
    assert "__interrupt__" in res1
    assert not target_file.exists()

    # SIMULATE CRASH / RESTART: Close connection and destroy graph instances
    await conn1.close()
    del app1
    del cp1
    del conn1

    # --- PROCESS LIFECYCLE 2: APPLICATION RESTARTED ---
    # Reconnect from clean state using the same on-disk checkpoint DB
    conn2 = await aiosqlite.connect(str(checkpoint_db))
    cp2 = AsyncSqliteSaver(conn2)
    await cp2.setup()
    app2 = build_orchestrator_graph().compile(checkpointer=cp2)

    # Verify snapshot can be retrieved directly from checkpointer
    saved_snapshot = await app2.aget_state(config)
    assert saved_snapshot is not None
    assert saved_snapshot.values["run_id"] == run_id
    assert saved_snapshot.values["retrieved_context"] == []
    assert len(saved_snapshot.values["tool_requests"]) == 1
    restored_candidates = saved_snapshot.values["context_candidates"]
    assert any(
        (candidate.item_id if isinstance(candidate, ContextItem) else candidate.get("item_id")) == "durable-note-1"
        for candidate in restored_candidates
    )
    assert any(
        "User preferences: durable checkpointing" in (
            candidate.content if isinstance(candidate, ContextItem) else candidate.get("content", "")
        )
        for candidate in restored_candidates
    )
    context_events = list((await test_db_session.execute(
        select(RunEventModel).where(
            RunEventModel.run_id == run_id,
            RunEventModel.event_type == "context_package_compiled",
        )
    )).scalars())
    assert context_events
    assert "durable-note-1" in context_events[-1].payload["selected_item_ids"]

    # Resume the SAME graph execution via Command(resume=...)
    res2 = await app2.ainvoke(Command(resume={"decision": "approved"}), config=config)

    assert res2["execution_status"] == RunStatus.COMPLETED.value
    assert target_file.exists()
    assert target_file.read_text(encoding="utf-8") == "persistent test"

    await conn2.close()



@pytest.mark.asyncio
async def test_deepseek_reasoning_state_survives_approval_checkpoint_and_restart(tmp_path: Path):
    checkpoint_db = tmp_path / "deepseek_reasoning_checkpoints.db"
    run_id = "deepseek-reasoning-restart"
    reasoning = "private checkpoint reasoning sentinel"
    deepseek_state = {
        "model": "deepseek-flash",
        "effort": "high",
        "reasoning_by_call_id": {"call-search-1": reasoning},
    }
    initial_state: AgentState = {
        "run_id": run_id,
        "session_id": "deepseek-reasoning-session",
        "user_message": "Search for release notes.",
        "messages": [
            {"role": "user", "content": "Search for release notes."},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [{
                    "id": "call-search-1",
                    "name": "web_search",
                    "arguments": {"query": "release notes"},
                }],
            },
            {
                "role": "tool",
                "name": "web_search",
                "tool_call_id": "call-search-1",
                "content": "One source found.",
            },
        ],
        "deepseek_tool_state": deepseek_state,
    }

    def approval_gate(_state: AgentState):
        interrupt("waiting for approval")
        return {}

    workflow = StateGraph(AgentState)
    workflow.add_node("approval_gate", approval_gate)
    workflow.set_entry_point("approval_gate")
    workflow.add_edge("approval_gate", END)

    config = {"configurable": {"thread_id": run_id}}

    conn1 = await aiosqlite.connect(str(checkpoint_db))
    cp1 = AsyncSqliteSaver(conn1)
    await cp1.setup()
    app1 = workflow.compile(checkpointer=cp1)
    paused = await app1.ainvoke(initial_state, config=config)
    assert "__interrupt__" in paused
    await conn1.close()

    conn2 = await aiosqlite.connect(str(checkpoint_db))
    cp2 = AsyncSqliteSaver(conn2)
    await cp2.setup()
    app2 = workflow.compile(checkpointer=cp2)
    snapshot = await app2.aget_state(config)
    assert snapshot is not None
    assert snapshot.values["deepseek_tool_state"] == deepseek_state

    restored_messages = _build_model_messages(snapshot.values)
    assistant = next(message for message in restored_messages if message.tool_calls)
    assert assistant.reasoning_content is not None
    assert assistant.reasoning_content.get_secret_value() == reasoning
    assert reasoning not in repr(assistant)
    assert reasoning not in assistant.model_dump_json()

    resumed = await app2.ainvoke(Command(resume="approved"), config=config)
    assert resumed["deepseek_tool_state"] == deepseek_state
    await conn2.close()
