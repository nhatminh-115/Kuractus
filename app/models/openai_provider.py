"""OpenAI-compatible inference, including DeepSeek thinking mode."""

import json
from typing import Any

import httpx

from app.core.errors import ProviderError
from app.core.logging import logger
from app.core.settings import settings
from app.models.base import (
    ChatMessage,
    ModelRequest,
    ModelResponse,
    ModelRole,
    ModelUsage,
    ToolCallRequest,
)
from app.models.provider import ModelProvider
from app.models.wire_capabilities import OPENAI_HIGH_REASONING, OPENAI_MAX_REASONING, local_endpoint, openai_compatible_settings, wire_effort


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
        self._api_key = api_key or default_key or "dummy-key"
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
                            "arguments": json.dumps(tc.arguments) if isinstance(tc.arguments, dict) else str(tc.arguments),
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
        return [
            {
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters,
                },
            }
            for t in tools
        ]

    async def generate(self, request: ModelRequest) -> ModelResponse:
        deepseek = self._name == "deepseek"
        if deepseek and self._api_key == "dummy-key":
            raise ProviderError("DeepSeek API key is not configured.")
        url = f"{self._base_url}/chat/completions"
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }

        model = request.selected_model or self._model_name
        effort = wire_effort(self._name, model, request.selected_reasoning)
        converted_tools = self._convert_tools(request.tools)
        thinking_enabled = deepseek and effort != "none"
        payload: dict[str, Any] = {
            "model": model,
            "messages": self._convert_messages(
                request.messages, deepseek_tool_thinking=thinking_enabled and bool(converted_tools),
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

        try:
            options = {"trust_env": False} if local_endpoint(self._base_url) else {}
            if self._transport is not None:
                options['transport'] = self._transport
            async with httpx.AsyncClient(timeout=self._request_timeout_seconds, **options) as client:
                response = await client.post(url, headers=headers, json=payload)
                if response.status_code >= 400:
                    raise ProviderError(
                        f"Provider {self._name} returned status {response.status_code}.",
                        details={"provider": self._name, "status_code": response.status_code},
                    )

                data = response.json()
                choice = data["choices"][0]
                message = choice["message"]
                finish_reason = choice.get("finish_reason", "stop")

                tool_calls: list[ToolCallRequest] = []
                if finish_reason in {"stop", "tool_calls"} and message.get("tool_calls"):
                    for tc in message["tool_calls"]:
                        fn = tc["function"]
                        args = json.loads(fn["arguments"])
                        if not isinstance(args, dict):
                            raise ValueError("Tool arguments are not a JSON object.")
                        # Python accepts NaN and infinity on decode. Those values
                        # cannot cross the provider-neutral JSON tool boundary.
                        json.dumps(args, allow_nan=False)
                        tool_calls.append(
                            ToolCallRequest(
                                id=tc.get("id", ""),
                                name=fn.get("name", ""),
                                arguments=args,
                            )
                        )

                usage_data = data.get("usage") or {}
                usage = ModelUsage(
                    prompt_tokens=usage_data.get("prompt_tokens", 0),
                    completion_tokens=usage_data.get("completion_tokens", 0),
                    total_tokens=usage_data.get("total_tokens", 0),
                )

                reasoning = message.get("reasoning_content") if thinking_enabled else None
                if reasoning is not None and not isinstance(reasoning, str):
                    raise ValueError("Invalid DeepSeek reasoning field.")
                if thinking_enabled and tool_calls and reasoning is None:
                    raise ValueError("Missing DeepSeek tool-call continuation state.")

                return ModelResponse(
                    content=message.get("content"),
                    reasoning_content=reasoning,
                    tool_calls=tool_calls,
                    usage=usage,
                    finish_reason=(
                        "tool_calls" if tool_calls else
                        finish_reason if finish_reason in {"stop", "length"} else "error"
                    ),
                    applied_reasoning=request.selected_reasoning if effort is not None else None,
                )
        except httpx.RequestError as error:
            if isinstance(error, httpx.TimeoutException):
                raise ProviderError(
                    f"Request to provider {self._name} timed out.",
                    details={"provider": self._name, "failure_kind": "timeout"},
                ) from None
            logger.error("HTTP request to model provider '%s' failed.", self._name)
            raise ProviderError(
                f"Connection to provider {self._name} failed.",
                details={"provider": self._name, "failure_kind": "connection"},
            ) from None
        except (AttributeError, KeyError, IndexError, TypeError, ValueError, RecursionError):
            raise ProviderError(
                f"Provider {self._name} returned an invalid completion or tool call.",
                details={"provider": self._name, "failure_kind": "invalid_response"},
            ) from None

