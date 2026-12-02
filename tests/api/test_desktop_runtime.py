import json

import httpx
import pytest
from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
from pydantic import SecretStr
from uuid import uuid4

from app.api.dependencies import get_memory_service
from app.api.server import create_app
from app.core.settings import settings
from app.db.models import MemoryModel
from app.db.session import get_db
from app.memory.embeddings.base import EmbeddingResult, EmbeddingUnavailableError
from app.memory.embeddings.router import EmbeddingRouter
from app.memory.embeddings.local_provider import LocalEmbeddingProvider
from app.memory.service import SQLMemoryService


def test_desktop_shutdown_route_is_registered_only_in_desktop_mode(monkeypatch):
    monkeypatch.setattr(settings, "DESKTOP_MODE", False)
    monkeypatch.setattr(settings, "AURA_API_TOKEN", None)
    browser_client = TestClient(create_app())
    assert browser_client.post("/v1/internal/desktop/shutdown").status_code == 404

    monkeypatch.setattr(settings, "DESKTOP_MODE", True)
    desktop_app = create_app()
    desktop_client = TestClient(desktop_app)
    response = desktop_client.post("/v1/internal/desktop/shutdown")

    assert response.status_code == 202
    assert response.json() == {"status": "shutting_down"}
    assert desktop_app.state.desktop_shutdown_event.is_set()


async def test_desktop_library_bytes_require_bearer_and_remain_available_with_the_reference(
    monkeypatch, tmp_path, test_db_session,
):
    monkeypatch.setattr(settings, "DESKTOP_MODE", True)
    monkeypatch.setattr(settings, "AURA_DESKTOP_LOCAL_DATA_DIR", tmp_path)
    token = "desktop-library-test-token-1234567890"
    monkeypatch.setattr(settings, "AURA_API_TOKEN", SecretStr(token))
    app = create_app()

    async def db():
        yield test_db_session

    app.dependency_overrides[get_db] = db
    file_id = str(uuid4())
    url = f"/v1/internal/desktop/library/{file_id}/blob"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.put(url, content=b"private")).status_code == 401
        client.headers["Authorization"] = f"Bearer {token}"
        assert (await client.head(url)).status_code == 404
        created = await client.post("/v1/workspace/library", json={
            "id": file_id, "name": "Notebook", "kind": "TXT", "collection": "Reference",
            "privacy_policy": "local_only",
        })
        assert created.json()["storage_status"] == "requires_original"
        assert (await client.put(url, content=b"private")).status_code == 204
        assert (await client.put(url, content=b"retry cannot replace bytes")).status_code == 204
        assert (await client.head(url)).status_code == 204
        assert (await client.get(url)).content == b"private"
        row = (await client.get("/v1/workspace/library")).json()[0]
        assert row["storage_status"] == "desktop"
        assert row["privacy_policy"] == "local_only"
        assert (await client.delete(url)).status_code == 409


async def test_desktop_memory_reindex_keeps_old_data_on_failure_and_resumes_in_batches(
    monkeypatch, test_db_session,
):
    monkeypatch.setattr(settings, "DESKTOP_MODE", True)
    monkeypatch.setattr(settings, "AURA_API_TOKEN", None)
    app = create_app()

    class TestLocalModel(LocalEmbeddingProvider):
        fail = True

        async def embed(self, request):
            if self.fail:
                raise EmbeddingUnavailableError("Model unavailable.")
            return EmbeddingResult(
                model=self.model_name, dimension=self.dimension,
                embeddings=[[1.0, *([0.0] * (self.dimension - 1))] for _ in request.texts],
            )

    provider = TestLocalModel(None)
    service = SQLMemoryService(test_db_session, router=EmbeddingRouter({"local": provider}, default_provider="local"))
    record = MemoryModel(
        id="legacy-private-memory", memory_type="semantic", content="private memory",
        embedding=[1.0, 0.0], embedding_model="text-embedding-3-small", embedding_dim=2,
        is_active=True, metadata_json={"privacy_policy": "local_only"},
    )
    test_db_session.add(record)
    await test_db_session.commit()

    async def db():
        yield test_db_session

    app.dependency_overrides[get_db] = db
    app.dependency_overrides[get_memory_service] = lambda: service
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        path = "/v1/internal/desktop/memory/reembed?batch_size=1"
        assert (await client.post(path)).status_code == 503
        await test_db_session.refresh(record)
        assert record.embedding == [1.0, 0.0]
        provider.fail = False
        result = (await client.post(path)).json()
        assert result == {"model": provider.model_name, "updated": 1, "remaining": 0}
        await test_db_session.refresh(record)
        assert record.content == "private memory"
        assert record.metadata_json["privacy_policy"] == "local_only"
        assert len(record.embedding) == 384
        assert (await client.post(path)).json()["updated"] == 0


@pytest.mark.parametrize(("outcome", "expected"), [
    (200, 200),
    (400, 502),
    (401, 502),
    (422, 502),
    (429, 429),
    (432, 402),
    (433, 402),
    (434, 503),
    (503, 503),
    ("malformed", 502),
    ("timeout", 504),
])
def test_desktop_tavily_connection_is_authenticated_and_sanitized(monkeypatch, outcome, expected):
    from app.web_search.provider import TavilySearch
    from app.api.routes import desktop

    token = "desktop-only-test-token-0123456789"
    secret = "mock-tavily-secret"
    endpoint = "/v1/internal/desktop/web-search/test"
    calls = []

    async def public_search(request):
        calls.append(request)
        assert str(request.url) == "https://api.tavily.com/search"
        assert request.headers["authorization"] == f"Bearer {secret}"
        payload = json.loads(request.content)
        assert payload["query"] == "NASA Voyager mission"
        assert payload["max_results"] == 1
        assert not payload["include_raw_content"]
        if outcome == "timeout":
            raise httpx.ReadTimeout(secret, request=request)
        if outcome == "malformed":
            return httpx.Response(200, text=secret)
        if outcome != 200:
            return httpx.Response(outcome, text=secret)
        return httpx.Response(200, json={"results": [
            {"url": "https://science.nasa.gov/mission/voyager/", "title": secret, "content": secret},
        ]})

    def configured(config):
        if config.WEB_SEARCH_PROVIDER == "tavily" and config.TAVILY_API_KEY:
            return TavilySearch(config.TAVILY_API_KEY.get_secret_value(), transport=httpx.MockTransport(public_search))
        return None

    monkeypatch.setattr(desktop, "configured_search_provider", configured)
    monkeypatch.setattr(settings, "DESKTOP_MODE", False)
    monkeypatch.setattr(settings, "AURA_API_TOKEN", None)
    assert TestClient(create_app()).post(endpoint).status_code == 404
    monkeypatch.setattr(settings, "DESKTOP_MODE", True)
    assert TestClient(create_app()).post(endpoint).status_code == 404
    monkeypatch.setattr(settings, "AURA_API_TOKEN", SecretStr(token))
    monkeypatch.setattr(settings, "WEB_SEARCH_PROVIDER", "disabled")
    monkeypatch.setattr(settings, "TAVILY_API_KEY", SecretStr(secret))
    client = TestClient(create_app())
    bearer = {"Authorization": f"Bearer {token}"}
    assert client.post(endpoint).status_code == 401
    assert client.post(endpoint, headers=bearer).status_code == 409
    assert not calls
    monkeypatch.setattr(settings, "WEB_SEARCH_PROVIDER", "tavily")
    response = client.post(endpoint, headers=bearer)
    assert response.status_code == expected
    assert secret not in response.text and len(calls) == 1
    if expected == 200:
        assert response.json() == {"success": True, "result_count": 1}
