"""Isolated test server for the built Conversation UI, with deterministic model and search fixtures."""

import asyncio
import json
import os
import socket
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

import httpx
import uvicorn


def fence(language: str, body: str) -> str:
    return "```" + language + "\n" + body + "\n```"


async def serve() -> None:
    # Fail closed before importing the app if the test launcher did not isolate storage.
    root = Path(os.environ["KURACTUS_BROWSER_TEST_DIR"])
    os.environ.update({
        "DATABASE_URL": f"sqlite+aiosqlite:///{(root / 'app.sqlite3').as_posix()}",
        "CHECKPOINT_DB_PATH": str(root / "checkpoints.sqlite3"),
        "AURA_WORKSPACE_ROOT": str(root / "workspace"),
        "MCP_CONFIG_PATH": str(root / "no-servers.json"),
        "DESKTOP_MODE": "false",
        "MODEL_PROVIDER": "deepseek",
        "DEEPSEEK_API_KEY": "test-deepseek-key",
        "EMBEDDING_PROVIDER": "disabled",
        "WEB_SEARCH_PROVIDER": "disabled",
        "TAVILY_API_KEY": "",
        "RESEARCH_PROVIDER_MODE": "offline",
    })

    from app.api.server import app
    from app.models.base import ModelResponse, ToolCallRequest
    from app.models.discovery import ModelCatalogResponse, ProviderEntry, model_discovery_service
    from app.models.openai_provider import OpenAICompatibleProvider
    from app.models.router import model_router
    from app.web_search import tools as web_tools
    from app.web_search.sources import WebSource, source_id

    async def skip_discovery(*args, **kwargs):
        return None

    async def mock_catalog(*args, **kwargs):
        return ModelCatalogResponse(providers=[ProviderEntry(
            id="deepseek", label="DeepSeek", kind="cloud", available=True,
            base_url="https://api.deepseek.com", privacy_status="cloud",
            models=[model_discovery_service._deepseek_entry("deepseek-flash", {})],
        )])

    model_discovery_service.register_discovered_providers = skip_discovery
    model_discovery_service.discover_all = mock_catalog
    completions = deque()

    async def deepseek_api(request):
        body = json.loads(request.content)
        assert body["model"] == "deepseek-flash"
        assert request.url.path == "/chat/completions"
        for message in body["messages"]:
            if message.get("tool_calls"):
                assert message["reasoning_content"] == "private browser reasoning fixture"
        if body["messages"][-1]["content"] == "Recover this branch turn":
            assert any(message.get("content", "").startswith("## Coroutine basics") for message in body["messages"])
            assert not any("Concurrency comparison" in message.get("content", "") for message in body["messages"])
            completion = ModelResponse(content="## Recovered branch response")
        else:
            completion = completions.popleft()
        response = {"content": completion.content, "reasoning_content": "private browser reasoning fixture"}
        if completion.tool_calls:
            response["tool_calls"] = [
                {"id": call.id, "type": "function", "function": {"name": call.name, "arguments": json.dumps(call.arguments)}}
                for call in completion.tool_calls
            ]
        return httpx.Response(200, json={"choices": [{"message": response, "finish_reason": completion.finish_reason}]})

    model_router.register_provider(OpenAICompatibleProvider(
        provider_name="deepseek", transport=httpx.MockTransport(deepseek_api),
    ))

    def tool(name, arguments, *, queue=completions.append):
        queue(ModelResponse(tool_calls=[
            ToolCallRequest(id=name, name=name, arguments=arguments),
        ], finish_reason="tool_calls"))

    url = "https://docs.python.org/3/library/asyncio.html"
    source = WebSource(
        source_id=source_id(url), title="Python Library Reference", url=url, domain="docs.python.org",
        snippet="Concurrency in Python", evidence="snippet", retrieved_at=datetime.now(timezone.utc), provider="tavily",
    )

    class Search:
        async def search(self, request):
            if request.query != "Python asyncio documentation":
                raise AssertionError("Unexpected outbound search")
            return [source]

    class Fetch:
        async def fetch(self, request_url):
            if request_url != url:
                raise AssertionError("Unexpected outbound fetch")
            return source.model_copy(update={"evidence": "fetched", "provider": "public_page"}), "Asyncio supports concurrency."

    web_tools.configured_search_provider = lambda _: Search()
    web_tools.PublicPageFetcher = Fetch
    completions.append(ModelResponse(content="## Coroutine basics\n\nA coroutine can **pause and resume**."))
    tool("prepare_task", {"intent": "Verify public documentation and create a report", "complexity": "medium", "skills": ["web_research", "artifacts"]})
    tool("web_search", {"query": "Python asyncio documentation"})
    tool("web_fetch", {"url": url})
    tool("create_artifact", {
        "title": "Latency explorer", "kind": "dashboard", "format": "html",
        "content": (
            '<h1>Latency dashboard</h1><label>Filter rows<input type="search" data-filter="results"></label>'
            '<button data-sort="results" data-column="1">Sort by ms</button>'
            '<table id="results"><thead><tr><th>Method</th><th>ms</th></tr></thead><tbody>'
            '<tr><td>Thread</td><td>8</td></tr><tr><td>Coroutine</td><td>3</td></tr></tbody></table>'
            '<label>First value<input id="a" type="number" value="2"></label>'
            '<label>Second value<input id="b" type="number" value="3"></label>'
            '<output data-operands="a b" data-operation="product"></output>'
            '<details><summary>Method</summary>Observed values</details>'
            '<img src="https://sandbox.invalid/pixel" onerror="window.untrusted = true">'
            '<script>window.untrusted = true</script><a href="https://sandbox.invalid/navigation">Outside</a>'
        ),
    })
    completions.append(ModelResponse(content="\n\n".join([
        f"# Concurrency comparison\n\nAsyncio supports concurrency. [Official docs](cite:{source.source_id}).",
        "| Approach | Illustrative ms |\n| --- | --- |\n| Coroutine | 3 |\n| Thread | 8 |",
        fence("python", "async def fetch():\n    return 3"),
        fence("chart", '{"type":"bar","title":"Illustrative latency","labels":["Coroutine","Thread"],"series":[{"name":"ms","values":[3,8]}]}'),
        fence("mermaid", "flowchart LR\n A[Caller] --> B[Event loop]"),
        fence("mermaid", "sequenceDiagram\n participant Client\n participant Scheduler\n Client->>Scheduler: Schedule work\n Scheduler-->>Client: Return"),
        fence("mermaid", "flowchart LR\n A -->"),
    ])))
    queue_local = model_router.get_provider("mock").queue_response
    tool("prepare_task", {"intent": "Check privacy scope", "complexity": "simple", "skills": ["web_research"]}, queue=queue_local)
    tool("web_search", {"query": "Sensitive workspace note"}, queue=queue_local)
    queue_local(ModelResponse(content="**Web Search blocked** by the local-only privacy policy."))

    tauri = Path("desktop/src-tauri/tauri.conf.json")
    csp = json.loads(tauri.read_text(encoding="utf-8"))["app"]["security"]["csp"]

    @app.middleware("http")
    async def desktop_csp(request, call_next):
        response = await call_next(request)
        if response.headers.get("content-type", "").startswith("text/html"):
            response.headers["Content-Security-Policy"] = csp
        return response

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(128)
        print(f"BROWSER_TEST_PORT={listener.getsockname()[1]}", flush=True)
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False))
        await server.serve(sockets=[listener])


if __name__ == "__main__":
    asyncio.run(serve())
