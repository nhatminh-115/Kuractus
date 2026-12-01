"""Opt-in live verification of configured general search and public page retrieval."""

import argparse
import asyncio
import json
from urllib.parse import urlsplit

from app.web_search.fetch import PublicPageFetcher
from app.web_search.provider import SearchQuery, configured_search_provider
from app.web_search.sources import WebError
from app.core.settings import settings


async def verify(args: argparse.Namespace) -> int:
    results = []
    if not args.fetch_only:
        adapter = configured_search_provider(settings)
        if adapter is None:
            print("Live search requires WEB_SEARCH_PROVIDER=tavily and a backend TAVILY_API_KEY.")
            return 2
        results = await adapter.search(SearchQuery(query=args.query, limit=3))
        if not results:
            print("Live search returned no results.")
            return 1

    # Use a known readable public page by default. Pass --fetch-result to
    # verify a destination returned by search, whose publisher may deny fetching.
    url = results[0].url if results and args.fetch_result else args.url
    source, content = await PublicPageFetcher().fetch(url)
    print(json.dumps({
        "search_results": len(results),
        "search_domains": [item.domain for item in results],
        "fetched_domain": urlsplit(source.url).hostname,
        "fetched_source_id": source.source_id,
        "fetched_characters": len(content),
        "truncated": source.truncated,
    }))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--query", default="Python asyncio library reference")
    parser.add_argument("--url", default="https://docs.python.org/3/library/asyncio.html")
    parser.add_argument("--fetch-only", action="store_true")
    parser.add_argument("--fetch-result", action="store_true")
    try:
        return asyncio.run(verify(parser.parse_args()))
    except WebError as error:
        print(f"Live smoke failed ({error.code}). {error}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
