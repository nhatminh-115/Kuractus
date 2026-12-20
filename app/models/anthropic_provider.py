"""Anthropic Messages API adapter with provider-neutral chat and tool DTOs."""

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
    safe_transport_error_type,
)
from app.models.wire_capabilities import wire_effort


MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4


def _attach_cache_control_to_message(message: dict[str, Any]) -> bool:
    """Attach an ephemeral cache breakpoint to the last non-empty block in a converted message."""
    content = message.get("content")
    if not isinstance(content, list):
        return False
    for block in reversed(content):
        if not isinstance(block, dict):
            continue
        if block.get("type") == "text" and not block.get("text"):
            continue
        block["cache_control"] = {"type": "ephemeral"}
        return True
    return False


def _apply_message_cache_breakpoints(messages: list[dict[str, Any]], *, max_breakpoints: int) -> None:
    """Place up to two cache breakpoints on stable prefix messages before the newest turn."""
    if max_breakpoints <= 0 or len(messages) < 2:
        return
    # Prefer the second-to-last message (immediate pre-turn prefix) and a sliding anchor one
    # exchange earlier so multi-round tool loops read the previous write and extend the prefix.
    target_indices: list[int] = []
    if len(messages) >= 4 and max_breakpoints >= 2:
        target_indices.append(len(messages) - 4)
    target_indices.append(len(messages) - 2)

    placed: set[int] = set()
    budget = min(2, max_breakpoints)
    for start_idx in target_indices:
        if len(placed) >= budget:
            break
        for idx in range(start_idx, -1, -1):
            if idx in placed:
                continue
            if _attach_cache_control_to_message(messages[idx]):
                placed.add(idx)
                break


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
                    blocks.append({
                        "type": "tool_use",
                        "id": call.id,
                        "name": call.name,
                        "input": canonicalize_json_value(call.arguments) if isinstance(call.arguments, dict) else call.arguments,
                    })
            if not blocks:
                blocks.append({"type": "text", "text": ""})
            target_role = "assistant" if role == ModelRole.ASSISTANT.value else "user"
            if converted and converted[-1]["role"] == target_role and isinstance(converted[-1]["content"], list):
                converted[-1]["content"].extend(blocks)
            else:
                converted.append({"role": target_role, "content": blocks})
        return "\n\n".join(system_parts), converted

    @staticmethod
    def _tools(tools: list[Any] | None, *, cache_breakpoint: bool = True) -> list[dict[str, Any]] | None:
        if not tools:
            return None
        sorted_tools = sorted(tools, key=lambda tool: tool.name)
        converted = [
            {
                "name": tool.name,
                "description": tool.description,
                "input_schema": canonicalize_json_value(tool.parameters),
            }
            for tool in sorted_tools
        ]
        if cache_breakpoint and converted:
            converted[-1]["cache_control"] = {"type": "ephemeral"}
        return converted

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
        remaining_breakpoints = MAX_ANTHROPIC_CACHE_BREAKPOINTS
        if system:
            payload["system"] = [
                {
                    "type": "text",
                    "text": system,
                    "cache_control": {"type": "ephemeral"},
                }
            ]
            remaining_breakpoints -= 1
        tools = self._tools(request.tools, cache_breakpoint=remaining_breakpoints > 0)
        if tools:
            payload["tools"] = tools
            if remaining_breakpoints > 0:
                remaining_breakpoints -= 1
        _apply_message_cache_breakpoints(messages, max_breakpoints=remaining_breakpoints)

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
            raw_input = safe_non_negative_int(usage_data.get("input_tokens")) if isinstance(usage_data, dict) else 0
            cache_read = safe_non_negative_int(usage_data.get("cache_read_input_tokens")) if isinstance(usage_data, dict) else 0
            cache_creation = safe_non_negative_int(usage_data.get("cache_creation_input_tokens")) if isinstance(usage_data, dict) else 0
            output_tokens = safe_non_negative_int(usage_data.get("output_tokens")) if isinstance(usage_data, dict) else 0
            prompt_tokens = raw_input + cache_read + cache_creation
            return ModelResponse(
                content="\n".join(content),
                tool_calls=tool_calls,
                usage=ModelUsage(
                    prompt_tokens=prompt_tokens,
                    completion_tokens=output_tokens,
                    total_tokens=prompt_tokens + output_tokens,
                    cached_prompt_tokens=cache_read,
                    cache_creation_tokens=cache_creation,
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
