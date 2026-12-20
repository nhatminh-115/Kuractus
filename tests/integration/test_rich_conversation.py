import json

import httpx
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid5

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.db.base import Base
from app.db.models import SessionModel
from app.models.base import ModelResponse, ToolCallRequest
from app.models.router import model_router
from app.tools.artifacts import CreateArtifactTool, ReadArtifactTool
from app.web_search.sources import WebSource, source_id

TARGET = "https://docs.python.org/3/library/asyncio.html"
SOURCE_ID = source_id(TARGET)
PAGE_TEXT = "Asyncio provides high-level APIs for concurrent code using async and await."
CHART = '{"type":"bar","labels":["Event loop","Thread pool"],"series":[{"name":"Examples","values":[2,3]}]}'
REPORT = '<h1>Async design</h1><details><summary>Evidence</summary><p>Python Library Reference</p></details>'


def queue_tool(name, call_id, arguments):
    provider = model_router.get_provider("mock")
    provider.queue_response(ModelResponse(
        tool_calls=[ToolCallRequest(id=call_id, name=name, arguments=arguments)], finish_reason="tool_calls",
    ))
    return provider


async def approve_until_complete(client, turn):
    decisions = []
    while turn.get("execution_status", turn.get("status")) == "waiting_for_approval" and len(decisions) < 5:
        approval = (await client.get(f"/v1/approvals/{turn['approval_id']}")).json()
        decisions.append(approval["tool_name"])
        response = await client.post(f"/v1/approvals/{turn['approval_id']}/decision", json={"decision": "approved"})
        assert response.status_code == 200, response.text
        turn = response.json()
    return decisions, turn


@pytest.fixture
def public_search(monkeypatch):
    calls = []
    reference = WebSource(
        source_id=SOURCE_ID, url=TARGET, domain="docs.python.org", title="Python Library Reference",
        retrieved_at=datetime.now(timezone.utc), evidence="snippet", provider="tavily", snippet="Concurrency in Python",
    )

    class Search:
        async def search(self, query):
            calls.append(("search", query.query))
            return [reference]

    class Fetch:
        async def fetch(self, url):
            calls.append(("fetch", url))
            return reference.model_copy(update={
                "evidence": "fetched", "provider": "public_page", "text_length": len(PAGE_TEXT),
            }), PAGE_TEXT

    monkeypatch.setattr("app.web_search.tools.configured_search_provider", lambda _: Search())
    monkeypatch.setattr("app.web_search.tools.PublicPageFetcher", Fetch)
    return calls


async def test_public_research_to_chart_and_artifact_persists_provenance(async_client, public_search):
    provider = queue_tool("prepare_task", "prepare", {
        "intent": "Research concurrency and save an interactive report", "complexity": "medium",
        "skills": ["web_research", "artifacts"],
    })
    queue_tool("web_search", "search", {"query": "Python asyncio official reference", "domains": ["python.org"]})
    queue_tool("web_fetch", "fetch", {"url": TARGET})
    queue_tool("create_artifact", "artifact", {
        "title": "Async design", "kind": "report", "format": "html", "content": REPORT,
    })
    final = f"# Async design\n\n[Python docs](cite:{SOURCE_ID})\n\n| Approach | Use |\n| - | - |\n| asyncio | IO |\n\n```chart\n{CHART}\n```"
    provider.queue_response(ModelResponse(content=final))
    request = {
        "session_id": "rich-report", "project_name": "Language Runtime", "message": "Check the current documentation and create a reusable comparison.",
        "client_turn_id": "rich-report-turn", "execution_constraints": {},
    }
    result = (await async_client.post("/v1/chat", json=request)).json()
    assert result["status"] == "completed" and result["approval_id"] is None
    assert result["response"] == final
    assert public_search == [("search", "Python asyncio official reference"), ("fetch", TARGET)]
    tools = {tool.name for tool in provider.call_history[1].tools}
    assert {"web_search", "web_fetch", "create_artifact"} <= tools and "research_search" not in tools
    assert any(PAGE_TEXT in message.content for message in provider.call_history[-1].messages)
    content = result["rich_content"]
    source, = content["sources"]
    assert source["source_id"] == SOURCE_ID and source["evidence"] == "fetched"
    assert source["snippet"] == "Concurrency in Python" and source["published_date"] is None
    artifact, = content["artifacts"]
    assert artifact["project_name"] == request["project_name"] and artifact["revision"] == 1
    assert len(artifact["sha256"]) == 64
    response = await async_client.get(f"/v1/sessions/rich-report/artifacts/{artifact['id']}")
    assert response.status_code == 200 and response.headers["content-type"].startswith("application/json")
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["content"] == REPORT and response.json()["sources"][0]["source_id"] == SOURCE_ID
    history = (await async_client.get("/v1/sessions/rich-report")).json()
    assert history["messages"][-1]["rich_content"] == content and history["messages"][-1]["content"] == final
    replay = (await async_client.post("/v1/chat", json=request)).json()
    assert replay["rich_content"] == content and len(public_search) == 2


async def test_conversation_blocks_local_only_external_search_even_if_the_model_calls_it(async_client, public_search):
    provider = queue_tool("prepare_task", "prepare", {
        "intent": "Explain search availability", "complexity": "simple", "skills": ["web_research"],
    })
    queue_tool("web_search", "blocked", {"query": "Local only contents"})
    provider.queue_response(ModelResponse(content="Web Search is blocked by the local-only policy."))
    response = (await async_client.post("/v1/chat", json={
        "session_id": "private-web", "message": "Keep this local. Check the public Internet if permitted.",
        "execution_constraints": {"local_only": True},
    })).json()
    assert response["status"] == "completed" and response["approval_id"] is None
    assert not public_search and response["rich_content"] is None
    assert not any(tool.name in {"web_fetch", "web_search"} for tool in provider.call_history[1].tools)
    assert response["tool_results"][0]["result"]["error_category"] == "permission_failure"


async def test_search_after_workspace_read_fails_closed(async_client, setup_test_workspace, public_search):
    (setup_test_workspace / "internal.txt").write_text("Private project observation", encoding="utf-8")
    provider = queue_tool("prepare_task", "prepare", {
        "intent": "Read workspace information", "complexity": "simple", "skills": ["writing", "web_research"],
    })
    queue_tool("read_workspace_file", "read", {"path": "internal.txt"})
    queue_tool("web_search", "blocked", {"query": "derived from the file"})
    provider.queue_response(ModelResponse(content="Workspace information stayed local."))
    response = (await async_client.post("/v1/chat", json={
        "session_id": "private-tool-data", "message": "Read the attached project file and explain it.",
        "execution_constraints": {},
    })).json()
    assert response["status"] == "completed" and not public_search
    assert response["tool_results"][0]["result"]["error_category"] == "permission_failure"

    provider = queue_tool("prepare_task", "next-request", {
        "intent": "Check inherited context privacy", "complexity": "simple", "skills": ["web_research"],
    })
    queue_tool("web_search", "still-blocked", {"query": "derived from the previous response"})
    provider.queue_response(ModelResponse(content="The previous turn contained workspace data."))
    later = (await async_client.post("/v1/chat", json={
        "session_id": "private-tool-data", "message": "Can you search using the earlier context?",
        "execution_constraints": {},
    })).json()
    assert later["status"] == "completed" and not public_search
    assert later["tool_results"][0]["result"]["error_category"] == "permission_failure"


async def test_artifact_reopens_after_new_database_connection_and_versions_conflict(tmp_path):
    url = f"sqlite+aiosqlite:///{(tmp_path / 'artifacts.sqlite3').as_posix()}"
    engine = create_async_engine(url)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    write = CreateArtifactTool()
    content = {"title": "Report", "kind": "report", "format": "markdown", "content": "# Report"}
    async with async_sessionmaker(engine, expire_on_commit=False)() as db:
        db.add_all([SessionModel(id="original", project_name="A"), SessionModel(id="linked", project_name="A"), SessionModel(id="elsewhere", project_name="B")])
        await db.commit()
        context = {"db": db, "session_id": "original", "run_id": "initial", "tool_call_id": "a", "privacy_policy": "public"}
        created = await write.execute(content, context)
        assert created.success
        first = created.metadata["artifact"]
        assert first["id"] == str(uuid5(NAMESPACE_URL, "kuractus:artifact:initial:a"))
        assert (await write.execute(content, context)).metadata["artifact"]["revision"] == 1
    await engine.dispose()

    engine = create_async_engine(url)
    async with async_sessionmaker(engine, expire_on_commit=False)() as db:
        context = {"db": db, "session_id": "linked", "run_id": "revision", "tool_call_id": "b", "privacy_policy": "public"}
        revision = await write.execute({**content, "content": "# Updated", "artifact_id": first["id"], "expected_revision": 1}, context)
        assert revision.success and revision.metadata["artifact"]["revision"] == 2
        assert revision.metadata["artifact"]["sha256"] != first["sha256"]
        stale = await write.execute({**content, "artifact_id": first["id"], "expected_revision": 1}, {**context, "tool_call_id": "c"})
        assert not stale.success and "revision conflict" in stale.error
        current = await ReadArtifactTool().execute({"artifact_id": first["id"]}, context)
        assert current.success and "# Updated" in current.output
        hidden = await ReadArtifactTool().execute({"artifact_id": first["id"]}, {**context, "session_id": "elsewhere"})
        assert not hidden.success and "# Updated" not in hidden.output
    await engine.dispose()


async def test_deepseek_thinking_resumes_from_sqlite_between_approved_tool_rounds(
    async_client, public_search, monkeypatch, tmp_path,
):
    from app.models.openai_provider import OpenAICompatibleProvider
    from app.models.routing_policy import ProviderMetadata
    from app.orchestrator.graph import close_checkpointer, init_checkpointer

    marker = "private chain of thought fixture"
    final = f"# Async design\n\n[Python docs](cite:{SOURCE_ID})"
    requests = []
    tools = [
        ("prepare_task", {"intent": "Check public evidence", "complexity": "simple", "skills": ["web_research", "artifacts"]}),
        ("web_search", {"query": "Python asyncio official reference"}),
        ("web_fetch", {"url": TARGET}),
        ("create_artifact", {"title": "DeepSeek report", "kind": "report", "format": "html", "content": REPORT}),
    ]

    async def completion(request):
        payload = json.loads(request.content)
        index = len(requests)
        requests.append(payload)
        assert payload["model"] == "deepseek-v4-pro"
        assert payload["reasoning_effort"] == "max"
        assistant = [item for item in payload["messages"] if item.get("tool_calls")]
        assert [item["reasoning_content"] for item in assistant] == [f"{marker} {i}" for i in range(index)]
        results = [item for item in payload["messages"] if item["role"] == "tool"]
        assert [item["tool_call_id"] for item in results] == [f"deepseek-call-{i}" for i in range(index)]
        assert all("reasoning_content" not in item for item in results)
        message = {"reasoning_content": f"{marker} {index}", "content": None}
        if index < len(tools):
            name, arguments = tools[index]
            message["tool_calls"] = [{
                "id": f"deepseek-call-{index}", "type": "function",
                "function": {"name": name, "arguments": json.dumps(arguments)},
            }]
        else:
            message["content"] = final
        return httpx.Response(200, json={"choices": [{
            "message": message, "finish_reason": "tool_calls" if index < len(tools) else "stop",
        }]})

    adapter = OpenAICompatibleProvider(provider_name="deepseek", api_key="mock-key", transport=httpx.MockTransport(completion))
    monkeypatch.setitem(model_router._providers, "deepseek", adapter)
    monkeypatch.setitem(model_router._metadata, "deepseek", ProviderMetadata(
        name="deepseek", privacy_status="cloud", default_model="deepseek-v4-pro",
        reasoning_support={"deepseek-v4-pro": "max"}, tool_support={"deepseek-v4-pro": "supported"},
    ))
    path = tmp_path / "durable.db"
    try:
        await init_checkpointer(path)
        response = await async_client.post("/v1/chat", json={
            "session_id": "deepseek-durable", "message": "Check current Python docs and create a report.",
            "model_override": "deepseek:deepseek-v4-pro", "reasoning_override": "max",
            "execution_constraints": {"approval_required": True},
        })
        assert response.status_code == 200, response.text
        turn = response.json()
        run_id = turn["run_id"]
        for tool_name in ("web_search", "web_fetch", "create_artifact"):
            assert marker not in json.dumps(turn)
            assert turn.get("execution_status", turn.get("status")) == "waiting_for_approval"
            approval = (await async_client.get(f"/v1/approvals/{turn['approval_id']}")).json()
            assert approval["tool_name"] == tool_name
            await close_checkpointer()
            await init_checkpointer(path)
            approved = await async_client.post(f"/v1/approvals/{turn['approval_id']}/decision", json={"decision": "approved"})
            assert approved.status_code == 200, approved.text
            turn = approved.json()
        assert len(requests) == 5
        assert turn["final_response"] == final
        assert turn["execution_status"] == "completed"
        artifact, = turn["rich_content"]["artifacts"]
        for url in ("/v1/sessions/deepseek-durable", f"/v1/runs/{run_id}", f"/v1/sessions/deepseek-durable/artifacts/{artifact['id']}"):
            response = await async_client.get(url)
            assert response.status_code == 200, response.text
            assert marker not in response.text and "reasoning_content" not in response.text
        assert marker not in json.dumps(turn)
    finally:
        await close_checkpointer()


@pytest.mark.parametrize("failure", [None, "connection", "timeout"])
async def test_deepseek_flash_continues_after_three_tavily_results(
    async_client, test_db_session, monkeypatch, failure,
):
    from app.memory.service import SQLMemoryService
    from app.models.openai_provider import OpenAICompatibleProvider
    from app.models.routing_policy import ProviderMetadata
    from app.web_search.provider import TavilySearch

    search_calls = []
    model_calls = []
    reasoning = "private inference fixture"
    key = "mock-model-key"
    session_id = "deepseek-tavily-follow-up"
    memory = SQLMemoryService(test_db_session)
    for index in range(6):
        await memory.save_message(
            session_id, "user" if index % 2 == 0 else "assistant", f"Earlier message {index}",
            metadata={"privacy_policy": "public"},
            deepseek_reasoning=f"{reasoning} from message {index}" if index % 2 else None,
        )

    async def search(request):
        body = json.loads(request.content)
        assert str(request.url) == "https://api.tavily.com/search"
        assert "include_domains_mode" not in body
        search_calls.append(body["query"])
        return httpx.Response(200, json={"results": [{
            "url": f"https://example.com/result-{len(search_calls)}",
            "title": f"Fixture evidence {len(search_calls)}", "content": "Public fixture snippet.",
        }]})

    monkeypatch.setattr("app.web_search.tools.configured_search_provider",
                        lambda _: TavilySearch("mock-search-key", transport=httpx.MockTransport(search)))

    def tool(name, identity, **arguments):
        return {"id": identity, "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}

    async def deepseek(request):
        body = json.loads(request.content)
        model_calls.append(body)
        assert body["model"] == "deepseek-flash" and body["reasoning_effort"] == "high"
        messages = body["messages"]
        previous = [message for message in messages if message["content"].startswith("Earlier message") and message["role"] == "assistant"]
        assert [message["reasoning_content"] for message in previous] == [f"{reasoning} from message {index}" for index in [1, 3, 5]]
        results = [message for message in messages if message["role"] == "tool"]
        message = {"content": None, "reasoning_content": f"{reasoning}: {len(results)}"}
        if not results:
            message["tool_calls"] = [tool(
                "prepare_task", "prepare", intent="Research public sources", complexity="complex",
                skills=["web_research", "research", "writing", "artifacts"],
                steps=[
                    {"action": "Collect public results", "check": "Three results returned", "tool_backed": True},
                    {"action": "Review results", "check": "Evidence inspected", "tool_backed": False},
                ],
            )]
        elif len(results) == 1:
            message["tool_calls"] = [tool("web_search", f"search-{index}", query=f"Public reference {index}") for index in range(1, 4)]
        elif len(results) == 4:
            assert [item["tool_call_id"] for item in results] == ["prepare", "search-1", "search-2", "search-3"]
            assert all(f"Fixture evidence {index}" in results[index]["content"] for index in range(1, 4))
            assert [item["reasoning_content"] for item in messages if item.get("tool_calls")] == [f"{reasoning}: 0", f"{reasoning}: 1"]
            if failure == "timeout":
                raise httpx.ReadTimeout(f"{key} {reasoning}", request=request)
            if failure == "connection" and len(model_calls) == 3:
                raise httpx.ConnectError(f"{key} {reasoning}", request=request)
            message["tool_calls"] = [
                tool("verify_task_step", "verify-1", step=1, status="verified", finding="Three results returned", observations=["search-1", "search-2", "search-3"]),
                tool("verify_task_step", "verify-2", step=2, status="verified", finding="Evidence inspected"),
            ]
        else:
            assert [item["tool_call_id"] for item in results][-2:] == ["verify-1", "verify-2"]
            message["content"] = "Public search continuation completed."
        return httpx.Response(200, headers={"x-request-id": "req-public-search"}, json={"choices": [{
            "message": message, "finish_reason": "tool_calls" if "tool_calls" in message else "stop",
        }]})

    adapter = OpenAICompatibleProvider(
        provider_name="deepseek", api_key=key, transport=httpx.MockTransport(deepseek), request_timeout_seconds=0.5,
    )
    monkeypatch.setitem(model_router._providers, "deepseek", adapter)
    monkeypatch.setitem(model_router._metadata, "deepseek", ProviderMetadata(
        name="deepseek", privacy_status="cloud", default_model="deepseek-flash",
        reasoning_support={"deepseek-flash": "max"}, tool_support={"deepseek-flash": "supported"},
        model_context_windows={"deepseek-flash": 1_048_576},
    ))

    turn = {
        "session_id": session_id, "client_turn_id": "public-search-turn", "message": "Find three public references.",
        "model_override": "deepseek:deepseek-flash", "reasoning_override": "high", "execution_constraints": {},
    }
    started = await async_client.post("/v1/chat", json=turn)
    result = started.json()
    if failure == "timeout":
        assert started.status_code == 502, started.text
        assert result["code"] == "ModelProviderError"
        assert result["details"]["failure_kind"] == "timeout"
        run_id = result["details"]["run_id"]
    else:
        assert started.status_code == 200, started.text
        run_id = result["run_id"]
        assert result["approval_id"] is None
        assert result["status"] == "completed"
        assert result["response"] == "Public search continuation completed."
    assert len(model_calls) == {"connection": 5, "timeout": 3, None: 4}[failure]
    if failure == "connection":
        assert model_calls[2] == model_calls[3]
    assert search_calls == [f"Public reference {index}" for index in range(1, 4)]
    replay = await async_client.post("/v1/chat", json=turn)
    assert replay.json()["run_id"] == run_id and len(search_calls) == 3
    run = await async_client.get(f"/v1/runs/{run_id}")
    assert reasoning not in run.text and key not in run.text and "Public reference" not in run.text
    events = run.json()["events"]
    invocation, = [
        item["payload"] for item in events
        if item["event_type"] == "model_invocation" and item["payload"]["round"] == 3
    ]
    assert invocation["round"] == 3 and invocation["model"] == "deepseek-flash"
    assert invocation["messages_count"] == len(model_calls[2]["messages"]) == 15
    assert model_calls[0]["messages"][0]["content"] == model_calls[2]["messages"][0]["content"]
    assert "Recorded plan status" in model_calls[2]["messages"][-1]["content"]
    assert invocation["tools_count"] == len(model_calls[2]["tools"]) == 15
    assert invocation["request_tool_calls"] == 4 and invocation["request_has_reasoning"]
    assert invocation["timeout_ms"] == 500 and invocation["retry_count"] == int(failure == "connection")
    if failure == "timeout":
        assert invocation["category"] == "timeout"
    else:
        assert invocation["status_code"] == 200 and invocation["provider_request_id"] == "req-public-search"
