"""Anthropic Messages API adapter with provider-neutral chat and tool DTOs."""

from typing import Any

import httpx

from app.core.errors import ProviderError
from app.core.logging import logger
from app.core.settings import settings
from app.core.tls import default_ssl_context
from app.models.base import ChatMessage, ModelRequest, ModelResponse, ModelRole, ModelUsage, ToolCallRequest
from app.models.provider import ModelProvider
from app.models.provider_diagnostics import (
    failure_description,
    is_tls_verification_error,
    safe_transport_error_type,
)
from app.models.wire_capabilities import wire_effort


class AnthropicModelProvider(ModelProvider):
    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        model_name: str | None = None,
        request_timeout_seconds: float | None = None,
    ) -> None:
        self._api_key = api_key or settings.ANTHROPIC_API_KEY or ""
        self._base_url = (base_url or settings.ANTHROPIC_BASE_URL).rstrip("/")
        self._model_name = model_name or settings.ANTHROPIC_MODEL_NAME
        self._request_timeout_seconds = request_timeout_seconds or settings.MODEL_REQUEST_TIMEOUT_SECONDS

    @property
    def name(self) -> str:
        return "anthropic"

    @staticmethod
    def _messages(messages: list[ChatMessage]) -> tuple[str, list[dict[str, Any]]]:
        system_parts: list[str] = []
        converted: list[dict[str, Any]] = []
        for message in messages:
            role = message.role.value if hasattr(message.role, "value") else str(message.role)
            if role == ModelRole.SYSTEM.value:
                if message.content:
                    system_parts.append(message.content)
                continue
            if role == ModelRole.TOOL.value:
                result_block = {
                    "type": "tool_result",
                    "tool_use_id": message.tool_call_id or "",
                    "content": message.content or "",
                }
                if converted and converted[-1]["role"] == "user":
                    current = converted[-1]["content"]
                    converted[-1]["content"] = [*current, result_block] if isinstance(current, list) else [{"type": "text", "text": current}, result_block]
                else:
                    converted.append({"role": "user", "content": [result_block]})
                continue

            blocks: list[dict[str, Any]] = []
            if message.content:
                blocks.append({"type": "text", "text": message.content})
            if role == ModelRole.ASSISTANT.value and message.tool_calls:
                for call in message.tool_calls:
                    blocks.append({"type": "tool_use", "id": call.id, "name": call.name, "input": call.arguments})
            if not blocks:
                blocks.append({"type": "text", "text": ""})
            target_role = "assistant" if role == ModelRole.ASSISTANT.value else "user"
            if converted and converted[-1]["role"] == target_role and isinstance(converted[-1]["content"], list):
                converted[-1]["content"].extend(blocks)
            else:
                converted.append({"role": target_role, "content": blocks})
        return "\n\n".join(system_parts), converted

    @staticmethod
    def _tools(tools: list[Any] | None) -> list[dict[str, Any]] | None:
        if not tools:
            return None
        return [
            {"name": tool.name, "description": tool.description, "input_schema": tool.parameters}
            for tool in tools
        ]

    async def generate(self, request: ModelRequest) -> ModelResponse:
        if not self._api_key:
            raise ProviderError("The Claude API key is not configured.")
        system, messages = self._messages(request.messages)
        model = request.selected_model or self._model_name
        effort = wire_effort(self.name, model, request.selected_reasoning)
        payload: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "max_tokens": request.max_tokens,
            "temperature": request.temperature,
        }
        if effort is not None:
            payload["output_config"] = {"effort": effort}
        if system:
            payload["system"] = system
        tools = self._tools(request.tools)
        if tools:
            payload["tools"] = tools

        headers = {
            "x-api-key": self._api_key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        url = f"{self._base_url}/messages"
        try:
            async with httpx.AsyncClient(
                timeout=self._request_timeout_seconds,
                verify=default_ssl_context(),
            ) as client:
                response = await client.post(url, headers=headers, json=payload)
            if response.status_code >= 400:
                raise ProviderError(
                    f"Claude returned status {response.status_code}.",
                    details={"status_code": response.status_code},
                )
            data = response.json()
            stop_reason = data.get("stop_reason")
            content: list[str] = []
            tool_calls: list[ToolCallRequest] = []
            truncated_tool_call = False
            for block in data.get("content", []):
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and isinstance(block.get("text"), str):
                    content.append(block["text"])
                elif block.get("type") == "tool_use":
                    if stop_reason == "tool_use":
                        arguments = block.get("input")
                        if not isinstance(arguments, dict):
                            raise ValueError("Claude tool arguments are not a JSON object.")
                        tool_calls.append(ToolCallRequest(
                            id=block["id"], name=block["name"], arguments=arguments,
                        ))
                    elif stop_reason in {"max_tokens", "model_context_window_exceeded"}:
                        truncated_tool_call = True
            usage_data = data.get("usage", {})
            input_tokens = usage_data.get("input_tokens", 0) if isinstance(usage_data, dict) else 0
            output_tokens = usage_data.get("output_tokens", 0) if isinstance(usage_data, dict) else 0
            return ModelResponse(
                content="\n".join(content),
                tool_calls=tool_calls,
                usage=ModelUsage(
                    prompt_tokens=input_tokens if isinstance(input_tokens, int) else 0,
                    completion_tokens=output_tokens if isinstance(output_tokens, int) else 0,
                    total_tokens=(input_tokens if isinstance(input_tokens, int) else 0) + (output_tokens if isinstance(output_tokens, int) else 0),
                ),
                finish_reason=(
                    "tool_calls" if stop_reason == "tool_use" and tool_calls
                    else "length" if stop_reason in {"max_tokens", "model_context_window_exceeded"}
                    else "stop" if stop_reason in {"end_turn", "stop_sequence"}
                    else "error"
                ),
                applied_reasoning=request.selected_reasoning if effort is not None else None,
                provider_diagnostics={"truncated_tool_call": True} if truncated_tool_call else {},
            )
        except httpx.RequestError as error:
            if is_tls_verification_error(error):
                logger.error("TLS certificate verification failed for Anthropic.")
                raise ProviderError(
                    failure_description("tls_verification")[1],
                    details={
                        "provider": self.name,
                        "failure_kind": "tls_verification",
                        "transport_error_type": safe_transport_error_type(error),
                    },
                ) from None
            logger.error("HTTP request to Anthropic failed.")
            raise ProviderError("Connection to Claude failed.") from None
        except (AttributeError, KeyError, TypeError, ValueError):
            raise ProviderError("Claude returned an invalid completion or tool call.") from None
