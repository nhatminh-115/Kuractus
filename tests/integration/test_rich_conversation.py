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
    started = (await async_client.post("/v1/chat", json=request)).json()
    assert started["status"] == "waiting_for_approval" and not public_search
    decisions, result = await approve_until_complete(async_client, started)
    assert decisions == ["web_search", "web_fetch", "create_artifact"]
    assert result["execution_status"] == "completed" and result["final_response"] == final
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
