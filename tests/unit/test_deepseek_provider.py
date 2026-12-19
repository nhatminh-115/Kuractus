import json
import ssl

import httpx
import pytest
from pydantic import SecretStr

from app.core.errors import PrivacyBoundaryViolation, ProviderError
from app.core.logging import mask_sensitive_data
from app.core.settings import settings
from app.models.anthropic_provider import AnthropicModelProvider
from app.models.base import ChatMessage, ModelRequest, RoutingContext, ToolCallRequest, ToolDefinition
from app.models.discovery import ModelCatalogResponse, ModelDiscoveryService
from app.models.openai_provider import OpenAICompatibleProvider
from app.models.provider_diagnostics import is_tls_verification_error, sanitize_model_invocation
from app.models.router import ModelRouter


SENTINEL = "private mock reasoning"
KEY = "fake-deepseek-key"


def deepseek(handler):
    return OpenAICompatibleProvider(
        provider_name="deepseek", api_key=KEY, transport=httpx.MockTransport(handler),
    )


@pytest.mark.parametrize(("effort", "wire", "thinking_enabled"), [
    ("instant", None, False), ("low", "low", True), ("medium", "high", True),
    ("high", "high", True), ("max", "max", True), (None, None, True),
])
async def test_deepseek_thinking_payload(effort, wire, thinking_enabled):
    async def api(request):
        assert str(request.url) == "https://api.deepseek.com/chat/completions"
        assert request.headers["authorization"] == f"Bearer {KEY}"
        data = json.loads(request.content)
        assert data["model"] == "deepseek-flash"
        if wire is None:
            assert "reasoning_effort" not in data
        else:
            assert data["reasoning_effort"] == wire
        assert data["thinking"] == {"type": "enabled" if thinking_enabled else "disabled"}
        assert ("temperature" in data) is not thinking_enabled
        assert ("tool_choice" in data) is not thinking_enabled
        assistant, tool = data["messages"]
        assert assistant.get("tool_calls", [{}])[0].get("id") == "tool-1"
        assert assistant.get("reasoning_content") == (SENTINEL if thinking_enabled else None)
        assert "reasoning_content" not in tool
        return httpx.Response(200, json={"choices": [{"message": {
            "content": "Answer", "reasoning_content": SENTINEL,
        }}]})

    messages = [
        ChatMessage(
            role="assistant",
            content="Checking",
            tool_calls=[ToolCallRequest(id="tool-1", name="check", arguments={})],
            reasoning_content=SENTINEL,
        ),
        ChatMessage(role="tool", name="check", content="Tool outcome", tool_call_id="tool-1"),
    ]
    result = await deepseek(api).generate(ModelRequest(
        messages=messages, selected_reasoning=effort, tools=[ToolDefinition(name="check", description="Check")],
    ))
    assert result.applied_reasoning == effort
    assert (result.reasoning_content is not None) is thinking_enabled
    assert result.content == "Answer"
    assert "reasoning_content" not in result.model_dump()
    assert SENTINEL not in repr(result) + repr(messages) + result.model_dump_json()
    assert SENTINEL not in repr(mask_sensitive_data({"details": {"reasoning_content": SENTINEL}}))


@pytest.mark.parametrize(("status", "category"), [
    (401, "authentication"), (402, "billing"), (403, "forbidden"), (429, "rate_limit"),
    (500, "upstream"), (503, "upstream"), (None, "timeout"),
])
async def test_deepseek_failures_are_sanitized(status, category):
    async def api(request):
        if status is None:
            raise httpx.ReadTimeout(f"{KEY} {SENTINEL}", request=request)
        return httpx.Response(status, text=f"{KEY} {SENTINEL}", headers={"x-request-id": "req-safe-01"})
    with pytest.raises(ProviderError) as failure:
        await deepseek(api).generate(ModelRequest(messages=[]))
    assert KEY not in str(failure.value) and SENTINEL not in str(failure.value)
    diagnostic = sanitize_model_invocation(failure.value.details)
    assert diagnostic["category"] == category and diagnostic["retry_count"] == 0
    assert diagnostic["duration_ms"] >= 0 and diagnostic["timeout_ms"] > 0
    if status:
        assert diagnostic["status_code"] == status and diagnostic["provider_request_id"] == "req-safe-01"
    else:
        assert diagnostic["transport_error_type"] == "ReadTimeout"
    assert SENTINEL not in json.dumps(diagnostic) and KEY not in json.dumps(diagnostic)
    assert "transport_error_type" not in sanitize_model_invocation({"transport_error_type": "UntrustedExceptionText"})


async def test_deepseek_retries_only_a_pre_send_connection_failure_and_records_its_type():
    attempts = 0

    async def api(request):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise httpx.ConnectError(f"{KEY} private transport detail", request=request)
        return httpx.Response(200, json={"choices": [{"message": {"content": "Recovered"}}]})

    result = await deepseek(api).generate(ModelRequest(messages=[]))
    assert attempts == 2
    assert result.content == "Recovered"
    assert result.provider_diagnostics["retry_count"] == 1
    assert result.provider_diagnostics["transport_error_type"] == "ConnectError"
    assert KEY not in json.dumps(result.provider_diagnostics)


async def test_deepseek_records_httpx_stream_closed_without_leaking_exception_text():
    class BrokenStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'{"choices":'
            raise httpx.StreamError(f"{KEY} private stream detail")

        async def aclose(self):
            return None

    async def api(request):
        return httpx.Response(200, stream=BrokenStream(), headers={"x-request-id": "req-safe-stream-01"})

    with pytest.raises(ProviderError) as error:
        await deepseek(api).generate(ModelRequest(messages=[]))

    diagnostic = error.value.details
    assert diagnostic["phase"] == "response_body"
    assert diagnostic["failure_kind"] == "response_stream"
    assert diagnostic["transport_error_type"] == "StreamError"
    assert KEY not in json.dumps(diagnostic)


async def test_deepseek_distinguishes_response_body_stream_from_connection_failure():
    class DroppedBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'{"choices":'
            raise httpx.ReadError(SENTINEL)

    async def api(_):
        return httpx.Response(200, stream=DroppedBody(), headers={"x-request-id": KEY})

    with pytest.raises(ProviderError) as failure:
        await deepseek(api).generate(ModelRequest(messages=[]))
    diagnostic = sanitize_model_invocation(failure.value.details)
    assert diagnostic["phase"] == "response_body"
    assert diagnostic["category"] == "response_stream"
    assert diagnostic["transport_error_type"] == "ReadError"
    assert diagnostic["status_code"] == 200 and diagnostic["retry_count"] == 0
    assert "provider_request_id" not in diagnostic


@pytest.mark.parametrize("message", [
    {"reasoning_content": {"private": SENTINEL}, "content": "Answer"},
    {"reasoning_content": SENTINEL, "content": [SENTINEL]},
    {"tool_calls": [{"id": "call", "function": {"name": "lookup", "arguments": "{}"}}]},
    {"reasoning_content": SENTINEL, "tool_calls": [{"id": "call", "function": {"name": "lookup", "arguments": "["}}]},
])
async def test_deepseek_rejects_invalid_provider_state(message):
    async def api(_):
        return httpx.Response(200, json={"choices": [{"message": message}]})
    with pytest.raises(ProviderError, match="invalid completion or tool call") as failure:
        await deepseek(api).generate(ModelRequest(messages=[]))
    assert SENTINEL not in str(failure.value)


@pytest.mark.parametrize("status", [200, 401, 429, 503, None])
async def test_deepseek_discovers_reported_models_and_registers_capabilities(monkeypatch, status):
    monkeypatch.setattr(settings, "MODEL_PROVIDER", "deepseek")
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", SecretStr(KEY))
    service = ModelDiscoveryService()
    async def api(request):
        assert str(request.url) == "https://api.deepseek.com/models"
        assert request.headers["authorization"] == f"Bearer {KEY}"
        if status is None:
            raise httpx.ReadTimeout(KEY, request=request)
        return httpx.Response(status, json={"data": [
            {"id": "deepseek-v4-pro", "name": "DeepSeek V4 Pro", "context_window": 1_048_576},
            {"id": "deepseek-flash", "name": "DeepSeek Flash", "effort": {"supported_levels": ["low", "high", "max"]}},
            {"id": "future-model", "capabilities": {"tools": True}, "effort": {"supported_levels": ["low", "high"]}},
            {"id": "deepseek-flash"},
            {"id": ["malformed"]},
        ]})
    client = httpx.AsyncClient
    monkeypatch.setattr("app.models.discovery.httpx.AsyncClient", lambda **kw: client(transport=httpx.MockTransport(api), **kw))
    entry = await service.discover_cloud_openai()
    assert entry.id == "deepseek" and entry.privacy_status == "cloud"
    assert KEY not in entry.model_dump_json()
    if status != 200:
        assert not entry.available and not entry.models
        return
    assert [model.id for model in entry.models] == ["deepseek-flash", "deepseek-v4-pro", "future-model"]
    assert entry.models[0].context_window == 1_048_576
    assert entry.models[2].reasoning_support == "high"
    assert entry.models[2].tool_support == "supported"
    router = ModelRouter()
    await service.register_discovered_providers(router, ModelCatalogResponse(providers=[entry]))
    metadata = router.get_provider_metadata("deepseek")
    assert metadata.default_model == "deepseek-flash"
    assert metadata.reasoning_support["deepseek-v4-pro"] == "max"
    assert metadata.model_context_windows["deepseek-v4-pro"] == 1_048_576
    with pytest.raises(PrivacyBoundaryViolation):
        router.select_model_for_task(RoutingContext(
            explicit_model_override="deepseek:deepseek-v4-pro", privacy_requirement="local_only",
        ))


async def test_openai_compatible_provider_strips_api_key_and_rejects_blank_deepseek_key(monkeypatch):
    seen_headers = []

    async def api(request):
        seen_headers.append(request.headers["authorization"])
        return httpx.Response(200, json={"choices": [{"message": {"content": "Trimmed ok"}}]})

    padded = OpenAICompatibleProvider(
        provider_name="deepseek",
        api_key=f"  {KEY} \n",
        transport=httpx.MockTransport(api),
    )
    assert padded._api_key == KEY
    result = await padded.generate(ModelRequest(messages=[]))
    assert result.content == "Trimmed ok"
    assert seen_headers == [f"Bearer {KEY}"]

    blank = OpenAICompatibleProvider(
        provider_name="deepseek",
        api_key="   \t ",
        transport=httpx.MockTransport(api),
    )
    assert blank._api_key == "dummy-key"
    with pytest.raises(ProviderError, match="not configured") as exc_info:
        await blank.generate(ModelRequest(messages=[]))
    assert exc_info.value.details["failure_kind"] == "configuration"

    monkeypatch.setattr(settings, "OPENAI_API_KEY", "  sk-openai-padded  ")
    from_settings = OpenAICompatibleProvider(provider_name="openai")
    assert from_settings._api_key == "sk-openai-padded"

    monkeypatch.setattr(settings, "OPENAI_API_KEY", "   ")
    blank_settings = OpenAICompatibleProvider(provider_name="openai")
    assert blank_settings._api_key == "dummy-key"


def test_is_tls_verification_error_detects_ssl_verification_chains_safely():
    tls_cause = ssl.SSLCertVerificationError(1, "self-signed certificate in certificate chain")
    connect_err = httpx.ConnectError("ConnectError wrapping TLS")
    connect_err.__cause__ = tls_cause
    assert is_tls_verification_error(connect_err) is True

    generic_ssl = ssl.SSLError(1, "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed")
    outer = RuntimeError("wrapper")
    outer.__context__ = generic_ssl
    assert is_tls_verification_error(outer) is True

    non_tls = httpx.ConnectError("Connection refused")
    non_tls.__cause__ = OSError("Connection refused")
    assert is_tls_verification_error(non_tls) is False

    # Cycle-safe and bounded at 8 hops.
    cyc_a = RuntimeError("a")
    cyc_b = RuntimeError("b")
    cyc_a.__cause__ = cyc_b
    cyc_b.__cause__ = cyc_a
    assert is_tls_verification_error(cyc_a) is False

    head = RuntimeError("hop-0")
    curr = head
    for idx in range(1, 10):
        nxt = RuntimeError(f"hop-{idx}")
        curr.__cause__ = nxt
        curr = nxt
    curr.__cause__ = tls_cause
    assert is_tls_verification_error(head) is False


async def test_deepseek_tls_verification_error_is_not_retried_and_leaks_nothing():
    attempts = 0
    raw_tls_secret = f"{KEY} CN=internal-proxy.corp self-signed certificate"

    async def api(request):
        nonlocal attempts
        attempts += 1
        err = httpx.ConnectError(raw_tls_secret, request=request)
        err.__cause__ = ssl.SSLCertVerificationError(1, raw_tls_secret)
        raise err

    with pytest.raises(ProviderError) as failure:
        await deepseek(api).generate(ModelRequest(messages=[]))

    assert attempts == 1
    assert KEY not in str(failure.value)
    assert "internal-proxy.corp" not in str(failure.value)
    diagnostic = sanitize_model_invocation(failure.value.details)
    assert diagnostic["failure_kind"] == "tls_verification"
    assert diagnostic["category"] == "tls_verification"
    assert diagnostic["retry_count"] == 0
    assert diagnostic["transport_error_type"] == "ConnectError"
    assert "TLS certificate verification failed" in diagnostic["message"]
    assert "internal-proxy.corp" not in json.dumps(diagnostic)


async def test_anthropic_tls_verification_error_surfaces_allowlisted_diagnostic(monkeypatch):
    raw_tls_secret = "sk-ant-secret CN=corp-proxy"

    class FailingClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def post(self, *_args, **_kwargs):
            err = httpx.ConnectError(raw_tls_secret)
            err.__cause__ = ssl.SSLCertVerificationError(1, raw_tls_secret)
            raise err

    monkeypatch.setattr("app.models.anthropic_provider.httpx.AsyncClient", FailingClient)
    provider = AnthropicModelProvider(api_key="test-anthropic-key")

    with pytest.raises(ProviderError) as failure:
        await provider.generate(ModelRequest(messages=[]))

    assert "TLS certificate verification failed" in str(failure.value)
    assert raw_tls_secret not in str(failure.value)
    assert failure.value.details["failure_kind"] == "tls_verification"
    assert failure.value.details["transport_error_type"] == "ConnectError"
