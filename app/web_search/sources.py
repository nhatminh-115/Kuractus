"""Normalized source metadata shared by search, fetch, and conversation history."""

import hashlib
import ipaddress
import re
import unicodedata
from datetime import date, datetime
from email.utils import parsedate_to_datetime
from html import unescape
from typing import Literal
from urllib.parse import unquote_plus, urlsplit, urlunsplit

from pydantic import BaseModel, Field, ValidationError

WEB_TOOLS = frozenset({"web_search", "web_fetch"})
TRACKING_KEYS = {"fbclid", "gclid", "msclkid", "mc_cid", "mc_eid"}
LOCAL_NAMES = ("localhost", "local", "internal", "home.arpa", "test", "invalid", "example", "onion")


class WebError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def public_ip(value: str) -> bool:
    if "%" in value:
        return False
    ip = ipaddress.ip_address(value)
    if not ip.is_global or ip.is_multicast or ip.is_reserved:
        return False
    # Exclude special-use and transition prefixes also on older Python versions.
    if ip.version == 6:
        return ip in ipaddress.ip_network("2000::/3") and not any(
            ip in ipaddress.ip_network(prefix) for prefix in ("2001::/23", "2002::/16", "3fff::/20")
        )
    return not any(ip in ipaddress.ip_network(prefix) for prefix in ("192.0.0.0/24", "192.88.99.0/24"))


def domain_name(value: str) -> str:
    try:
        host = value.rstrip(".").encode("idna").decode("ascii").lower()
    except UnicodeError:
        raise WebError("invalid_url", "Invalid Internet hostname.") from None
    if len(host) > 253 or not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", host):
        raise WebError("invalid_url", "A public, fully qualified hostname is required.")
    # Numeric-looking hostnames include legacy IPv4 representations.
    if not host.rsplit(".", 1)[-1][0].isalpha() or any(
        host == suffix or host.endswith("." + suffix) for suffix in LOCAL_NAMES
    ):
        raise WebError("invalid_url", "The destination is outside the public Internet.")
    return host


def canonical_url(value: str) -> str:
    if not isinstance(value, str) or len(value) > 2048 or re.search(r"[\x00-\x20\x7f\\]", value):
        raise WebError("invalid_url", "Invalid public URL.")
    try:
        url = urlsplit(value)
        host = url.hostname
        port = url.port
    except ValueError:
        raise WebError("invalid_url", "Invalid public URL.") from None
    if url.scheme not in {"http", "https"} or not host or "@" in url.netloc or "%" in url.netloc:
        raise WebError("invalid_url", "Only credential-free HTTP and HTTPS URLs are supported.")
    if port is not None and port != (443 if url.scheme == "https" else 80):
        raise WebError("invalid_url", "Only standard HTTP and HTTPS ports are supported.")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        authority = domain_name(host)
    else:
        if not public_ip(host):
            raise WebError("blocked_address", "The destination is outside the public Internet.")
        authority = f"[{ip}]" if ip.version == 6 else str(ip)
    query = "&".join(
        pair for pair in url.query.split("&")
        if not unquote_plus(pair.split("=", 1)[0]).lower().startswith("utm_")
        and unquote_plus(pair.split("=", 1)[0]).lower() not in TRACKING_KEYS
    )
    return urlunsplit((url.scheme, authority, url.path or "/", query, ""))


def source_id(url: str) -> str:
    return "w-" + hashlib.sha256(url.encode()).hexdigest()[:20]


def clean_text(value: str, limit: int) -> str:
    text = "".join(
        char for char in value
        if char in "\n\t" or unicodedata.category(char) not in {"Cc", "Cf", "Cs"}
    )
    return "\n".join(line for raw in text.splitlines() if (line := " ".join(raw.split())))[:limit]


def clean_snippet(value: object, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return clean_text(re.sub(r"<[^>]*>", " ", unescape(value[: limit * 4])), limit)


def published_date(value: object) -> date | None:
    if isinstance(value, str):
        try:
            if len(value) == 10:
                return date.fromisoformat(value)
            return datetime.fromisoformat(value).date()
        except ValueError:
            try:
                return parsedate_to_datetime(value).date()
            except (TypeError, ValueError, OverflowError):
                pass
    return None


class WebSource(BaseModel):
    source_id: str = Field(pattern=r"^w-[0-9a-f]{20}$")
    title: str = Field(max_length=240)
    url: str = Field(max_length=2048)
    domain: str
    snippet: str = Field(default="", max_length=700)
    published_date: date | None = None
    retrieved_at: datetime
    relevance: float | None = Field(default=None, ge=0, le=1)
    provider: str
    evidence: Literal["snippet", "fetched"]
    requested_url: str | None = None
    content_type: str | None = None
    text_length: int | None = None
    truncated: bool = False
    alternate_ids: list[str] = Field(default_factory=list)
    publication_source: Literal["provider_estimate", "page_metadata"] | None = None
    discovery_provider: str | None = None
    discovered_at: datetime | None = None


def merge_sources(sources: list[WebSource]) -> list[WebSource]:
    """Use the final fetched URL as the key, retaining prior IDs for inline citations."""
    redirects = {source.requested_url: source.url for source in sources if source.requested_url}
    grouped: dict[str, list[WebSource]] = {}
    for source in sources:
        url = source.url
        visited = {url}
        while url in redirects and redirects[url] not in visited:
            url = redirects[url]
            visited.add(url)
        grouped.setdefault(url, []).append(source)
    merged = []
    for url, group in grouped.items():
        primary = next(
            (source for source in reversed(group) if source.evidence == "fetched" and source.url == url),
            group[0],
        )
        search = next((source for source in group if source.evidence == "snippet" or source.discovery_provider), primary)
        ids = dict.fromkeys([item for source in group for item in (source.source_id, *source.alternate_ids)])
        ids.pop(source_id(url), None)
        merged.append(primary.model_copy(update={
            "url": url,
            "domain": urlsplit(url).hostname,
            "source_id": source_id(url),
            "snippet": search.snippet,
            "relevance": search.relevance,
            "published_date": primary.published_date or search.published_date,
            "publication_source": primary.publication_source or search.publication_source,
            "discovery_provider": search.provider if search.evidence == "snippet" else search.discovery_provider,
            "discovered_at": search.retrieved_at if search.evidence == "snippet" else search.discovered_at,
            "alternate_ids": list(ids),
        }))
    return merged


def run_sources(tool_results: list[dict]) -> list[WebSource]:
    sources = []
    for tool in tool_results:
        result = tool.get("result") or {}
        if tool.get("name") not in WEB_TOOLS or not result.get("success"):
            continue
        for item in (result.get("metadata") or {}).get("sources", []):
            try:
                source = WebSource.model_validate(item)
                if source.url == canonical_url(source.url) and source.source_id == source_id(source.url):
                    sources.append(source)
            except (ValidationError, WebError):
                continue
    return merge_sources(sources)
