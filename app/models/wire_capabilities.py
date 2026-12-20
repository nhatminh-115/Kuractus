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


REASONING_OUTPUT_TOKENS = 131_072
LARGE_CONTEXT_THRESHOLD = 128_000
MIN_CLAMPED_OUTPUT_TOKENS = 512

MODEL_MAX_OUTPUT_CEILINGS: dict[str, int] = {
    "gpt-4o": 16_384,
    "gpt-4o-mini": 16_384,
    "gpt-4o-2024-08-06": 16_384,
    "gpt-4o-2024-11-20": 16_384,
    "gpt-4o-mini-2024-07-18": 16_384,
    "gpt-4.1": 32_768,
    "gpt-4.1-mini": 32_768,
    "gpt-4.1-nano": 32_768,
    "o1": 100_000,
    "o1-2024-12-17": 100_000,
    "o3-mini": 100_000,
    "o3-mini-2025-01-31": 100_000,
    "o3": 100_000,
    "o3-2025-04-16": 100_000,
    "o4-mini": 100_000,
    "o4-mini-2025-04-16": 100_000,
    "gpt-5": 128_000,
    "gpt-5-2025-08-07": 128_000,
    "gpt-5-mini": 128_000,
    "gpt-5-mini-2025-08-07": 128_000,
    "gpt-5-nano": 128_000,
    "gpt-5-nano-2025-08-07": 128_000,
    "gpt-5.1": 128_000,
    "gpt-5.1-2025-11-13": 128_000,
    "gpt-5.2": 128_000,
    "gpt-5.2-2025-12-11": 128_000,
    "gpt-5.4": 128_000,
    "gpt-5.4-mini": 128_000,
    "claude-3-5-sonnet-20241022": 8_192,
    "claude-3-5-haiku-20241022": 8_192,
    "claude-sonnet-4-5": 64_000,
    "claude-sonnet-4-5-20250929": 64_000,
    "claude-haiku-4-5": 64_000,
    "claude-haiku-4-5-20251001": 64_000,
    "claude-opus-4-5": 64_000,
    "claude-opus-4-5-20251101": 64_000,
    "claude-sonnet-4-6": 64_000,
    "claude-opus-4-6": 64_000,
    "claude-opus-4-7": 64_000,
    "claude-opus-4-8": 64_000,
    "gemini-2.5-flash": 65_536,
    "gemini-2.5-pro": 65_536,
    "gemini-3-pro-preview": 65_536,
    "gemini-3-flash-preview": 65_536,
    "deepseek-flash": 384_000,
    "deepseek-v4-pro": 384_000,
    "deepseek-reasoner": 65_536,
    "deepseek-chat": 8_192,
}

_MODEL_OUTPUT_CEILING_PREFIXES: tuple[tuple[str, int], ...] = (
    ("gpt-4o", 16_384),
    ("gpt-4.1", 32_768),
    ("gpt-5", 128_000),
    ("claude-3-5-", 8_192),
    ("claude-sonnet-4", 64_000),
    ("claude-opus-4", 64_000),
    ("claude-haiku-4", 64_000),
    ("gemini-2.5", 65_536),
    ("gemini-3-", 65_536),
    ("deepseek-reasoner", 65_536),
)


def max_output_tokens_for_model(provider_name: str | None, model_name: str | None) -> int | None:
    """Return a known hard output token ceiling for the model, or None if unbounded/unknown."""
    model = (model_name or "").strip().lower()
    if not model:
        return None
    if model in MODEL_MAX_OUTPUT_CEILINGS:
        return MODEL_MAX_OUTPUT_CEILINGS[model]
    for prefix, limit in _MODEL_OUTPUT_CEILING_PREFIXES:
        if model.startswith(prefix):
            return limit
    return None


def is_reasoning_enabled_for_budget(
    provider_name: str | None,
    model_name: str | None,
    selected_reasoning: str | None,
) -> bool:
    """Return True when the invocation enables model reasoning or thinking mode."""
    provider = (provider_name or "").strip().lower()
    model = (model_name or "").strip()
    effort = wire_effort(provider, model, selected_reasoning)
    if provider == "deepseek":
        return effort != "none"
    if effort is not None and effort != "none":
        return True
    if provider not in {"openai", "anthropic", "gemini", "ollama", "lmstudio"}:
        return isinstance(selected_reasoning, str) and selected_reasoning.strip().lower() in {
            "low",
            "medium",
            "high",
            "max",
            "xhigh",
        }
    return False


def resolve_output_token_budget(
    base_max_tokens: int,
    *,
    provider_name: str | None = None,
    model_name: str | None = None,
    selected_reasoning: str | None = None,
    context_window: int | None = None,
) -> int:
    """Resolve output max_tokens with reasoning boost, provider ceilings, and small-window clamping."""
    desired = max(1, int(base_max_tokens))
    if (
        context_window is not None
        and context_window >= LARGE_CONTEXT_THRESHOLD
        and is_reasoning_enabled_for_budget(provider_name, model_name, selected_reasoning)
    ):
        desired = max(desired, REASONING_OUTPUT_TOKENS)
    ceiling = max_output_tokens_for_model(provider_name, model_name)
    if ceiling is not None:
        desired = min(desired, ceiling)
    if context_window is not None:
        safe_share = max(MIN_CLAMPED_OUTPUT_TOKENS, context_window // 2)
        desired = min(desired, safe_share)
    return max(1, desired)
