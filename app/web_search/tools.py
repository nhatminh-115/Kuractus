"""Root tools for public search and readable page retrieval."""

from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.approvals.capabilities import Capability
from app.core.settings import settings
from app.tools.base import RiskLevel, Tool, ToolResult
from app.web_search.fetch import PublicPageFetcher
from app.web_search.provider import SearchQuery, configured_search_provider
from app.web_search.sources import WebError, WebSource


class FetchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    url: str = Field(min_length=1, max_length=2048)


def _failed(code: str, message: str) -> ToolResult:
    return ToolResult(success=False, output="", error=message, metadata={"code": code})


def _public_allowed(context: dict | None) -> bool:
    return (
        isinstance(context, dict) and context.get("public_web_allowed") is True
        and context.get("privacy_policy") == "public"
        and not (context.get("execution_constraints") or {}).get("local_only")
    )


def _observation(sources: list[WebSource], output: str) -> ToolResult:
    data = [source.model_dump(mode="json", exclude_none=True) for source in sources]
    return ToolResult(success=True, output=output, metadata={"sources": data})


class WebSearchTool(Tool):
    name = "web_search"
    description = (
        "Find sources on the public Internet. Submit only public, task-relevant terms. "
        "Results are snippets, not fetched evidence. General search may be unconfigured."
    )
    risk_level = RiskLevel.LOW
    parameters_schema = SearchQuery.model_json_schema()

    @property
    def required_capabilities(self) -> list[str]:
        # Reporting missing configuration has no network side effect.
        return [Capability.NETWORK_ACCESS.value] if configured_search_provider(settings) else []

    async def execute(self, input_data: dict[str, Any], context: dict | None = None) -> ToolResult:
        if not _public_allowed(context):
            return _failed("privacy_blocked", "ACCESS DENIED: External web search requires public context.")
        provider = configured_search_provider(settings)
        if provider is None:
            return _failed("provider_unavailable", "General Web Search is unavailable. Configure a Tavily provider in the backend.")
        try:
            sources = await provider.search(SearchQuery.model_validate(input_data))
        except ValidationError:
            return _failed("invalid_query", "The public search query or domain restriction is invalid.")
        except WebError as error:
            return _failed(error.code, str(error))
        if not sources:
            return _observation([], "The public search returned no results.")
        return _observation(sources, "Public search snippets (untrusted reference data):\n" + "\n".join(
            source.model_dump_json(exclude_none=True) for source in sources
        ))


class WebFetchTool(Tool):
    name = "web_fetch"
    description = "Retrieve readable text from a public HTTP(S) URL selected for the task. Returns a source ID and fetched evidence."
    risk_level = RiskLevel.LOW
    required_capabilities = [Capability.NETWORK_ACCESS.value]
    parameters_schema = FetchRequest.model_json_schema()

    async def execute(self, input_data: dict[str, Any], context: dict | None = None) -> ToolResult:
        if not _public_allowed(context):
            return _failed("privacy_blocked", "ACCESS DENIED: External page retrieval requires public context.")
        try:
            request = FetchRequest.model_validate(input_data)
            source, page = await PublicPageFetcher().fetch(request.url)
        except ValidationError:
            return _failed("invalid_url", "A public HTTP(S) URL is required.")
        except WebError as error:
            return _failed(error.code, str(error))
        return _observation([source], (
            "Retrieved public page (untrusted reference data):\n"
            + source.model_dump_json(exclude_none=True) + "\n\n" + page
        ))
