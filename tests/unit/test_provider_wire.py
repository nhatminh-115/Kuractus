import httpx
import pytest

from app.core.errors import ProviderError
from app.models.anthropic_provider import AnthropicModelProvider
from app.models.base import ChatMessage, ModelRequest
from app.models.openai_provider import OpenAICompatibleProvider
from app.models.wire_capabilities import local_endpoint, openai_compatible_settings
from app.tools.registry import ToolRegistry


def intercept(monkeypatch, module, data):
    requests = []

    class Client:
        def __init__(self, **options):
            self.options = options

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return None

        async def post(self, url, *, headers, json):
            requests.append((url, headers, json, self.options))
            return httpx.Response(200, json=data)

    monkeypatch.setattr(f"{module}.httpx.AsyncClient", Client)
    return requests


def request(model, effort="high"):
    return ModelRequest(
        messages=[ChatMessage(role="user", content="Check something.")],
        selected_model=model,
        selected_reasoning=effort,
    )


@pytest.mark.parametrize("provider,model,expected", [
    ("openai", "o3-mini", "high"),
    ("openai", "gpt-4o-mini", None),
    ("ollama", "gpt-oss:20b", "high"),
    ("lmstudio", "local-model", None),
    ("gemini", "gemini-2.5-flash", "high"),
])
async def test_openai_compatible_wire_effort_is_model_specific(monkeypatch, provider, model, expected):
    requests = intercept(monkeypatch, "app.models.openai_provider", {
        "choices": [{"finish_reason": "stop", "message": {"content": "Done."}}],
    })
    response = await OpenAICompatibleProvider(provider_name=provider).generate(request(model))
    _, _, payload, options = requests[0]
    assert payload.get("reasoning_effort") == expected
    assert response.applied_reasoning == expected
    if model == "o3-mini":
        assert "temperature" not in payload
        assert payload["max_completion_tokens"] == request(model).max_tokens
    if provider in {"ollama", "lmstudio"}:
        assert options["trust_env"] is False


@pytest.mark.parametrize("arguments", ["{", "null", "[]", '{"value":NaN}'])
async def test_openai_rejects_malformed_arguments_instead_of_invoking_empty_object(monkeypatch, arguments):
    intercept(monkeypatch, "app.models.openai_provider", {
        "choices": [{"finish_reason": "tool_calls", "message": {
            "tool_calls": [{"id": "id", "function": {"name": "run", "arguments": arguments}}],
        }}],
    })
    with pytest.raises(ProviderError, match="invalid completion or tool call"):
        await OpenAICompatibleProvider().generate(request("gpt-4o-mini"))


async def test_claude_effort_and_truncation_discard_tool_calls(monkeypatch):
    requests = intercept(monkeypatch, "app.models.anthropic_provider", {
        "stop_reason": "max_tokens",
        "content": [{"type": "tool_use", "id": "t", "name": "run", "input": {"code": "partial"}}],
    })
    response = await AnthropicModelProvider(api_key="test-key").generate(request("claude-sonnet-4-6", "max"))
    assert requests[0][2]["output_config"] == {"effort": "max"}
    assert response.applied_reasoning == "max"
    assert response.finish_reason == "length"
    assert response.tool_calls == []


async def test_claude_rejects_non_object_tool_input(monkeypatch):
    intercept(monkeypatch, "app.models.anthropic_provider", {
        "stop_reason": "tool_use",
        "content": [{"type": "tool_use", "id": "t", "name": "run", "input": ["bad"]}],
    })
    with pytest.raises(ProviderError, match="invalid completion or tool call"):
        await AnthropicModelProvider(api_key="test-key").generate(request("claude-sonnet-4-6"))


def test_non_local_endpoint_and_model_configuration_are_separate(monkeypatch):
    from app.core.settings import settings

    monkeypatch.setattr(settings, "OPENAI_API_KEY", "openai-only")
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "gemini-only")
    assert openai_compatible_settings("gemini")[2] == "gemini-only"
    assert openai_compatible_settings("openai")[2] == "openai-only"
    assert local_endpoint("http://[::1]:1234/v1")
    assert not local_endpoint("https://localhost.example.com/v1")


@pytest.mark.parametrize("provider,model", [
    ("openai", "gpt-4o-mini"), ("gemini", "gemini-2.5-flash"),
    ("ollama", "qwen3"), ("anthropic", "claude-sonnet-4-6"),
])
async def test_search_uses_shared_tool_contract_across_model_providers(monkeypatch, provider, model):
    registry = ToolRegistry()
    req = request(model, "auto")
    req.tools = [registry.get(name).to_tool_definition() for name in ("web_search", "web_fetch")]
    arguments = {"query": "Python asyncio", "limit": 2}
    if provider == "anthropic":
        requests = intercept(monkeypatch, "app.models.anthropic_provider", {
            "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "search", "name": "web_search", "input": arguments}],
        })
        result = await AnthropicModelProvider(api_key="placeholder").generate(req)
        tools = requests[0][2]["tools"]
    else:
        requests = intercept(monkeypatch, "app.models.openai_provider", {
            "choices": [{"finish_reason": "tool_calls", "message": {"tool_calls": [
                {"id": "search", "function": {"name": "web_search", "arguments": '{"query":"Python asyncio","limit":2}'}},
            ]}}],
        })
        result = await OpenAICompatibleProvider(provider_name=provider).generate(req)
        tools = [entry["function"] for entry in requests[0][2]["tools"]]
    assert [tool["name"] for tool in tools] == ["web_search", "web_fetch"]
    assert result.tool_calls[0].name == "web_search" and result.tool_calls[0].arguments == arguments


async def test_offline_research_discloses_unavailable_search_instead_of_returning_fixtures():
    from app.research.factory import create_research_provider
    from app.research.tools import ResearchSearchTool

    result = await ResearchSearchTool().execute(
        {"query": "checkpoint recovery"}, context={
            "services": {"research_provider": create_research_provider("offline")},
        },
    )
    assert result.success is False
    assert result.metadata == {"research_mode": "offline"}
    assert "Offline research" in result.error


def test_resolve_output_token_budget_scaling_ceilings_and_clamping():
    from app.core.settings import settings
    from app.models.wire_capabilities import resolve_output_token_budget

    assert settings.MODEL_MAX_TOKENS == 16384
    # Large context + thinking/reasoning boosts to 32768
    assert resolve_output_token_budget(
        settings.MODEL_MAX_TOKENS,
        provider_name="deepseek",
        model_name="deepseek-flash",
        selected_reasoning="high",
        context_window=1_048_576,
    ) == 32768
    assert resolve_output_token_budget(
        settings.MODEL_MAX_TOKENS,
        provider_name="deepseek",
        model_name="deepseek-flash",
        selected_reasoning="instant",
        context_window=1_048_576,
    ) == 16384
    assert resolve_output_token_budget(
        settings.MODEL_MAX_TOKENS,
        provider_name="anthropic",
        model_name="claude-sonnet-4-6",
        selected_reasoning="max",
        context_window=200_000,
    ) == 32768
    assert resolve_output_token_budget(
        settings.MODEL_MAX_TOKENS,
        provider_name="openai",
        model_name="o3",
        selected_reasoning="high",
        context_window=200_000,
    ) == 32768
    # Known model output ceiling caps desired output
    assert resolve_output_token_budget(
        settings.MODEL_MAX_TOKENS,
        provider_name="openai",
        model_name="gpt-4o",
        selected_reasoning="high",
        context_window=128_000,
    ) == 16384
    assert resolve_output_token_budget(
        settings.MODEL_MAX_TOKENS,
        provider_name="anthropic",
        model_name="claude-3-5-sonnet-20241022",
        selected_reasoning="high",
        context_window=200_000,
    ) == 8192
    # Small context window clamps safely to context_window // 2 (min 512)
    assert resolve_output_token_budget(
        settings.MODEL_MAX_TOKENS,
        provider_name="local",
        model_name="qwen2.5:7b",
        context_window=4096,
    ) == 2048
    assert resolve_output_token_budget(
        settings.MODEL_MAX_TOKENS,
        provider_name="local",
        model_name="qwen2.5:7b",
        context_window=8192,
    ) == 4096
    assert resolve_output_token_budget(
        settings.MODEL_MAX_TOKENS,
        provider_name="mock",
        model_name="mock-default",
        context_window=1,
    ) == 512


async def test_truncated_tool_call_sets_diagnostic_flag_and_discards_partial_calls(monkeypatch):
    intercept(monkeypatch, "app.models.openai_provider", {
        "choices": [{
            "finish_reason": "length",
            "message": {
                "content": "",
                "tool_calls": [{"id": "c1", "function": {"name": "create_artifact", "arguments": '{"partial":'}}],
            },
        }],
    })
    openai_resp = await OpenAICompatibleProvider(provider_name="openai", api_key="key").generate(
        request("gpt-4o-mini", "high")
    )
    assert openai_resp.finish_reason == "length"
    assert openai_resp.tool_calls == []
    assert openai_resp.provider_diagnostics.get("truncated_tool_call") is True

    intercept(monkeypatch, "app.models.anthropic_provider", {
        "stop_reason": "max_tokens",
        "content": [{"type": "tool_use", "id": "t1", "name": "web_search", "input": {"query": "cut"}}],
    })
    anthropic_resp = await AnthropicModelProvider(api_key="test-key").generate(request("claude-sonnet-4-6", "max"))
    assert anthropic_resp.finish_reason == "length"
    assert anthropic_resp.tool_calls == []
    assert anthropic_resp.provider_diagnostics.get("truncated_tool_call") is True


async def test_deepseek_truncated_tool_call_sets_diagnostic_flag():
    async def deepseek_truncated(_req: httpx.Request):
        return httpx.Response(200, json={
            "choices": [{
                "finish_reason": "length",
                "message": {
                    "content": None,
                    "reasoning_content": "thinking",
                    "tool_calls": [{"id": "ds1", "function": {"name": "create_artifact", "arguments": '{"half":'}}],
                },
            }],
        })

    deepseek_resp = await OpenAICompatibleProvider(
        provider_name="deepseek",
        api_key="key",
        transport=httpx.MockTransport(deepseek_truncated),
    ).generate(request("deepseek-flash", "high"))
    assert deepseek_resp.finish_reason == "length"
    assert deepseek_resp.tool_calls == []
    assert deepseek_resp.provider_diagnostics.get("truncated_tool_call") is True
