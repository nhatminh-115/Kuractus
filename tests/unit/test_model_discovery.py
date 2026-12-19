"""Unit tests for dynamic model discovery, provider generalization, and routing policies."""

import inspect
import json
import ssl
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import SecretStr

from app.api.server import create_app
from app.core.settings import settings
from app.models.base import RoutingContext
from app.models.discovery import (
    ModelCatalogResponse,
    ModelDiscoveryService,
    ProviderEntry,
    infer_tool_support,
    model_discovery_service,
)
from app.models.mock_provider import MockModelProvider
from app.models.openai_provider import OpenAICompatibleProvider
from app.models.router import ModelRouter
from app.models.routing_policy import DeterministicRoutingPolicy, ProviderMetadata


class FakeStreamingResponse:
    def __init__(self, status_code, payload):
        self.status_code = status_code
        self.body = payload if isinstance(payload, bytes) else json.dumps(payload).encode("utf-8")

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False

    async def aiter_bytes(self, chunk_size=65536):
        for offset in range(0, len(self.body), chunk_size):
            yield self.body[offset : offset + chunk_size]


@pytest.mark.asyncio
async def test_ollama_discovery_conservative_classification():
    """Ollama discovery strictly classifies tool support using metadata and probes, not name heuristics."""
    svc = ModelDiscoveryService()

    fake_tags = {
        "models": [
            # Model with explicit capability metadata reported by runtime
            {"name": "llama3.2:3b", "model": "llama3.2:3b", "capabilities": ["tools"]},
            # Model without explicit capability metadata -> must be unknown despite "mistral" name
            {"name": "mistral:7b", "model": "mistral:7b"},
            # Model with explicit unsupported metadata
            {"name": "tinyllama:latest", "model": "tinyllama:latest", "tools": False},
        ]
    }

    mock_resp = FakeStreamingResponse(200, fake_tags)

    with patch("httpx.AsyncClient.stream", return_value=mock_resp):
        res = await svc.discover_ollama()

    assert res.id == "ollama"
    assert res.available is True
    assert len(res.models) == 3
    model_map = {m.id: m for m in res.models}
    # Explicit capability -> supported
    assert model_map["llama3.2:3b"].tool_support == "supported"
    # No explicit capability -> unknown (no name-based assumption)
    assert model_map["mistral:7b"].tool_support == "unknown"
    # Explicit false -> unsupported
    assert model_map["tinyllama:latest"].tool_support == "unsupported"


@pytest.mark.asyncio
async def test_lmstudio_discovery_bounds_provider_json(monkeypatch):
    monkeypatch.setattr("app.models.discovery.MAX_PROVIDER_JSON_RESPONSE_BYTES", 8)
    response = FakeStreamingResponse(200, {"data": [{"id": "too-large"}]})

    with patch("httpx.AsyncClient.stream", return_value=response):
        result = await ModelDiscoveryService().discover_lmstudio()

    assert result.available is False
    assert result.models == []


@pytest.mark.asyncio
async def test_lmstudio_discovery_caps_models_exposed(monkeypatch):
    monkeypatch.setattr("app.models.discovery.MAX_DISCOVERED_MODELS", 2)
    response = FakeStreamingResponse(
        200,
        {"data": [{"id": "one"}, {"id": "two"}, {"id": "three"}]},
    )

    with patch("httpx.AsyncClient.stream", return_value=response):
        result = await ModelDiscoveryService().discover_lmstudio()

    assert [model.id for model in result.models] == ["one", "two"]


@pytest.mark.asyncio
async def test_ollama_unavailable():
    """Ollama being offline returns available=False without raising an exception."""
    svc = ModelDiscoveryService()

    with patch("httpx.AsyncClient.stream", side_effect=httpx.ConnectError("Connection refused")):
        res = await svc.discover_ollama()

    assert res.id == "ollama"
    assert res.available is False
    assert len(res.models) == 0


@pytest.mark.asyncio
async def test_lmstudio_discovery_conservative_classification():
    """LM Studio discovery classifies explicitly or defaults to unknown without heuristics."""
    svc = ModelDiscoveryService()

    fake_models = {
        "data": [
            {"id": "qwen2.5-7b-instruct", "object": "model", "capabilities": ["tool_calls"]},
            {"id": "phi-3-mini", "object": "model"},
        ]
    }

    mock_resp = FakeStreamingResponse(200, fake_models)

    with patch("httpx.AsyncClient.stream", return_value=mock_resp):
        res = await svc.discover_lmstudio()

    assert res.id == "lmstudio"
    assert res.available is True
    assert len(res.models) == 2
    model_map = {m.id: m for m in res.models}
    assert model_map["qwen2.5-7b-instruct"].tool_support == "supported"
    assert model_map["phi-3-mini"].tool_support == "unknown"


@pytest.mark.asyncio
async def test_lmstudio_unavailable():
    """LM Studio being offline returns available=False without crashing."""
    svc = ModelDiscoveryService()

    with patch("httpx.AsyncClient.stream", side_effect=httpx.ConnectTimeout("Timed out")):
        res = await svc.discover_lmstudio()

    assert res.id == "lmstudio"
    assert res.available is False
    assert len(res.models) == 0


@pytest.mark.asyncio
async def test_discovery_uses_configured_local_provider_urls(monkeypatch):
    svc = ModelDiscoveryService()
    monkeypatch.setattr(settings, "OLLAMA_BASE_URL", "http://ollama-host:11434/v1")
    monkeypatch.setattr(settings, "LMSTUDIO_BASE_URL", "http://studio-host:1234/v1")
    local_provider = ProviderEntry(
        id="ollama", label="Ollama", kind="local", available=False,
        base_url="http://ollama-host:11434/v1",
    )
    ollama = AsyncMock(return_value=local_provider)
    lmstudio = AsyncMock(return_value=local_provider.model_copy(update={"id": "lmstudio", "base_url": "http://studio-host:1234/v1"}))
    with patch.object(svc, "discover_ollama", new=ollama), patch.object(svc, "discover_lmstudio", new=lmstudio):
        await svc.discover_all()
    ollama.assert_awaited_once_with("http://ollama-host:11434/v1")
    lmstudio.assert_awaited_once_with("http://studio-host:1234/v1")


def test_openai_catalog_is_unavailable_without_a_real_configured_value(monkeypatch):
    svc = ModelDiscoveryService()
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "  ")
    entry = svc.get_cloud_openai()
    assert entry.available is False
    assert entry.models == []


@pytest.mark.asyncio
async def test_configured_cloud_provider_models_are_discovered_from_the_authenticated_catalog(monkeypatch):
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "test-secret")
    monkeypatch.setattr(settings, "OPENAI_BASE_URL", "https://api.example.test/v1")
    response = FakeStreamingResponse(200, {"data": [{"id": "model-alpha"}, {"id": "model-beta"}, {"name": "missing-id"}]})

    with patch("httpx.AsyncClient.stream", return_value=response) as stream:
        entry = await ModelDiscoveryService().discover_cloud_openai()

    assert entry.available is True
    assert [model.id for model in entry.models] == ["model-alpha", "model-beta"]
    assert stream.call_args.kwargs["headers"] == {"Authorization": "Bearer test-secret"}


@pytest.mark.asyncio
async def test_configured_cloud_provider_is_unavailable_when_endpoint_rejects_credentials(monkeypatch):
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "invalid-secret")
    monkeypatch.setattr(settings, "OPENAI_BASE_URL", "https://api.example.test/v1")
    with patch("httpx.AsyncClient.stream", return_value=FakeStreamingResponse(401, {"error": "unauthorized"})):
        entry = await ModelDiscoveryService().discover_cloud_openai()

    assert entry.available is False
    assert entry.models == []


def test_openai_compatible_provider_names_do_not_collide():
    """Multiple OpenAICompatibleProvider instances with distinct names co-exist without collision."""
    prov_openai = OpenAICompatibleProvider(provider_name="openai")
    prov_ollama = OpenAICompatibleProvider(provider_name="ollama", base_url="http://127.0.0.1:11434/v1")
    prov_lmstudio = OpenAICompatibleProvider(provider_name="lmstudio", base_url="http://127.0.0.1:1234/v1")

    assert prov_openai.name == "openai"
    assert prov_ollama.name == "ollama"
    assert prov_lmstudio.name == "lmstudio"

    router = ModelRouter()
    router.register_provider(prov_openai)
    router.register_provider(prov_ollama)
    router.register_provider(prov_lmstudio)

    assert router.get_provider("openai").name == "openai"
    assert router.get_provider("ollama").name == "ollama"
    assert router.get_provider("lmstudio").name == "lmstudio"


def test_explicit_routing_and_zero_cloud_fallback():
    """Selecting an explicit local provider routes to it, and errors rather than falling back to cloud."""
    router = ModelRouter()
    policy = DeterministicRoutingPolicy()

    # Register local Ollama
    router.register_provider(
        OpenAICompatibleProvider(provider_name="ollama"),
        ProviderMetadata(
            name="ollama",
            capabilities=["general", "code", "local"],
            privacy_status="local",
            default_model="llama3.2:3b",
            models=["llama3.2:3b"],
            allow_arbitrary_models=True,
            tool_support={"llama3.2:3b": "supported"},
        ),
    )

    # Register cloud OpenAI
    router.register_provider(
        OpenAICompatibleProvider(provider_name="openai"),
        ProviderMetadata(
            name="openai",
            capabilities=["general", "code", "cloud"],
            privacy_status="cloud",
            default_model="gpt-4o",
            models=["gpt-4o"],
        ),
    )

    # 1. Successful local routing
    ctx_local = RoutingContext(explicit_model_override="ollama:llama3.2:3b")
    _, sel_local = router.select_model_for_task(ctx_local)
    assert sel_local.provider_name == "ollama"
    assert sel_local.model_name == "llama3.2:3b"
    assert sel_local.reason == "explicit_model_override"

    from app.core.errors import ModelUnavailable
    # 2. Unavailable local provider must raise error, NOT fall back to OpenAI
    ctx_missing_local = RoutingContext(explicit_model_override="lmstudio:nonexistent")
    with pytest.raises(ModelUnavailable, match="provider 'lmstudio' is not available"):
        router.select_model_for_task(ctx_missing_local)

    # 3. Successful cloud routing
    ctx_cloud = RoutingContext(explicit_model_override="openai:gpt-4o")
    _, sel_cloud = router.select_model_for_task(ctx_cloud)
    assert sel_cloud.provider_name == "openai"
    assert sel_cloud.model_name == "gpt-4o"


def test_unsupported_tool_capability_rejection():
    """If execution requires tools and model is known to be unsupported, raises clean error."""
    router = ModelRouter()
    router.register_provider(
        OpenAICompatibleProvider(provider_name="ollama"),
        ProviderMetadata(
            name="ollama",
            privacy_status="local",
            default_model="chat-only-model",
            models=["chat-only-model"],
            allow_arbitrary_models=True,
            tool_support={"chat-only-model": "unsupported"},
        ),
    )

    ctx = RoutingContext(
        explicit_model_override="ollama:chat-only-model",
        requires_tools=True,
    )

    from app.core.errors import ModelCapabilityMismatch
    with pytest.raises(ModelCapabilityMismatch, match="Selected override model cannot satisfy required agent/tool capability"):
        router.select_model_for_task(ctx)


@pytest.mark.asyncio
async def test_models_api_never_exposes_credentials():
    """GET /v1/models returns catalog with tool support but zero credentials or auth tokens."""
    app = create_app()
    transport = ASGITransport(app=app)

    async with AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.get("/v1/models")
        assert resp.status_code == 200
        data = resp.json()
        assert "providers" in data

        body_str = resp.text.lower()
        # Verify no secret keywords leaked
        assert "api_key" not in body_str
        assert "authorization" not in body_str
        assert "bearer" not in body_str
        assert "dummy-key" not in body_str

        # Check provider structure
        for prov in data["providers"]:
            assert "id" in prov
            assert "label" in prov
            assert "kind" in prov
            assert "available" in prov
            assert "models" in prov
            for m in prov["models"]:
                assert "id" in m
                assert "tool_support" in m
                assert m["tool_support"] in {"supported", "unsupported", "unknown"}
                assert m.get("reasoning_support", "unknown") in {"instant", "low", "medium", "high", "max", "fixed_by_model", "unsupported", "unknown"}
                assert "vision_support" in m and "structured_output_support" in m


@pytest.mark.asyncio
async def test_models_api_redacts_credentials_embedded_in_provider_base_urls(monkeypatch):
    configured_url = (
        "https://aura-user:private-password@model-host.internal/v1"
        "?api_key=query-secret&region=us&access_token=access-secret"
        "&X-Amz-Signature=sig-secret#private-fragment"
    )
    catalog = ModelCatalogResponse(providers=[ProviderEntry(
        id="ollama",
        label="Ollama",
        kind="local",
        available=False,
        base_url=configured_url,
        privacy_status="local",
    )])
    monkeypatch.setattr(
        "app.api.routes.models.model_discovery_service.discover_all",
        AsyncMock(return_value=catalog),
    )
    monkeypatch.setattr(
        "app.api.routes.models.model_discovery_service.register_discovered_providers",
        AsyncMock(return_value=catalog),
    )

    app = create_app()
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/v1/models")

    assert response.status_code == 200
    data = response.json()
    assert data["providers"][0]["base_url"] == (
        "https://model-host.internal/v1"
        "?api_key=%5BREDACTED%5D&region=us&access_token=%5BREDACTED%5D"
        "&X-Amz-Signature=%5BREDACTED%5D"
    )
    for secret in ("aura-user", "private-password", "query-secret", "access-secret", "sig-secret", "private-fragment"):
        assert secret not in response.text


@pytest.mark.asyncio
async def test_capability_probe_endpoint(monkeypatch):
    app = create_app()
    transport = ASGITransport(app=app)

    async with AsyncClient(transport=transport, base_url="http://test") as client:
        cloud = await client.post(
            "/v1/models/probe",
            json={"provider_id": "openai", "model_id": "gpt-4o"},
        )
        assert cloud.status_code == 200
        assert cloud.json()["tool_support"] == "supported"

        private_diagnostic = "private runtime body token=probe-secret"

        class FakeProviderClient:
            def __init__(self, **_kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return None

            def stream(self, *_args, **_kwargs):
                return FakeStreamingResponse(400, {"error": {"message": private_diagnostic}})

        monkeypatch.setattr("app.models.discovery.httpx.AsyncClient", FakeProviderClient)
        rejected = await client.post(
            "/v1/models/probe",
            json={"provider_id": "ollama", "model_id": "test-model"},
        )

        assert rejected.status_code == 200
        assert rejected.json()["tool_support"] == "unknown"
        assert private_diagnostic not in rejected.text


@pytest.mark.asyncio
async def test_probe_oversized_response_remains_unknown(monkeypatch):
    monkeypatch.setattr("app.models.discovery.MAX_CAPABILITY_PROBE_RESPONSE_BYTES", 8)
    response = FakeStreamingResponse(
        200,
        {"choices": [{"message": {"tool_calls": [{"id": "call"}]}}]},
    )

    with patch("httpx.AsyncClient.stream", return_value=response):
        result = await ModelDiscoveryService().probe_model_capability("ollama", "test-model")

    assert result.tool_support == "unknown"
    assert "oversized" in result.details.lower()


@pytest.mark.asyncio
async def test_probe_connection_failure_yields_unknown_not_unsupported():
    svc = ModelDiscoveryService()
    private_diagnostic = "https://local.example/models?token=probe-secret"

    with patch(
        "httpx.AsyncClient.stream",
        side_effect=httpx.ConnectTimeout(f"Connection timed out: {private_diagnostic}"),
    ):
        res = await svc.probe_model_capability("ollama", "test-model")

    assert res.tool_support == "unknown"
    assert "timed out" in res.details.lower() or "connection" in res.details.lower()
    assert private_diagnostic not in res.details


@pytest.mark.asyncio
async def test_probe_http_400_is_ambiguous_and_does_not_expose_provider_body():
    svc = ModelDiscoveryService()
    private_diagnostic = "private runtime body token=probe-secret"
    fake_resp = FakeStreamingResponse(400, {"error": {"message": private_diagnostic}})

    with patch("httpx.AsyncClient.stream", return_value=fake_resp):
        result = await svc.probe_model_capability("ollama", "test-model")

    assert result.tool_support == "unknown"
    assert "unknown" in result.details.lower()
    assert private_diagnostic not in result.details


@pytest.mark.asyncio
async def test_unexpected_probe_failure_does_not_expose_exception_text():
    svc = ModelDiscoveryService()
    private_diagnostic = "unexpected private provider diagnostic"

    with patch("httpx.AsyncClient.stream", side_effect=RuntimeError(private_diagnostic)):
        result = await svc.probe_model_capability("ollama", "test-model")

    assert result.tool_support == "unknown"
    assert "failed unexpectedly" in result.details.lower()
    assert private_diagnostic not in result.details


@pytest.mark.asyncio
async def test_probe_success_without_tool_calls_remains_unknown():
    svc = ModelDiscoveryService()
    fake_resp = FakeStreamingResponse(
        200,
        {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": "I cannot call functions.",
                    }
                }
            ]
        },
    )

    with patch("httpx.AsyncClient.stream", return_value=fake_resp):
        res = await svc.probe_model_capability("ollama", "chat-only-model")

    assert res.tool_support == "unknown"
    assert "without a tool call" in res.details.lower()


@pytest.mark.asyncio
async def test_probe_success_with_tool_calls_yields_supported():
    svc = ModelDiscoveryService()
    fake_resp = FakeStreamingResponse(
        200,
        {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "tool_calls": [
                            {
                                "id": "call_123",
                                "type": "function",
                                "function": {"name": "probe_test", "arguments": '{"status":"ok"}'},
                            }
                        ],
                    }
                }
            ]
        },
    )

    with patch("httpx.AsyncClient.stream", return_value=fake_resp):
        res = await svc.probe_model_capability("ollama", "tool-capable-model")

    assert res.tool_support == "supported"
    tags = FakeStreamingResponse(200, {"models": [{"name": "tool-capable-model"}]})
    with patch("httpx.AsyncClient.stream", return_value=tags):
        assert (await svc.discover_ollama()).models[0].tool_support == "supported"
        assert (await svc.discover_ollama("http://127.0.0.1:9999/v1")).models[0].tool_support == "unknown"


@pytest.mark.asyncio
async def test_no_redundant_discovery_on_get_and_refresh():
    """GET /v1/models and POST /v1/models/refresh execute exactly one discovery snapshot per call."""
    app = create_app()
    transport = ASGITransport(app=app)

    with patch("app.models.discovery.model_discovery_service.discover_all", wraps=model_discovery_service.discover_all) as mock_discover:
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            # 1. GET /v1/models
            resp1 = await client.get("/v1/models")
            assert resp1.status_code == 200
            assert mock_discover.call_count == 1

            # 2. POST /v1/models/refresh
            mock_discover.reset_mock()
            resp2 = await client.post("/v1/models/refresh")
            assert resp2.status_code == 200
            assert mock_discover.call_count == 1


def test_cloud_discovery_default_timeout_is_15_seconds():
    assert inspect.signature(ModelDiscoveryService.discover_cloud_openai).parameters["timeout"].default == 15.0
    assert inspect.signature(ModelDiscoveryService.discover_anthropic).parameters["timeout"].default == 15.0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "transient",
    [
        httpx.ConnectTimeout("private-timeout-url"),
        httpx.ReadTimeout("private-read-timeout-url"),
        httpx.ConnectError("private-connect-error-url"),
        httpx.RemoteProtocolError("private-protocol-error"),
        503,
        429,
    ],
)
async def test_discover_cloud_openai_retries_transient_failures_and_succeeds(monkeypatch, transient):
    monkeypatch.setattr(settings, "MODEL_PROVIDER", "deepseek")
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", SecretStr("sk-deepseek-retry-secret"))
    sleep_mock = AsyncMock()
    monkeypatch.setattr("app.models.discovery.asyncio.sleep", sleep_mock)

    attempts = 0

    async def api(_request):
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            if isinstance(transient, int):
                return httpx.Response(transient, json={"error": "transient upstream"})
            raise transient
        return httpx.Response(200, json={"data": [{"id": "deepseek-flash"}, {"id": "deepseek-v4-pro"}]})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        "app.models.discovery.httpx.AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(api), **kw),
    )

    entry = await ModelDiscoveryService().discover_cloud_openai()

    assert attempts == 3
    assert sleep_mock.await_count == 2
    for call in sleep_mock.await_args_list:
        assert 0.2 <= call.args[0] <= 0.6
    assert entry.available is True
    assert entry.diagnostic is None
    assert [model.id for model in entry.models] == ["deepseek-flash", "deepseek-v4-pro"]


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [400, 401, 402, 403, 404, 422])
async def test_discover_cloud_openai_does_not_retry_non_retryable_statuses(monkeypatch, status_code):
    monkeypatch.setattr(settings, "MODEL_PROVIDER", "deepseek")
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", SecretStr("sk-deepseek-noretry"))
    sleep_mock = AsyncMock()
    monkeypatch.setattr("app.models.discovery.asyncio.sleep", sleep_mock)

    attempts = 0

    async def api(_request):
        nonlocal attempts
        attempts += 1
        return httpx.Response(status_code, json={"error": {"message": "raw provider secret body"}})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        "app.models.discovery.httpx.AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(api), **kw),
    )

    entry = await ModelDiscoveryService().discover_cloud_openai()

    assert attempts == 1
    assert sleep_mock.await_count == 0
    assert entry.available is False
    assert entry.models == []
    assert entry.diagnostic is not None
    assert entry.diagnostic.failure_kind == "http_status"
    assert entry.diagnostic.status_code == status_code
    assert "raw provider secret body" not in entry.model_dump_json()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("outcome", "expected_kind", "expected_category", "expected_status", "expected_transport"),
    [
        (401, "http_status", "authentication", 401, None),
        (402, "http_status", "billing", 402, None),
        (503, "http_status", "upstream", 503, None),
        ("ReadTimeout", "timeout", "timeout", None, "ReadTimeout"),
        ("ConnectError", "connection", "connection", None, "ConnectError"),
    ],
)
async def test_discover_cloud_openai_populates_allowlisted_diagnostics_without_leaks(
    monkeypatch, outcome, expected_kind, expected_category, expected_status, expected_transport
):
    secret_key = "sk-deepseek-sensitive-key"
    raw_secret_detail = f"sensitive upstream detail token={secret_key}"
    monkeypatch.setattr(settings, "MODEL_PROVIDER", "deepseek")
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", SecretStr(secret_key))
    monkeypatch.setattr("app.models.discovery.asyncio.sleep", AsyncMock())
    logger_mock = MagicMock()
    monkeypatch.setattr("app.models.discovery.logger", logger_mock)

    async def api(request):
        if outcome == "ReadTimeout":
            raise httpx.ReadTimeout(raw_secret_detail, request=request)
        if outcome == "ConnectError":
            raise httpx.ConnectError(raw_secret_detail, request=request)
        return httpx.Response(outcome, json={"error": {"message": raw_secret_detail}})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        "app.models.discovery.httpx.AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(api), **kw),
    )

    entry = await ModelDiscoveryService().discover_cloud_openai()

    assert entry.available is False
    assert entry.models == []
    assert entry.diagnostic is not None
    assert entry.diagnostic.failure_kind == expected_kind
    assert entry.diagnostic.category == expected_category
    assert entry.diagnostic.status_code == expected_status
    assert entry.diagnostic.transport_error_type == expected_transport
    assert entry.diagnostic.message

    dumped = entry.model_dump_json()
    assert secret_key not in dumped
    assert raw_secret_detail not in dumped

    assert logger_mock.warning.called
    logged = repr(logger_mock.warning.call_args_list)
    assert secret_key not in logged
    assert raw_secret_detail not in logged


@pytest.mark.asyncio
async def test_discover_anthropic_retries_529_and_surfaces_safe_diagnostic_on_401(monkeypatch):
    secret_key = "sk-ant-sensitive-key"
    monkeypatch.setattr(settings, "ANTHROPIC_API_KEY", secret_key)
    monkeypatch.setattr("app.models.discovery.asyncio.sleep", AsyncMock())

    attempts = 0

    async def api_retry(_request):
        nonlocal attempts
        attempts += 1
        if attempts < 2:
            return httpx.Response(529, json={"error": "overloaded"})
        return httpx.Response(200, json={"data": [{"id": "claude-sonnet-4-6", "display_name": "Claude Sonnet 4.6"}]})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        "app.models.discovery.httpx.AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(api_retry), **kw),
    )
    service = ModelDiscoveryService()
    recovered = await service.discover_anthropic()
    assert attempts == 2
    assert recovered.available is True
    assert recovered.diagnostic is None

    async def api_401(_request):
        return httpx.Response(401, json={"error": {"message": f"bad key {secret_key}"}})

    monkeypatch.setattr(
        "app.models.discovery.httpx.AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(api_401), **kw),
    )
    rejected = await service.discover_anthropic()
    assert rejected.available is False
    assert rejected.diagnostic is not None
    assert rejected.diagnostic.category == "authentication"
    assert rejected.diagnostic.status_code == 401
    assert secret_key not in rejected.model_dump_json()


@pytest.mark.asyncio
async def test_models_get_retains_cache_on_transient_error_while_refresh_probes_live_and_401_clears(monkeypatch):
    monkeypatch.setattr(settings, "MODEL_PROVIDER", "deepseek")
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", SecretStr("sk-deepseek-key-1"))
    monkeypatch.setattr(settings, "DEEPSEEK_BASE_URL", "https://api.deepseek.com")
    monkeypatch.setattr("app.models.discovery.asyncio.sleep", AsyncMock())
    monkeypatch.setattr(model_discovery_service, "_cloud_catalog_cache", {})

    mode = "ok"

    async def api(request):
        if mode == "ok":
            return httpx.Response(200, json={"data": [{"id": "deepseek-flash"}, {"id": "deepseek-v4-pro"}]})
        if mode == "timeout":
            raise httpx.ReadTimeout("private timeout detail", request=request)
        if mode == "503":
            return httpx.Response(503, json={"error": "upstream down"})
        if mode == "401":
            return httpx.Response(401, json={"error": "unauthorized"})
        raise AssertionError(f"Unexpected mode: {mode}")

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        "app.models.discovery.httpx.AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(api), **kw),
    )
    monkeypatch.setattr(
        model_discovery_service,
        "discover_ollama",
        AsyncMock(return_value=ProviderEntry(id="ollama", label="Ollama", kind="local", available=False, base_url="http://127.0.0.1:11434/v1")),
    )
    monkeypatch.setattr(
        model_discovery_service,
        "discover_lmstudio",
        AsyncMock(return_value=ProviderEntry(id="lmstudio", label="LM Studio", kind="local", available=False, base_url="http://127.0.0.1:1234/v1")),
    )

    app = create_app()
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Healthy GET populates cache
        initial = await client.get("/v1/models")
        assert initial.status_code == 200
        deepseek_initial = next(p for p in initial.json()["providers"] if p["id"] == "deepseek")
        assert deepseek_initial["available"] is True
        assert [m["id"] for m in deepseek_initial["models"]] == ["deepseek-flash", "deepseek-v4-pro"]
        assert deepseek_initial["diagnostic"] is None

        # 2. Transient timeout on GET retains last-known models with transient diagnostic
        mode = "timeout"
        get_timeout = await client.get("/v1/models")
        assert get_timeout.status_code == 200
        deepseek_cached = next(p for p in get_timeout.json()["providers"] if p["id"] == "deepseek")
        assert deepseek_cached["available"] is True
        assert [m["id"] for m in deepseek_cached["models"]] == ["deepseek-flash", "deepseek-v4-pro"]
        assert deepseek_cached["diagnostic"]["failure_kind"] == "timeout"
        assert deepseek_cached["diagnostic"]["transport_error_type"] == "ReadTimeout"

        # 3. Explicit POST /v1/models/refresh does NOT fall back to stale cache on transient error
        mode = "503"
        refresh_503 = await client.post("/v1/models/refresh")
        assert refresh_503.status_code == 200
        deepseek_refresh = next(p for p in refresh_503.json()["providers"] if p["id"] == "deepseek")
        assert deepseek_refresh["available"] is False
        assert deepseek_refresh["models"] == []
        assert deepseek_refresh["diagnostic"]["failure_kind"] == "http_status"
        assert deepseek_refresh["diagnostic"]["category"] == "upstream"
        assert deepseek_refresh["diagnostic"]["status_code"] == 503

        # 4. Credential change immediately invalidates cache even on GET transient failure
        monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", SecretStr("sk-deepseek-key-2"))
        mode = "timeout"
        get_rotated = await client.get("/v1/models")
        deepseek_rotated = next(p for p in get_rotated.json()["providers"] if p["id"] == "deepseek")
        assert deepseek_rotated["available"] is False
        assert deepseek_rotated["models"] == []

        # 5. Re-seed cache with new key, then 401 clears cache so subsequent timeout won't reuse it
        mode = "ok"
        assert next(p for p in (await client.get("/v1/models")).json()["providers"] if p["id"] == "deepseek")["available"] is True

        mode = "401"
        get_401 = await client.get("/v1/models")
        deepseek_401 = next(p for p in get_401.json()["providers"] if p["id"] == "deepseek")
        assert deepseek_401["available"] is False
        assert deepseek_401["models"] == []
        assert deepseek_401["diagnostic"]["category"] == "authentication"
        assert deepseek_401["diagnostic"]["status_code"] == 401

        mode = "timeout"
        get_after_401 = await client.get("/v1/models")
        deepseek_after_401 = next(p for p in get_after_401.json()["providers"] if p["id"] == "deepseek")
        assert deepseek_after_401["available"] is False
        assert deepseek_after_401["models"] == []


@pytest.mark.asyncio
async def test_discover_cloud_openai_tls_verification_error_does_not_retry_or_use_stale_cache(monkeypatch):
    secret_key = "sk-deepseek-tls-secret"
    raw_tls_secret = f"{secret_key} CN=corp-mitm-proxy self-signed certificate"
    monkeypatch.setattr(settings, "MODEL_PROVIDER", "deepseek")
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", SecretStr(secret_key))
    monkeypatch.setattr("app.models.discovery.asyncio.sleep", AsyncMock())
    logger_mock = MagicMock()
    monkeypatch.setattr("app.models.discovery.logger", logger_mock)

    service = ModelDiscoveryService()
    attempts = 0
    mode = "ok"

    async def api(request):
        nonlocal attempts
        attempts += 1
        if mode == "ok":
            return httpx.Response(200, json={"data": [{"id": "deepseek-flash"}]})
        err = httpx.ConnectError(raw_tls_secret, request=request)
        err.__cause__ = ssl.SSLCertVerificationError(1, raw_tls_secret)
        raise err

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        "app.models.discovery.httpx.AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(api), **kw),
    )

    # Seed cache first with healthy response.
    healthy = await service.discover_cloud_openai(allow_cached_fallback=True)
    assert healthy.available is True

    # TLS error must not retry and must not reuse stale cache even with allow_cached_fallback=True.
    attempts = 0
    mode = "tls"
    failed = await service.discover_cloud_openai(allow_cached_fallback=True)

    assert attempts == 1
    assert failed.available is False
    assert failed.models == []
    assert failed.diagnostic is not None
    assert failed.diagnostic.failure_kind == "tls_verification"
    assert failed.diagnostic.category == "tls_verification"
    assert failed.diagnostic.transport_error_type == "ConnectError"
    assert "TLS certificate verification failed" in failed.diagnostic.message
    assert secret_key not in failed.model_dump_json()
    assert "corp-mitm-proxy" not in failed.model_dump_json()
    logged = repr(logger_mock.warning.call_args_list)
    assert secret_key not in logged
    assert "corp-mitm-proxy" not in logged
