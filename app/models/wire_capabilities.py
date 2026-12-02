"""Capabilities implemented by Kuractus' current provider wire adapters."""

import ipaddress
from urllib.parse import urlsplit

from app.core.settings import settings

OPENAI_HIGH_REASONING = {
    "o1", "o1-2024-12-17", "o3-mini", "o3-mini-2025-01-31",
    "o3", "o3-2025-04-16", "o4-mini", "o4-mini-2025-04-16",
    "gpt-5", "gpt-5-2025-08-07", "gpt-5-mini", "gpt-5-mini-2025-08-07",
    "gpt-5-nano", "gpt-5-nano-2025-08-07", "gpt-5.1", "gpt-5.1-2025-11-13",
}
OPENAI_MAX_REASONING = {"gpt-5.2", "gpt-5.2-2025-12-11", "gpt-5.4", "gpt-5.4-mini"}
CLAUDE_MAX_REASONING = {"claude-sonnet-4-6", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8"}
CLAUDE_HIGH_REASONING = {"claude-opus-4-5", "claude-opus-4-5-20251101"}
OLLAMA_HIGH_REASONING = {"gpt-oss", "gpt-oss:20b", "gpt-oss:120b", "gpt-oss:latest"}
GEMINI_HIGH_REASONING = {"gemini-2.5-flash", "gemini-2.5-pro", "gemini-3-pro-preview", "gemini-3-flash-preview"}
DEEPSEEK_MODELS = {"deepseek-flash", "deepseek-v4-pro"}
DEEPSEEK_CONTEXT_WINDOW = 1_048_576
DEEPSEEK_REASONING_EFFORT = {
    "instant": "none", "low": "low", "medium": "high", "high": "high", "max": "max",
}
OPENAI_TEXT_MODELS = {"gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano"}


def openai_compatible_settings(provider: str) -> tuple[str, str, str | None]:
    if provider == "deepseek":
        key = settings.DEEPSEEK_API_KEY
        return settings.DEEPSEEK_BASE_URL, settings.DEEPSEEK_MODEL_NAME, key.get_secret_value() if key else None
    if provider == "gemini":
        return settings.GEMINI_BASE_URL, settings.GEMINI_MODEL_NAME, settings.GEMINI_API_KEY
    if provider == "local":
        return settings.LOCAL_MODEL_BASE_URL, settings.LOCAL_MODEL_NAME, settings.LOCAL_MODEL_API_KEY
    if provider == "ollama":
        return settings.OLLAMA_BASE_URL, "llama3.2", "ollama"
    if provider == "lmstudio":
        return settings.LMSTUDIO_BASE_URL, "local-model", "lmstudio"
    return settings.OPENAI_BASE_URL, settings.OPENAI_MODEL_NAME, settings.OPENAI_API_KEY


def local_endpoint(url: str) -> bool:
    try:
        parsed = urlsplit(url)
        hostname = parsed.hostname
        if parsed.scheme not in {"http", "https"} or not hostname:
            return False
        if hostname == "localhost":
            return True
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def reasoning_support(provider: str, model: str) -> str:
    if provider == "deepseek" and model in DEEPSEEK_MODELS:
        return "max"
    if (provider == "openai" and model in OPENAI_MAX_REASONING) or (
        provider == "anthropic" and model in CLAUDE_MAX_REASONING
    ):
        return "max"
    if (
        (provider == "openai" and model in OPENAI_HIGH_REASONING)
        or (provider == "anthropic" and model in CLAUDE_HIGH_REASONING)
        or (provider == "ollama" and model in OLLAMA_HIGH_REASONING)
        or (provider == "gemini" and model.removeprefix("models/") in GEMINI_HIGH_REASONING)
    ):
        return "high"
    if provider == "openai" and model in OPENAI_TEXT_MODELS:
        return "fixed_by_model"
    return "unknown"


def tool_support(provider: str, model: str) -> str:
    if provider == "deepseek" and model in DEEPSEEK_MODELS:
        return "supported"
    if provider == "openai" and model in OPENAI_TEXT_MODELS | OPENAI_HIGH_REASONING | OPENAI_MAX_REASONING:
        return "supported"
    if provider == "anthropic" and model in CLAUDE_MAX_REASONING | CLAUDE_HIGH_REASONING | {
        "claude-sonnet-4-5", "claude-sonnet-4-5-20250929", "claude-haiku-4-5", "claude-haiku-4-5-20251001",
    }:
        return "supported"
    if provider == "gemini" and model.removeprefix("models/") in GEMINI_HIGH_REASONING:
        return "supported"
    if provider == "ollama" and model in OLLAMA_HIGH_REASONING:
        return "supported"
    return "unknown"


def wire_effort(provider: str, model: str, effort: str | None) -> str | None:
    if provider == "deepseek":
        return DEEPSEEK_REASONING_EFFORT.get(effort)
    ceiling = reasoning_support(provider, model)
    if ceiling not in {"high", "max"}:
        return None
    if effort in {"low", "medium", "high"}:
        return effort
    if effort == "max" and ceiling == "max":
        return "xhigh" if provider == "openai" else "max"
    return None
