"""Allowlisted inference diagnostics with no provider body or exception text."""

import re
import ssl


PHASES = {
    "configuration", "request_serialization", "request", "response_headers", "response_body",
    "response_decoding", "tool_call_decoding", "continuation_state", "complete",
}
FAILURES = {
    "configuration": "The model provider is not configured.",
    "request_serialization": "The prepared model request could not be serialized.",
    "timeout": "The provider request timed out.",
    "connection": "The connection to the model provider failed.",
    "response_stream": "The provider connection closed or sent invalid data while delivering the response.",
    "invalid_response": "The provider returned an invalid completion.",
    "tool_call_serialization": "The provider returned an invalid tool call.",
    "continuation_state": "The provider returned invalid or missing thinking state for a tool call.",
    "tls_verification": "TLS certificate verification failed for the provider endpoint. Check system certificates, antivirus HTTPS scanning, or proxy settings.",
    "provider_error": "The selected provider could not complete this request.",
}
HTTP_FAILURES = {
    400: ("invalid_request", "The provider rejected the request format (HTTP 400)."),
    401: ("authentication", "The provider rejected the API credentials (HTTP 401)."),
    402: ("billing", "The provider reported insufficient balance or quota (HTTP 402)."),
    403: ("forbidden", "The provider denied this request (HTTP 403). Check account access."),
    422: ("invalid_request", "The provider rejected the request format (HTTP 422)."),
    429: ("rate_limit", "The provider rate limit was reached (HTTP 429)."),
}
REQUEST_ID = re.compile(r"(?:[0-9a-fA-F-]{20,64}|(?:req|request|chatcmpl|ds)[_-][A-Za-z0-9_-]{4,88})\Z")

TRANSPORT_ERROR_TYPES = frozenset({
    "ConnectError", "ConnectTimeout", "ReadError", "ReadTimeout", "WriteError", "WriteTimeout",
    "PoolTimeout", "RemoteProtocolError", "LocalProtocolError", "ProtocolError", "ProxyError",
    "NetworkError", "TransportError", "TimeoutException", "RequestError", "CloseError",
    "UnsupportedProtocol", "DecodingError", "TooManyRedirects", "StreamError", "StreamClosed",
    "StreamConsumed", "RequestNotRead", "ResponseNotRead",
})


def safe_transport_error_type(error: BaseException) -> str | None:
    """Return only a known HTTPX exception class name, never its message."""
    name = type(error).__name__
    return name if name in TRANSPORT_ERROR_TYPES else None


def is_tls_verification_error(error: BaseException) -> bool:
    """Return True if error or its bounded cause/context chain is a TLS verification failure."""
    seen: set[int] = set()
    queue: list[tuple[BaseException, int]] = [(error, 0)]
    while queue:
        current, depth = queue.pop(0)
        if id(current) in seen:
            continue
        seen.add(id(current))
        if isinstance(current, ssl.SSLCertVerificationError):
            return True
        if isinstance(current, ssl.SSLError):
            verify_code = getattr(current, "verify_code", None)
            reason = str(getattr(current, "reason", "") or "").upper()
            text = " ".join(str(part) for part in current.args).upper()
            if (
                verify_code is not None
                or "CERTIFICATE_VERIFY_FAILED" in reason
                or "CERTIFICATE_VERIFY_FAILED" in text
                or "CERTIFICATE VERIFY FAILED" in text
            ):
                return True
        if depth < 8:
            if current.__cause__ is not None:
                queue.append((current.__cause__, depth + 1))
            if current.__context__ is not None and current.__context__ is not current.__cause__:
                queue.append((current.__context__, depth + 1))
    return False



def failure_description(kind: str, status: int | None = None) -> tuple[str, str]:
    if status is not None and kind == "http_status":
        if status in HTTP_FAILURES:
            return HTTP_FAILURES[status]
        if 500 <= status <= 599:
            return "upstream", f"The provider returned an upstream error (HTTP {status})."
        return "http_error", f"The provider returned HTTP {status}."
    return kind, FAILURES.get(kind, FAILURES["provider_error"])


def safe_provider_request_id(value: str | None, api_key: str) -> str | None:
    return value if value and REQUEST_ID.fullmatch(value) and api_key not in value else None


def sanitize_model_invocation(payload: dict) -> dict:
    safe = {}
    for key in ("provider", "model"):
        value = payload.get(key)
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9._:/-]{1,128}", value):
            safe[key] = value
    for key in ("round", "messages_count", "tools_count", "request_tool_calls", "response_tool_calls",
                "duration_ms", "timeout_ms", "retry_count"):
        value = payload.get(key)
        if type(value) is int and value >= 0:
            safe[key] = value
    for key in ("request_has_reasoning", "response_has_reasoning"):
        if type(payload.get(key)) is bool:
            safe[key] = payload[key]
    phase = payload.get("phase")
    if isinstance(phase, str) and phase in PHASES:
        safe["phase"] = phase
    status = payload.get("status_code")
    if type(status) is int and 100 <= status <= 599:
        safe["status_code"] = status
    request_id = payload.get("provider_request_id")
    if isinstance(request_id, str) and REQUEST_ID.fullmatch(request_id):
        safe["provider_request_id"] = request_id
    transport_error_type = payload.get("transport_error_type")
    if isinstance(transport_error_type, str) and transport_error_type in TRANSPORT_ERROR_TYPES:
        safe["transport_error_type"] = transport_error_type
    kind = payload.get("failure_kind")
    if isinstance(kind, str) and (kind in FAILURES or kind == "http_status"):
        safe["failure_kind"] = kind
        safe["category"], safe["message"] = failure_description(kind, safe.get("status_code"))
    return safe
