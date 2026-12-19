"""Dynamic model and local provider discovery service for Kuractus."""

import asyncio
import hashlib
import json
import random
import re
from typing import Any, Dict, List, Literal, Optional, Tuple
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
import httpx
from pydantic import BaseModel, Field

from app.core.logging import logger
from app.core.settings import settings
from app.core.tls import default_ssl_context
from app.models.openai_provider import OpenAICompatibleProvider
from app.models.anthropic_provider import AnthropicModelProvider
from app.models.provider_diagnostics import failure_description, is_tls_verification_error, safe_transport_error_type
from app.models.router import ModelRouter, model_router
from app.models.wire_capabilities import (
    DEEPSEEK_CONTEXT_WINDOW, DEEPSEEK_MODELS, local_endpoint, openai_compatible_settings, reasoning_support, tool_support,
)
from app.models.routing_policy import ProviderMetadata

_SENSITIVE_PROVIDER_URL_QUERY_NAMES = {
    "key", "apikey", "xapikey", "accesskey", "clientkey", "privatekey", "secretkey",
    "token", "accesstoken", "refreshtoken", "auth", "authorization", "password", "passwd",
    "secret", "clientsecret", "credential", "credentials", "bearer", "jwt", "sig", "signature",
    "code", "ticket", "session", "sessionid",
}
_SENSITIVE_PROVIDER_URL_QUERY_PARTS = {
    "token", "secret", "password", "passwd", "authorization", "credential", "credentials",
    "bearer", "jwt", "sig", "signature", "ticket", "session",
}

MAX_PROVIDER_JSON_RESPONSE_BYTES = 2 * 1024 * 1024
MAX_CAPABILITY_PROBE_RESPONSE_BYTES = 256 * 1024
MAX_DISCOVERED_MODELS = 256
MAX_RUNTIME_CAPABILITIES = 64
MAX_RUNTIME_CAPABILITY_CHARS = 128
MAX_MODEL_ID_CHARS = 256
CLOUD_DISCOVERY_TIMEOUT_SECONDS = 15.0
CLOUD_DISCOVERY_MAX_ATTEMPTS = 3
CLOUD_DISCOVERY_RETRYABLE_STATUSES = frozenset({429, 502, 503, 504, 529})
CLOUD_DISCOVERY_RETRYABLE_EXCEPTIONS = (
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.ReadTimeout,
    httpx.RemoteProtocolError,
)


class ModelEntry(BaseModel):
    """Normalized descriptor of an individual model."""

    id: str
    label: str
    capabilities: List[str] = Field(default_factory=list)
    tool_support: Literal["supported", "unsupported", "unknown"] = "unknown"
    context_window: Optional[int] = None
    reasoning_support: Literal["instant", "low", "medium", "high", "max", "fixed_by_model", "unsupported", "unknown"] = "unknown"
    vision_support: Optional[bool] = False
    structured_output_support: Optional[bool] = None


class ProviderDiagnostic(BaseModel):
    """Allowlisted, non-secret diagnostic metadata for provider discovery."""

    failure_kind: str
    category: str
    status_code: Optional[int] = None
    transport_error_type: Optional[str] = None
    message: str


class ProviderEntry(BaseModel):
    """Normalized descriptor of a model provider."""

    id: str
    label: str
    kind: Literal["local", "cloud"]
    available: bool
    base_url: str
    models: List[ModelEntry] = Field(default_factory=list)
    privacy_status: Literal["local", "cloud", "airgap"] = "local"
    diagnostic: Optional[ProviderDiagnostic] = None


class ModelCatalogResponse(BaseModel):
    """Response payload for GET /v1/models."""

    providers: List[ProviderEntry]


class CapabilityProbeResult(BaseModel):
    """Result of user-triggered model capability probe."""

    provider_id: str
    model_id: str
    tool_support: Literal["supported", "unsupported", "unknown"]
    details: str


def public_provider_base_url(base_url: str) -> str:
    """Hide URL credentials in public model-catalog metadata without changing router config."""
    if not isinstance(base_url, str) or not base_url:
        return ""

    try:
        parsed = urlsplit(base_url)
    except ValueError:
        return ""

    # Provider endpoints are expected to be absolute URLs. Fail closed for malformed
    # or non-URL values rather than reflecting an opaque credential-bearing string.
    if not parsed.netloc:
        return ""

    safe_netloc = parsed.netloc.rsplit("@", 1)[-1]
    if not safe_netloc:
        return ""

    safe_query = []
    for name, value in parse_qsl(parsed.query, keep_blank_values=True):
        parts = re.findall(r"[a-z0-9]+", name.lower())
        normalized = "".join(parts)
        sensitive = (
            normalized in _SENSITIVE_PROVIDER_URL_QUERY_NAMES
            or any(part in _SENSITIVE_PROVIDER_URL_QUERY_PARTS for part in parts)
            or (len(parts) > 1 and parts[-1] == "key")
        )
        safe_query.append((name, "[REDACTED]" if sensitive else value))

    return urlunsplit((parsed.scheme, safe_netloc, parsed.path, urlencode(safe_query), ""))


def extract_runtime_tool_capability(raw_model: Dict[str, Any]) -> Optional[Literal["supported", "unsupported"]]:
    """Extract explicit tool capability metadata reported by local runtime, when available."""
    recognized = ("tools", "tool_calls", "function_calling", "functions")

    def classify(value: Any) -> Optional[Literal["supported", "unsupported"]]:
        if isinstance(value, list):
            values = {str(item).lower() for item in value[:MAX_RUNTIME_CAPABILITIES]}
            if any(name in values for name in recognized):
                return "supported"
        elif isinstance(value, dict):
            if any(value.get(name) is True for name in recognized):
                return "supported"
            if any(value.get(name) is False for name in recognized):
                return "unsupported"
        return None

    explicit = classify(raw_model.get("capabilities"))
    if explicit is not None:
        return explicit

    if raw_model.get("tools") is True or raw_model.get("tool_calls") is True:
        return "supported"
    if raw_model.get("tools") is False or raw_model.get("tool_calls") is False:
        return "unsupported"

    details = raw_model.get("details")
    if isinstance(details, dict):
        return classify(details.get("capabilities"))
    return None


def infer_tool_support(model_id: str) -> Literal["supported", "unsupported", "unknown"]:
    """Conservative fallback: returns unknown without model-name regex heuristics."""
    return "unknown"


def extract_runtime_capabilities(raw_model: Dict[str, Any]) -> List[str]:
    """Return a bounded list of capability names explicitly reported by the provider."""
    value = raw_model.get("capabilities")
    if isinstance(value, list):
        return [
            item[:MAX_RUNTIME_CAPABILITY_CHARS]
            for item in value[:MAX_RUNTIME_CAPABILITIES]
            if isinstance(item, str)
        ]
    if isinstance(value, dict):
        return [
            key[:MAX_RUNTIME_CAPABILITY_CHARS]
            for key, enabled in list(value.items())[:MAX_RUNTIME_CAPABILITIES]
            if isinstance(key, str) and enabled is True
        ]
    details = raw_model.get("details")
    if isinstance(details, dict):
        nested = details.get("capabilities")
        if isinstance(nested, list):
            return [
                item[:MAX_RUNTIME_CAPABILITY_CHARS]
                for item in nested[:MAX_RUNTIME_CAPABILITIES]
                if isinstance(item, str)
            ]
        if isinstance(nested, dict):
            return [
                key[:MAX_RUNTIME_CAPABILITY_CHARS]
                for key, enabled in list(nested.items())[:MAX_RUNTIME_CAPABILITIES]
                if isinstance(key, str) and enabled is True
            ]
    return []


async def _request_bounded_json(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    *,
    max_bytes: int,
    **kwargs: Any,
) -> Tuple[int, Any | None]:
    """Read a provider JSON response with a decoded-body byte limit."""
    async with client.stream(method, url, **kwargs) as response:
        status_code = response.status_code
        if status_code != 200:
            return status_code, None

        body = bytearray()
        async for chunk in response.aiter_bytes(chunk_size=65536):
            if len(body) + len(chunk) > max_bytes:
                return status_code, None
            body.extend(chunk)

        try:
            return status_code, json.loads(body)
        except (UnicodeDecodeError, json.JSONDecodeError, RecursionError):
            return status_code, None


def _build_diagnostic(
    failure_kind: str,
    *,
    status_code: Optional[int] = None,
    error: Optional[BaseException] = None,
) -> ProviderDiagnostic:
    """Create a strictly allowlisted discovery diagnostic without raw body or exception text."""
    category, message = failure_description(failure_kind, status_code)
    return ProviderDiagnostic(
        failure_kind=failure_kind,
        category=category,
        status_code=status_code,
        transport_error_type=safe_transport_error_type(error) if error is not None else None,
        message=message,
    )


def _classify_transport_error(exc: BaseException) -> str:
    """Classify a transport exception into an allowlisted discovery failure kind."""
    if is_tls_verification_error(exc):
        return "tls_verification"
    if isinstance(exc, httpx.TimeoutException):
        return "timeout"
    if isinstance(exc, ValueError):
        return "invalid_response"
    return "connection"


def _is_transient_diagnostic(diagnostic: Optional[ProviderDiagnostic]) -> bool:
    """Return True only for transient discovery failures eligible for stale-cache retention."""
    if diagnostic is None:
        return False
    if diagnostic.failure_kind in {"timeout", "connection"}:
        return True
    if diagnostic.failure_kind == "http_status" and diagnostic.status_code is not None:
        return diagnostic.status_code == 429 or 500 <= diagnostic.status_code <= 599
    return False


def _key_fingerprint(api_key: str) -> str:
    """Return a non-secret digest of an API key for cache invalidation."""
    return hashlib.sha256(api_key.encode("utf-8")).hexdigest()


class ModelDiscoveryService:
    """Discovers and registers local (Ollama, LM Studio) and cloud model providers."""

    def __init__(self) -> None:
        self._probed_cache: Dict[str, Literal["supported", "unsupported", "unknown"]] = {}
        self._cloud_catalog_cache: Dict[Tuple[str, str, str], ProviderEntry] = {}

    def _resolve_tool_support(
        self,
        cache_key: str,
        raw_model: Dict[str, Any],
    ) -> Literal["supported", "unsupported", "unknown"]:
        """
        Priority order for tool capability classification:
        1. Explicit capability metadata reported by the local runtime, when available
        2. Successful / verified explicit capability probe
        3. Otherwise 'unknown'
        """
        explicit_cap = extract_runtime_tool_capability(raw_model)
        if explicit_cap is not None:
            return explicit_cap

        if cache_key in self._probed_cache and self._probed_cache[cache_key] != "unknown":
            return self._probed_cache[cache_key]

        return "unknown"

    async def discover_ollama(
        self,
        base_url: Optional[str] = None,
        timeout: float = 1.0,
    ) -> ProviderEntry:
        """Probe the configured Ollama runtime without buffering an unbounded catalog."""
        target_v1 = (base_url or settings.OLLAMA_BASE_URL).rstrip("/")
        native_base = target_v1[:-3] if target_v1.endswith("/v1") else target_v1
        models: List[ModelEntry] = []
        is_available = False

        try:
            async with httpx.AsyncClient(timeout=timeout, verify=default_ssl_context()) as client:
                status_code, data = await _request_bounded_json(
                    client,
                    "GET",
                    f"{native_base}/api/tags",
                    max_bytes=MAX_PROVIDER_JSON_RESPONSE_BYTES,
                )
                if status_code != 200:
                    status_code, data = await _request_bounded_json(
                        client,
                        "GET",
                        f"{target_v1}/models",
                        max_bytes=MAX_PROVIDER_JSON_RESPONSE_BYTES,
                    )

                if status_code == 200 and isinstance(data, dict):
                    is_available = True
                    raw_models = data.get("models", []) if "models" in data else data.get("data", [])
                    if isinstance(raw_models, list):
                        for raw_model in raw_models[:MAX_DISCOVERED_MODELS]:
                            if not isinstance(raw_model, dict):
                                continue
                            model_id = raw_model.get("name") or raw_model.get("model") or raw_model.get("id")
                            if not isinstance(model_id, str) or not model_id or len(model_id) > MAX_MODEL_ID_CHARS:
                                continue
                            cache_key = f"ollama:{public_provider_base_url(target_v1)}:{model_id}"
                            models.append(
                                ModelEntry(
                                    id=model_id,
                                    label=model_id,
                                    capabilities=[cap for cap in extract_runtime_capabilities(raw_model) if cap not in {"vision", "image", "vision_input"}],
                                    tool_support=(tool_support("ollama", model_id) if tool_support("ollama", model_id) == "supported" else self._resolve_tool_support(cache_key, raw_model)),
                                    reasoning_support=reasoning_support("ollama", model_id),
                                )
                            )
        except (httpx.RequestError, httpx.HTTPError, OSError) as exc:
            logger.debug(
                "Ollama local discovery probe failed (expected if not running; error type: %s).",
                type(exc).__name__,
            )

        return ProviderEntry(
            id="ollama",
            label="Ollama",
            kind="local",
            available=is_available,
            base_url=target_v1,
            models=models,
            privacy_status="local" if local_endpoint(target_v1) else "cloud",
        )

    async def discover_lmstudio(
        self,
        base_url: Optional[str] = None,
        timeout: float = 1.0,
    ) -> ProviderEntry:
        """Probe configured LM Studio without buffering an unbounded catalog."""
        target_v1 = (base_url or settings.LMSTUDIO_BASE_URL).rstrip("/")
        models: List[ModelEntry] = []
        is_available = False

        try:
            async with httpx.AsyncClient(timeout=timeout, verify=default_ssl_context()) as client:
                status_code, data = await _request_bounded_json(
                    client,
                    "GET",
                    f"{target_v1}/models",
                    max_bytes=MAX_PROVIDER_JSON_RESPONSE_BYTES,
                )
                if status_code == 200 and isinstance(data, dict):
                    is_available = True
                    raw_models = data.get("data", [])
                    if isinstance(raw_models, list):
                        for raw_model in raw_models[:MAX_DISCOVERED_MODELS]:
                            if not isinstance(raw_model, dict):
                                continue
                            model_id = raw_model.get("id")
                            if not isinstance(model_id, str) or not model_id or len(model_id) > MAX_MODEL_ID_CHARS:
                                continue
                            cache_key = f"lmstudio:{public_provider_base_url(target_v1)}:{model_id}"
                            models.append(
                                ModelEntry(
                                    id=model_id,
                                    label=model_id,
                                    capabilities=[cap for cap in extract_runtime_capabilities(raw_model) if cap not in {"vision", "image", "vision_input"}],
                                    tool_support=self._resolve_tool_support(cache_key, raw_model),
                                )
                            )
        except (httpx.RequestError, httpx.HTTPError, OSError) as exc:
            logger.debug(
                "LM Studio local discovery probe failed (expected if not running; error type: %s).",
                type(exc).__name__,
            )

        return ProviderEntry(
            id="lmstudio",
            label="LM Studio",
            kind="local",
            available=is_available,
            base_url=target_v1,
            models=models,
            privacy_status="local" if local_endpoint(target_v1) else "cloud",
        )

    def get_cloud_openai(self) -> ProviderEntry:
        """Construct the configured OpenAI-compatible provider entry without exposing credentials."""
        provider_id = settings.MODEL_PROVIDER if settings.MODEL_PROVIDER in {"openai", "gemini", "deepseek", "local"} else "openai"
        provider_label = {"openai": "ChatGPT", "gemini": "Gemini", "deepseek": "DeepSeek", "local": "Local"}[provider_id]
        local = provider_id == "local"
        base_url, default_model, api_key = openai_compatible_settings(provider_id)
        is_configured = bool((api_key and api_key.strip()) or local)

        models: List[ModelEntry] = []
        if is_configured:
            known_openai = [default_model] if provider_id != "openai" else [default_model, "gpt-4o", "gpt-4o-mini", "o3-mini"]
            seen = set()
            for m in known_openai:
                if m not in seen:
                    seen.add(m)
                    models.append(
                        ModelEntry(
                            id=m,
                            label=m,
                            capabilities=["general", "code", "reasoning", "research"],
                            tool_support=tool_support(provider_id, m),
                            reasoning_support=reasoning_support(provider_id, m),
                        )
                    )

        return ProviderEntry(
            id=provider_id,
            label=provider_label,
            kind="local" if local else "cloud",
            available=is_configured,
            base_url=base_url,
            models=models,
            privacy_status="local" if local and local_endpoint(base_url) else "cloud",
        )

    def _clear_provider_cache(self, provider_id: str, *, preserve_key: Optional[Tuple[str, str, str]] = None) -> None:
        """Evict cached cloud discovery entries for provider_id, optionally keeping one active key."""
        for key in [k for k in self._cloud_catalog_cache if k[0] == provider_id and k != preserve_key]:
            del self._cloud_catalog_cache[key]

    def _apply_cloud_cache(
        self,
        *,
        provider_id: str,
        base_url: str,
        api_key: str,
        live_entry: ProviderEntry,
        allow_cached_fallback: bool,
    ) -> ProviderEntry:
        """Cache healthy cloud entries and selectively reuse them on transient read-only failures."""
        if live_entry.kind != "cloud":
            return live_entry

        cache_key = (provider_id, base_url, _key_fingerprint(api_key))
        if live_entry.available and live_entry.models:
            self._clear_provider_cache(provider_id, preserve_key=cache_key)
            self._cloud_catalog_cache[cache_key] = live_entry.model_copy(update={"diagnostic": None}, deep=True)
            return live_entry

        if _is_transient_diagnostic(live_entry.diagnostic):
            self._clear_provider_cache(provider_id, preserve_key=cache_key)
            if allow_cached_fallback and cache_key in self._cloud_catalog_cache:
                cached = self._cloud_catalog_cache[cache_key]
                return cached.model_copy(update={"diagnostic": live_entry.diagnostic}, deep=True)
            return live_entry

        self._clear_provider_cache(provider_id)
        return live_entry

    async def _probe_cloud_models(
        self,
        *,
        provider_id: str,
        base_url: str,
        headers: Dict[str, str],
        timeout: float,
    ) -> Tuple[Optional[List[Any]], Optional[ProviderDiagnostic]]:
        """Fetch {base_url}/models with bounded retries and safe diagnostic classification."""
        url = f"{base_url}/models"
        last_diagnostic: Optional[ProviderDiagnostic] = None
        try:
            async with httpx.AsyncClient(timeout=timeout, verify=default_ssl_context()) as client:
                for attempt in range(1, CLOUD_DISCOVERY_MAX_ATTEMPTS + 1):
                    try:
                        status_code, data = await _request_bounded_json(
                            client,
                            "GET",
                            url,
                            max_bytes=MAX_PROVIDER_JSON_RESPONSE_BYTES,
                            headers=headers,
                        )
                    except CLOUD_DISCOVERY_RETRYABLE_EXCEPTIONS as exc:
                        failure_kind = _classify_transport_error(exc)
                        last_diagnostic = _build_diagnostic(failure_kind, error=exc)
                        if failure_kind == "tls_verification":
                            logger.warning(
                                "Configured %s model discovery failed TLS verification (%s).",
                                provider_id,
                                type(exc).__name__,
                            )
                            return None, last_diagnostic
                        logger.warning(
                            "Configured %s model discovery failed (%s, attempt %d/%d).",
                            provider_id,
                            type(exc).__name__,
                            attempt,
                            CLOUD_DISCOVERY_MAX_ATTEMPTS,
                        )
                        if attempt < CLOUD_DISCOVERY_MAX_ATTEMPTS:
                            await asyncio.sleep(min(0.6, 0.2 * attempt + random.random() * 0.2))
                            continue
                        return None, last_diagnostic
                    except (httpx.RequestError, httpx.HTTPError, OSError, ValueError) as exc:
                        failure_kind = _classify_transport_error(exc)
                        logger.warning(
                            "Configured %s model discovery failed (%s).",
                            provider_id,
                            type(exc).__name__,
                        )
                        return None, _build_diagnostic(failure_kind, error=exc)

                    if status_code == 200:
                        raw_models = data.get("data") if isinstance(data, dict) else None
                        if isinstance(raw_models, list):
                            return raw_models, None
                        logger.warning(
                            "Configured %s model discovery returned an invalid or oversized payload (HTTP 200).",
                            provider_id,
                        )
                        return None, _build_diagnostic("invalid_response", status_code=200)

                    last_diagnostic = _build_diagnostic("http_status", status_code=status_code)
                    logger.warning(
                        "Configured %s model discovery returned HTTP %d (attempt %d/%d).",
                        provider_id,
                        status_code,
                        attempt,
                        CLOUD_DISCOVERY_MAX_ATTEMPTS,
                    )
                    if status_code in CLOUD_DISCOVERY_RETRYABLE_STATUSES and attempt < CLOUD_DISCOVERY_MAX_ATTEMPTS:
                        await asyncio.sleep(min(0.6, 0.2 * attempt + random.random() * 0.2))
                        continue
                    return None, last_diagnostic
        except (httpx.RequestError, httpx.HTTPError, OSError, ValueError) as exc:
            failure_kind = _classify_transport_error(exc)
            logger.warning(
                "Configured %s model discovery failed (%s).",
                provider_id,
                type(exc).__name__,
            )
            return None, _build_diagnostic(failure_kind, error=exc)

        return None, last_diagnostic or _build_diagnostic("connection")

    async def discover_cloud_openai(
        self,
        timeout: float = CLOUD_DISCOVERY_TIMEOUT_SECONDS,
        *,
        allow_cached_fallback: bool = False,
    ) -> ProviderEntry:
        """Verify the configured cloud endpoint and expose only models it reports."""
        provider_id = settings.MODEL_PROVIDER if settings.MODEL_PROVIDER in {"openai", "gemini", "deepseek", "local"} else "openai"
        provider_label = {"openai": "ChatGPT", "gemini": "Gemini", "deepseek": "DeepSeek", "local": "Local"}[provider_id]
        local = provider_id == "local"
        base_url, default_model, key = openai_compatible_settings(provider_id)
        base_url = base_url.rstrip("/")
        api_key = (key or "").strip()
        if not api_key and not local:
            self._clear_provider_cache(provider_id)
            return ProviderEntry(
                id=provider_id,
                label=provider_label,
                kind="cloud",
                available=False,
                base_url=base_url,
                models=[],
                privacy_status="cloud",
                diagnostic=_build_diagnostic("configuration"),
            )

        raw_models, diagnostic = await self._probe_cloud_models(
            provider_id=provider_id,
            base_url=base_url,
            headers={"Authorization": f"Bearer {api_key}"} if api_key else {},
            timeout=timeout,
        )
        models: List[ModelEntry] = []
        if raw_models is not None:
            seen: set[str] = set()
            for raw_model in raw_models[:MAX_DISCOVERED_MODELS]:
                if not isinstance(raw_model, dict):
                    continue
                model_id = raw_model.get("id")
                if not isinstance(model_id, str) or not model_id or len(model_id) > MAX_MODEL_ID_CHARS or model_id in seen:
                    continue
                seen.add(model_id)
                models.append(
                    self._deepseek_entry(model_id, raw_model) if provider_id == "deepseek" else ModelEntry(
                        id=model_id,
                        label=model_id,
                        capabilities=["general"],
                        tool_support=tool_support(provider_id, model_id),
                        reasoning_support=reasoning_support(provider_id, model_id),
                    )
                )
            if not models and diagnostic is None:
                diagnostic = _build_diagnostic("invalid_response", status_code=200)

        if provider_id == "deepseek":
            models.sort(key=lambda model: (model.id != default_model, model.id != "deepseek-flash"))
        live_entry = ProviderEntry(
            id=provider_id,
            label=provider_label,
            kind="local" if local else "cloud",
            available=bool(models),
            base_url=base_url,
            models=models,
            privacy_status="local" if local and local_endpoint(base_url) else "cloud",
            diagnostic=diagnostic if not models else None,
        )
        return self._apply_cloud_cache(
            provider_id=provider_id,
            base_url=base_url,
            api_key=api_key,
            live_entry=live_entry,
            allow_cached_fallback=allow_cached_fallback,
        )

    @staticmethod
    def _deepseek_entry(model_id: str, raw_model: dict[str, Any]) -> ModelEntry:
        name = raw_model.get("name")
        context_window = raw_model.get("context_window")
        if type(context_window) is not int or context_window <= 0:
            context_window = DEEPSEEK_CONTEXT_WINDOW if model_id in DEEPSEEK_MODELS else None
        reasoning = reasoning_support("deepseek", model_id)
        effort = raw_model.get("effort")
        levels = effort.get("supported_levels") if isinstance(effort, dict) else None
        if isinstance(levels, list):
            reasoning = next((level for level in ("max", "high", "low") if level in levels), reasoning)
        tools = extract_runtime_tool_capability(raw_model) or tool_support("deepseek", model_id)
        return ModelEntry(
            id=model_id,
            label=name[:MAX_MODEL_ID_CHARS] if isinstance(name, str) and name else model_id,
            capabilities=["general", "code", "reasoning", "research"] if model_id in DEEPSEEK_MODELS else ["general"],
            context_window=context_window,
            tool_support=tools,
            reasoning_support=reasoning,
        )

    async def discover_anthropic(
        self,
        timeout: float = CLOUD_DISCOVERY_TIMEOUT_SECONDS,
        *,
        allow_cached_fallback: bool = False,
    ) -> ProviderEntry:
        """Verify the configured Anthropic endpoint and expose only models it reports."""
        api_key = (settings.ANTHROPIC_API_KEY or "").strip()
        base_url = (settings.ANTHROPIC_BASE_URL or "https://api.anthropic.com/v1").rstrip("/")
        if not api_key:
            self._clear_provider_cache("anthropic")
            return ProviderEntry(
                id="anthropic",
                label="Claude",
                kind="cloud",
                available=False,
                base_url=base_url,
                models=[],
                privacy_status="cloud",
                diagnostic=_build_diagnostic("configuration"),
            )

        raw_models, diagnostic = await self._probe_cloud_models(
            provider_id="anthropic",
            base_url=base_url,
            headers={"x-api-key": api_key, "anthropic-version": "2023-06-01"},
            timeout=timeout,
        )
        models: List[ModelEntry] = []
        if raw_models is not None:
            seen: set[str] = set()
            for raw_model in raw_models[:MAX_DISCOVERED_MODELS]:
                if not isinstance(raw_model, dict):
                    continue
                model_id = raw_model.get("id")
                if not isinstance(model_id, str) or not model_id or len(model_id) > MAX_MODEL_ID_CHARS or model_id in seen:
                    continue
                seen.add(model_id)
                label = raw_model.get("display_name")
                models.append(
                    ModelEntry(
                        id=model_id,
                        label=label if isinstance(label, str) and label else model_id,
                        capabilities=["general", "code", "reasoning", "research"],
                        tool_support=tool_support("anthropic", model_id),
                        reasoning_support=reasoning_support("anthropic", model_id),
                    )
                )
            if not models and diagnostic is None:
                diagnostic = _build_diagnostic("invalid_response", status_code=200)

        live_entry = ProviderEntry(
            id="anthropic",
            label="Claude",
            kind="cloud",
            available=bool(models),
            base_url=base_url,
            models=models,
            privacy_status="cloud",
            diagnostic=diagnostic if not models else None,
        )
        return self._apply_cloud_cache(
            provider_id="anthropic",
            base_url=base_url,
            api_key=api_key,
            live_entry=live_entry,
            allow_cached_fallback=allow_cached_fallback,
        )

    def get_mock_provider(self) -> Optional[ProviderEntry]:
        """Expose mock provider when in mock testing mode."""
        if settings.MODEL_PROVIDER == "mock":
            return ProviderEntry(
                id="mock",
                label="Mock Provider",
                kind="local",
                available=True,
                base_url="mock://localhost",
                models=[
                    ModelEntry(
                        id="mock-default",
                        label="mock-default",
                        capabilities=["general", "code", "reasoning", "research"],
                        tool_support="supported",
                    ),
                    ModelEntry(
                        id="mock-fast",
                        label="mock-fast",
                        capabilities=["general", "fast"],
                        tool_support="supported",
                    ),
                    ModelEntry(
                        id="mock-pro",
                        label="mock-pro",
                        capabilities=["general", "reasoning", "research"],
                        tool_support="supported",
                    ),
                ],
                privacy_status="local",
            )
        return None

    async def discover_all(
        self,
        ollama_url: Optional[str] = None,
        lmstudio_url: Optional[str] = None,
        force_refresh: bool = False,
    ) -> ModelCatalogResponse:
        """Run all provider discovery in parallel and return catalog without sensitive keys."""
        ollama_task = self.discover_ollama(ollama_url or settings.OLLAMA_BASE_URL)
        lmstudio_task = self.discover_lmstudio(lmstudio_url or settings.LMSTUDIO_BASE_URL)
        allow_cached_fallback = not force_refresh
        configured_task = (
            self.discover_anthropic(allow_cached_fallback=allow_cached_fallback)
            if settings.MODEL_PROVIDER == "anthropic"
            else self.discover_cloud_openai(allow_cached_fallback=allow_cached_fallback)
        )

        ollama_entry, lmstudio_entry, configured_entry = await asyncio.gather(ollama_task, lmstudio_task, configured_task)

        providers = [ollama_entry, lmstudio_entry, configured_entry]
        mock_entry = self.get_mock_provider()
        if mock_entry:
            providers.append(mock_entry)

        return ModelCatalogResponse(providers=providers)

    async def register_discovered_providers(
        self,
        router: Optional[ModelRouter] = None,
        catalog: Optional[ModelCatalogResponse] = None,
        ollama_url: Optional[str] = None,
        lmstudio_url: Optional[str] = None,
    ) -> ModelCatalogResponse:
        """
        Register any discovered available local providers with the ModelRouter.
        Accepts an optional pre-computed catalog snapshot to avoid redundant discovery requests.
        """
        target_router = router or model_router
        if catalog is None:
            catalog = await self.discover_all(ollama_url, lmstudio_url)

        for p in catalog.providers:
            if p.id == "ollama" and p.available and p.models:
                prov = OpenAICompatibleProvider(
                    provider_name="ollama",
                    base_url=p.base_url,
                    api_key="ollama",
                    model_name=p.models[0].id,
                )
                tool_support_map = {m.id: m.tool_support for m in p.models}
                target_router.register_provider(
                    prov,
                    ProviderMetadata(
                        name="ollama",
                        capabilities=["general", "code", "local"],
                        privacy_status="local" if local_endpoint(p.base_url) else "cloud",
                        cost_class="low",
                        latency_class="low",
                        default_model=p.models[0].id,
                        models=[m.id for m in p.models],
                        allow_arbitrary_models=True,
                        tool_support=tool_support_map,
                        reasoning_support={model.id: reasoning_support(p.id, model.id) for model in p.models},
                        model_context_windows={m.id: m.context_window for m in p.models if m.context_window is not None},
                    ),
                )
                logger.info(f"Registered local Ollama provider with {len(p.models)} models")

            elif p.id == "lmstudio" and p.available and p.models:
                prov = OpenAICompatibleProvider(
                    provider_name="lmstudio",
                    base_url=p.base_url,
                    api_key="lmstudio",
                    model_name=p.models[0].id,
                )
                tool_support_map = {m.id: m.tool_support for m in p.models}
                target_router.register_provider(
                    prov,
                    ProviderMetadata(
                        name="lmstudio",
                        capabilities=["general", "code", "local"],
                        privacy_status="local" if local_endpoint(p.base_url) else "cloud",
                        cost_class="low",
                        latency_class="low",
                        default_model=p.models[0].id,
                        models=[m.id for m in p.models],
                        allow_arbitrary_models=True,
                        tool_support=tool_support_map,
                        reasoning_support={model.id: reasoning_support(p.id, model.id) for model in p.models},
                        model_context_windows={m.id: m.context_window for m in p.models if m.context_window is not None},
                    ),
                )
                logger.info(f"Registered local LM Studio provider with {len(p.models)} models")

            elif p.id in {"openai", "gemini", "deepseek", "local"} and p.available and p.models:
                is_local = p.id == "local"
                prov = OpenAICompatibleProvider(
                    provider_name=p.id,
                    base_url=p.base_url,
                    api_key=openai_compatible_settings(p.id)[2],
                    model_name=p.models[0].id,
                )
                tool_support_map = {model.id: model.tool_support for model in p.models}
                target_router.register_provider(
                    prov,
                    ProviderMetadata(
                        name=p.id,
                        capabilities=["general", "code", "local", "research"] if is_local else ["general", "code", "reasoning", "research", "long_context"],
                        privacy_status="local" if is_local and local_endpoint(p.base_url) else "cloud",
                        cost_class="low" if is_local else "medium",
                        latency_class="low" if is_local else "medium",
                        default_model=p.models[0].id,
                        models=[model.id for model in p.models],
                        allow_arbitrary_models=p.id != "deepseek",
                        tool_support=tool_support_map,
                        reasoning_support={model.id: model.reasoning_support for model in p.models},
                        model_context_windows={model.id: model.context_window for model in p.models if model.context_window is not None},
                    ),
                )
                logger.info("Registered configured %s provider with %d models", p.id, len(p.models))

            elif p.id == "anthropic" and p.available and p.models:
                prov = AnthropicModelProvider(
                    api_key=settings.ANTHROPIC_API_KEY,
                    base_url=p.base_url,
                    model_name=p.models[0].id,
                )
                target_router.register_provider(
                    prov,
                    ProviderMetadata(
                        name="anthropic",
                        capabilities=["general", "code", "reasoning", "research", "long_context"],
                        privacy_status="cloud",
                        cost_class="medium",
                        latency_class="medium",
                        default_model=p.models[0].id,
                        models=[model.id for model in p.models],
                        allow_arbitrary_models=True,
                        tool_support={model.id: model.tool_support for model in p.models},
                        reasoning_support={model.id: reasoning_support(p.id, model.id) for model in p.models},
                        model_context_windows={model.id: model.context_window for model in p.models if model.context_window is not None},
                    ),
                )
                logger.info("Registered Claude provider with %d models", len(p.models))

        return catalog

    async def probe_model_capability(
        self,
        provider_id: str,
        model_id: str,
        base_url: Optional[str] = None,
    ) -> CapabilityProbeResult:
        """
        Explicitly test a model's ability to emit structured tool calls.
        Local provider responses are byte-bounded; non-observation remains
        unknown because a model may choose not to call a tool.
        """
        if provider_id not in {"ollama", "lmstudio"}:
            return CapabilityProbeResult(
                provider_id=provider_id,
                model_id=model_id,
                tool_support="supported" if provider_id == "mock" else tool_support(provider_id, model_id),
                details="Capability from the model-specific provider registry.",
            )

        target_url = (
            base_url
            or (settings.OLLAMA_BASE_URL if provider_id == "ollama" else settings.LMSTUDIO_BASE_URL)
        ).rstrip("/")
        cache_key = f"{provider_id}:{public_provider_base_url(target_url)}:{model_id}"
        probe_payload = {
            "model": model_id,
            "messages": [
                {
                    "role": "user",
                    "content": "Please invoke probe_test function with status 'ok'.",
                }
            ],
            "tools": [
                {
                    "type": "function",
                    "function": {
                        "name": "probe_test",
                        "description": "Probe test function",
                        "parameters": {
                            "type": "object",
                            "properties": {"status": {"type": "string"}},
                            "required": ["status"],
                        },
                    },
                }
            ],
            "tool_choice": "auto",
            "temperature": 0.0,
            "max_tokens": 128,
        }

        try:
            async with httpx.AsyncClient(timeout=10.0, verify=default_ssl_context()) as client:
                status_code, data = await _request_bounded_json(
                    client,
                    "POST",
                    f"{target_url}/chat/completions",
                    max_bytes=MAX_CAPABILITY_PROBE_RESPONSE_BYTES,
                    json=probe_payload,
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {provider_id}",
                    },
                )
                if status_code == 200 and not isinstance(data, dict):
                    self._probed_cache[cache_key] = "unknown"
                    return CapabilityProbeResult(
                        provider_id=provider_id,
                        model_id=model_id,
                        tool_support="unknown",
                        details="Provider returned an invalid or oversized probe response; tool support remains unknown.",
                    )

                if status_code == 200:
                    choices = data.get("choices", [])
                    message = (
                        choices[0].get("message", {})
                        if isinstance(choices, list) and choices and isinstance(choices[0], dict)
                        else {}
                    )
                    if isinstance(message, dict) and message.get("tool_calls"):
                        self._probed_cache[cache_key] = "supported"
                        return CapabilityProbeResult(
                            provider_id=provider_id,
                            model_id=model_id,
                            tool_support="supported",
                            details="Model successfully emitted structured tool call.",
                        )
                    self._probed_cache[cache_key] = "unknown"
                    return CapabilityProbeResult(
                        provider_id=provider_id,
                        model_id=model_id,
                        tool_support="unknown",
                        details="Model responded without a tool call; tool support remains unknown.",
                    )

                if status_code == 400:
                    self._probed_cache[cache_key] = "unknown"
                    return CapabilityProbeResult(
                        provider_id=provider_id,
                        model_id=model_id,
                        tool_support="unknown",
                        details=(
                            "Provider rejected the capability probe request (HTTP 400); "
                            "tool support remains unknown."
                        ),
                    )

                self._probed_cache[cache_key] = "unknown"
                return CapabilityProbeResult(
                    provider_id=provider_id,
                    model_id=model_id,
                    tool_support="unknown",
                    details=f"Provider returned HTTP {status_code}. Status unknown or provider unavailable.",
                )
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout, httpx.RequestError, OSError):
            self._probed_cache[cache_key] = "unknown"
            return CapabilityProbeResult(
                provider_id=provider_id,
                model_id=model_id,
                tool_support="unknown",
                details="Connection probe failed or timed out. Provider unavailable; tool support remains unknown.",
            )
        except Exception:
            self._probed_cache[cache_key] = "unknown"
            return CapabilityProbeResult(
                provider_id=provider_id,
                model_id=model_id,
                tool_support="unknown",
                details="Capability probe failed unexpectedly; tool support remains unknown.",
            )


# Singleton discovery service
model_discovery_service = ModelDiscoveryService()
