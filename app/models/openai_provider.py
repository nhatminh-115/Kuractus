"""OpenAI-compatible inference, including DeepSeek thinking mode."""

import asyncio
import json
import random
from time import perf_counter
from typing import Any

import httpx

from app.core.errors import ProviderError
from app.core.logging import logger
from app.core.settings import settings
from app.core.tls import default_ssl_context
from app.models.base import (
    ChatMessage,
    ModelRequest,
    ModelResponse,
    ModelRole,
    ModelUsage,
    ToolCallRequest,
    canonicalize_json_value,
    safe_non_negative_int,
)
from app.models.provider import ModelProvider
from app.models.provider_diagnostics import (
    failure_description,
    is_tls_verification_error,
    safe_provider_request_id,
    safe_transport_error_type,
)
from app.models.wire_capabilities import OPENAI_HIGH_REASONING, OPENAI_MAX_REASONING, local_endpoint, openai_compatible_settings, wire_effort


def _parse_openai_usage(raw_usage: Any) -> ModelUsage:
    """Extract normalized token counts and cached prompt token metrics from OpenAI-compatible responses."""
    usage_data = raw_usage if isinstance(raw_usage, dict) else {}
    prompt_tokens = safe_non_negative_int(usage_data.get("prompt_tokens"))
    completion_tokens = safe_non_negative_int(usage_data.get("completion_tokens"))
    total_tokens = safe_non_negative_int(usage_data.get("total_tokens"))
    if total_tokens == 0 and (prompt_tokens or completion_tokens):
        total_tokens = prompt_tokens + completion_tokens

    hit_raw = usage_data.get("prompt_cache_hit_tokens")
    details = usage_data.get("prompt_tokens_details")
    details_cached_raw = details.get("cached_tokens") if isinstance(details, dict) else None
    cached_from_hit = (
        hit_raw if isinstance(hit_raw, int) and not isinstance(hit_raw, bool) and hit_raw >= 0 else None
    )
    cached_from_details = (
        details_cached_raw
        if isinstance(details_cached_raw, int) and not isinstance(details_cached_raw, bool) and details_cached_raw >= 0
        else None
    )
    if cached_from_hit is not None and (cached_from_hit > 0 or cached_from_details is None):
        cached_prompt_tokens = cached_from_hit
    elif cached_from_details is not None:
        cached_prompt_tokens = cached_from_details
    else:
        cached_prompt_tokens = safe_non_negative_int(usage_data.get("cached_prompt_tokens"))

    raw_cache_creation = usage_data.get("cache_creation_input_tokens")
    if raw_cache_creation is None:
        raw_cache_creation = usage_data.get("cache_creation_tokens")
    cache_creation_tokens = safe_non_negative_int(raw_cache_creation)
    return ModelUsage(
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        cached_prompt_tokens=cached_prompt_tokens,
        cache_creation_tokens=cache_creation_tokens,
    )


class OpenAICompatibleProvider(ModelProvider):
    """Adapter for OpenAI and OpenAI-compatible REST endpoints."""

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        model_name: str | None = None,
        provider_name: str = "openai",
        request_timeout_seconds: float | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._name = provider_name
        self._transport = transport
        default_base_url, default_model, default_key = openai_compatible_settings(provider_name)
        resolved_key = (api_key or default_key or "").strip()
        self._api_key = resolved_key or "dummy-key"
        self._base_url = (base_url or default_base_url).rstrip("/")
        self._model_name = model_name or default_model
        self._request_timeout_seconds = (
            request_timeout_seconds
            if request_timeout_seconds is not None
            else settings.MODEL_REQUEST_TIMEOUT_SECONDS
        )

    @property
    def name(self) -> str:
        return self._name

    def _convert_messages(self, messages: list[ChatMessage], *, deepseek_tool_thinking: bool = False) -> list[dict[str, Any]]:
        converted = []
        for msg in messages:
            role_val = msg.role.value if hasattr(msg.role, "value") else str(msg.role)
            item: dict[str, Any] = {"role": role_val, "content": msg.content or ""}
            if msg.name:
                item["name"] = msg.name
            if msg.tool_call_id:
                item["tool_call_id"] = msg.tool_call_id
            if msg.tool_calls:
                item["tool_calls"] = [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.name,
                            "arguments": json.dumps(tc.arguments, allow_nan=False, sort_keys=True) if isinstance(tc.arguments, dict) else str(tc.arguments),
                        },
                    }
                    for tc in msg.tool_calls
                ]
            if deepseek_tool_thinking and role_val == ModelRole.ASSISTANT:
                # Earlier visible chat turns may predate this provider or run.
                item["reasoning_content"] = msg.reasoning_content.get_secret_value() if msg.reasoning_content is not None else ""
            converted.append(item)
        return converted

    def _convert_tools(self, tools: list[Any] | None) -> list[dict[str, Any]] | None:
        if not tools:
            return None
        sorted_tools = sorted(tools, key=lambda t: t.name)
        return [
            {
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": canonicalize_json_value(t.parameters),
                },
            }
            for t in sorted_tools
        ]

    async def generate(self, request: ModelRequest) -> ModelResponse:
        deepseek = self._name == "deepseek"
        started = perf_counter()
        info: dict[str, Any] = {
            "provider": self._name,
            "phase": "configuration",
            "timeout_ms": round(self._request_timeout_seconds * 1000),
            "retry_count": 0,
            "request_has_reasoning": False,
        }

        def failure(kind: str, message: str) -> ProviderError:
            details = {**info, "failure_kind": kind, "duration_ms": round((perf_counter() - started) * 1000)}
            return ProviderError(message, details=details)

        if deepseek and self._api_key == "dummy-key":
            raise failure("configuration", "DeepSeek API key is not configured.")
        url = f"{self._base_url}/chat/completions"
        headers = {"Authorization": f"Bearer {self._api_key}", "Content-Type": "application/json"}
        info["phase"] = "request_serialization"
        try:
            model = request.selected_model or self._model_name
            effort = wire_effort(self._name, model, request.selected_reasoning)
            converted_tools = self._convert_tools(request.tools)
            thinking_enabled = deepseek and effort != "none"
            payload: dict[str, Any] = {
                "model": model,
                "messages": self._convert_messages(
                    request.messages, deepseek_tool_thinking=thinking_enabled,
                ),
                "temperature": request.temperature,
                "max_tokens": request.max_tokens,
            }
            if self._name == "openai" and model in OPENAI_HIGH_REASONING | OPENAI_MAX_REASONING:
                payload.pop("temperature")
                payload["max_completion_tokens"] = payload.pop("max_tokens")
            # "none" is Kuractus' internal sentinel for Instant mode. DeepSeek
            # Chat Completions disables thinking through the separate "thinking"
            # field; reasoning_effort only accepts low/high/max.
            if effort is not None and not (deepseek and effort == "none"):
                payload["reasoning_effort"] = effort

            if deepseek:
                payload["thinking"] = {"type": "enabled" if thinking_enabled else "disabled"}
                if thinking_enabled:
                    payload.pop("temperature")
            if converted_tools:
                payload["tools"] = converted_tools
                if not thinking_enabled:
                    payload["tool_choice"] = "auto"
            info["request_has_reasoning"] = any(bool(item.get("reasoning_content")) for item in payload["messages"])
        except (TypeError, ValueError, RecursionError):
            raise failure("request_serialization", "Model request could not be serialized.") from None

        def record_headers(response: httpx.Response) -> None:
            info["phase"] = "response_headers"
            info["status_code"] = response.status_code
            request_id = safe_provider_request_id(
                response.headers.get("x-request-id") or response.headers.get("request-id"), self._api_key,
            )
            if request_id:
                info["provider_request_id"] = request_id
            if not response.is_success:
                raise failure("http_status", f"Provider {self._name} returned status {response.status_code}.")

        try:
            options = {"trust_env": False} if local_endpoint(self._base_url) else {}
            if self._transport is not None:
                options["transport"] = self._transport
            async with httpx.AsyncClient(
                timeout=self._request_timeout_seconds,
                verify=default_ssl_context(),
                **options,
            ) as client:
                if deepseek:
                    # Only retry failures before the request can reach DeepSeek.
                    # The graph and completed tool calls stay outside this loop.
                    for attempt in range(2):
                        info["phase"] = "request"
                        try:
                            async with client.stream("POST", url, headers=headers, json=payload) as response:
                                record_headers(response)
                                info["phase"] = "response_body"
                                await response.aread()
                            break
                        except (httpx.ConnectError, httpx.ConnectTimeout) as error:
                            info["transport_error_type"] = safe_transport_error_type(error)
                            if is_tls_verification_error(error):
                                raise
                            if attempt or info["phase"] != "request":
                                raise
                            info["retry_count"] += 1
                            await asyncio.sleep(0.15 + random.random() * 0.1)
                else:
                    info["phase"] = "request"
                    response = await client.post(url, headers=headers, json=payload)
                    record_headers(response)
        except httpx.TimeoutException as error:
            info["transport_error_type"] = safe_transport_error_type(error)
            raise failure("timeout", f"Request to provider {self._name} timed out.") from None
        except (httpx.RequestError, httpx.StreamError) as error:
            info["transport_error_type"] = safe_transport_error_type(error)
            if is_tls_verification_error(error):
                logger.error("TLS certificate verification failed for provider '%s'.", self._name)
                raise failure("tls_verification", failure_description("tls_verification")[1]) from None
            kind = "response_stream" if info["phase"] == "response_body" else "connection"
            logger.error("Model HTTP transport failed for provider '%s'.", self._name)
            message = f"Connection to provider {self._name} failed." if kind == "connection" else failure_description(kind)[1]
            raise failure(kind, message) from None
        except (TypeError, ValueError, RecursionError):
            info["phase"] = "request_serialization"
            raise failure("request_serialization", "Model request could not be serialized.") from None

        info["phase"] = "response_decoding"
        try:
            data = response.json()
            choice = data["choices"][0]
            message = choice["message"]
            finish_reason = choice.get("finish_reason", "stop")
            reasoning = message.get("reasoning_content") if thinking_enabled else None
            info["response_has_reasoning"] = isinstance(reasoning, str) and bool(reasoning)
            tool_calls: list[ToolCallRequest] = []
            if finish_reason == "length" and bool(message.get("tool_calls")):
                info["truncated_tool_call"] = True
            if finish_reason in {"stop", "tool_calls"} and message.get("tool_calls"):
                info["phase"] = "tool_call_decoding"
                calls = message["tool_calls"]
                if not isinstance(calls, list):
                    raise ValueError("Invalid tool-call list.")
                for entry in calls:
                    fn = entry["function"]
                    args = json.loads(fn["arguments"])
                    if not isinstance(args, dict):
                        raise ValueError("Tool arguments are not a JSON object.")
                    json.dumps(args, allow_nan=False)
                    tool_id, name = entry["id"], fn["name"]
                    if not isinstance(tool_id, str) or not tool_id or not isinstance(name, str) or not name:
                        raise ValueError("Missing tool-call identity.")
                    tool_calls.append(ToolCallRequest(id=tool_id, name=name, arguments=args))
            info["response_tool_calls"] = len(tool_calls)
            info["phase"] = "continuation_state"
            if reasoning is not None and not isinstance(reasoning, str):
                raise ValueError("Invalid DeepSeek reasoning field.")
            if thinking_enabled and tool_calls and reasoning is None:
                raise ValueError("Missing DeepSeek tool-call continuation state.")
            info["phase"] = "response_decoding"
            usage = _parse_openai_usage(data.get("usage"))
            completion = ModelResponse(
                content=message.get("content"),
                reasoning_content=reasoning,
                tool_calls=tool_calls,
                usage=usage,
                finish_reason=(
                    "tool_calls" if tool_calls else
                    finish_reason if finish_reason in {"stop", "length"} else "error"
                ),
                applied_reasoning=request.selected_reasoning if effort is not None else None,
                provider_diagnostics={
                    **info, "phase": "complete", "duration_ms": round((perf_counter() - started) * 1000),
                },
            )
            return completion
        except (AttributeError, KeyError, IndexError, TypeError, ValueError, RecursionError):
            kind = {
                "tool_call_decoding": "tool_call_serialization",
                "continuation_state": "continuation_state",
            }.get(info["phase"], "invalid_response")
            raise failure(kind, f"Provider {self._name} returned an invalid completion or tool call.") from None
