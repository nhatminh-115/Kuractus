"""Provider-independent public search with a Tavily API adapter."""

import asyncio
import json
from datetime import datetime, timezone
from typing import Literal, Protocol
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.core.settings import Settings
from app.core.tls import default_ssl_context
from app.web_search.sources import (
    WebError, WebSource, canonical_url, clean_snippet, domain_name, published_date, source_id,
)

MAX_SEARCH_BYTES = 512 * 1024
TAVILY_URL = "https://api.tavily.com/search"


class SearchQuery(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    query: str = Field(min_length=1, max_length=400)
    domains: list[str] = Field(default_factory=list, max_length=10)
    recency: Literal["day", "week", "month", "year"] | None = None
    limit: int = Field(default=5, ge=1, le=10)

    @field_validator("query")
    @classmethod
    def normalize_query(cls, value: str) -> str:
        value = " ".join(value.split())
        if not value or any(ord(char) < 32 for char in value):
            raise ValueError("A public search query is required.")
        return value

    @field_validator("domains")
    @classmethod
    def normalize_domains(cls, value: list[str]) -> list[str]:
        return list(dict.fromkeys(domain_name(domain) for domain in value))


class SearchProvider(Protocol):
    async def search(self, request: SearchQuery) -> list[WebSource]: ...


class TavilySearch:
    def __init__(self, api_key: str, *, transport: httpx.AsyncBaseTransport | None = None):
        self._api_key = api_key
        self._transport = transport

    async def search(self, request: SearchQuery) -> list[WebSource]:
        body = {
            "query": request.query,
            "topic": "general",
            "search_depth": "basic",
            "max_results": request.limit,
            "include_published_date": True,
            "include_answer": False,
            "include_raw_content": False,
            "auto_parameters": False,
        }
        # Tavily returns HTTP 400 when include_domains_mode is supplied without
        # a non-empty include_domains filter. Do not send either field for a
        # normal unrestricted public search.
        if request.domains:
            body["include_domains"] = request.domains
            body["include_domains_mode"] = "restrict"
        if request.recency:
            body["time_range"] = request.recency
        try:
            async with asyncio.timeout(12), httpx.AsyncClient(
                trust_env=False,
                follow_redirects=False,
                timeout=8,
                verify=default_ssl_context(),
                transport=self._transport,
            ) as client:
                async with client.stream(
                    "POST", TAVILY_URL, json=body, headers={
                        "Authorization": f"Bearer {self._api_key}", "Accept": "application/json",
                        "Accept-Encoding": "identity",
                    },
                ) as response:
                    status_code = response.status_code
                    if status_code == 429:
                        raise WebError("rate_limited", "Tavily rate limit reached (HTTP 429). Try again later.")
                    if status_code in {432, 433}:
                        raise WebError(
                            "quota_exceeded",
                            f"Tavily account usage limit reached (HTTP {status_code}). Check your plan and usage.",
                        )
                    if status_code == 434:
                        raise WebError(
                            "plan_unavailable",
                            "Tavily live search is temporarily unavailable for this plan (HTTP 434). Check plan availability or retry later.",
                        )
                    if status_code in {401, 403}:
                        raise WebError(
                            "invalid_credentials",
                            f"Tavily rejected the saved API key (HTTP {status_code}). Check that the key is active.",
                        )
                    if status_code in {400, 422}:
                        raise WebError(
                            "invalid_request",
                            f"Tavily rejected the search request (HTTP {status_code}).",
                        )
                    if 500 <= status_code <= 599:
                        raise WebError(
                            "upstream_error",
                            f"Tavily service returned HTTP {status_code}. Retry later.",
                        )
                    if status_code != 200:
                        raise WebError(
                            "provider_unavailable",
                            f"Tavily returned an unexpected HTTP {status_code} response.",
                        )
                    if response.headers.get("content-encoding", "identity").lower() != "identity":
                        raise WebError("provider_response", "Tavily returned an unsupported response encoding.")
                    data = bytearray()
                    async for chunk in response.aiter_bytes():
                        if len(data) + len(chunk) > MAX_SEARCH_BYTES:
                            raise WebError("provider_response", "Tavily search response exceeded the size limit.")
                        data.extend(chunk)
                    payload = json.loads(data)
        except (TimeoutError, httpx.TimeoutException):
            raise WebError("timeout", "The Tavily search request timed out.") from None
        except httpx.HTTPError:
            raise WebError("provider_unavailable", "Could not connect to Tavily search.") from None
        except (json.JSONDecodeError, UnicodeError, RecursionError):
            raise WebError("provider_response", "Tavily returned an invalid search response.") from None

        if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
            raise WebError("provider_response", "Tavily returned an invalid search response.")
        retrieved = datetime.now(timezone.utc)
        results: dict[str, WebSource] = {}
        for item in payload["results"]:
            if not isinstance(item, dict):
                continue
            try:
                url = canonical_url(item.get("url"))
            except WebError:
                continue
            domain = urlsplit(url).hostname
            if request.domains and not any(domain == host or domain.endswith("." + host) for host in request.domains):
                continue
            if url in results:
                continue
            date = published_date(item.get("published_date"))
            score = item.get("score")
            results[url] = WebSource(
                source_id=source_id(url), url=url, domain=domain, provider="tavily", evidence="snippet",
                title=clean_snippet(item.get("title"), 240) or domain,
                snippet=clean_snippet(item.get("content"), 700),
                published_date=date, publication_source="provider_estimate" if date else None,
                relevance=score if type(score) in {float, int} and 0 <= score <= 1 else None,
                retrieved_at=retrieved,
            )
            if len(results) >= request.limit:
                break
        return list(results.values())


def configured_search_provider(config: Settings) -> SearchProvider | None:
    if config.WEB_SEARCH_PROVIDER == "tavily" and config.TAVILY_API_KEY:
        key = config.TAVILY_API_KEY.get_secret_value().strip()
        if key:
            return TavilySearch(key)
    return None
