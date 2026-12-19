"""Bounded public page retrieval. Connect only to the address we validated."""

import asyncio
import codecs
import ipaddress
import re
import socket
from datetime import datetime, timezone
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

import httpx

from app.core.tls import default_ssl_context
from app.web_search.sources import WebError, WebSource, canonical_url, clean_text, public_ip, published_date, source_id

MAX_PAGE_BYTES = 1024 * 1024
MAX_PAGE_TEXT = 12_000
MAX_REDIRECTS = 4
MEDIA_TYPES = {"text/html", "application/xhtml+xml", "text/plain"}
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
SKIP_TAGS = {"script", "style", "template", "noscript", "svg", "math", "iframe", "object", "nav", "header", "footer", "aside", "form"}
BLOCK_TAGS = {"article", "section", "div", "p", "br", "li", "dt", "dd", "tr", "pre", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"}


class _ReadableHTML(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.main: list[str] = []
        self.title: list[str] = []
        self.metadata: dict[str, str] = {}
        self._ignored: list[str] = []
        self._title = False
        self._head = False
        self._main = 0

    def handle_starttag(self, tag: str, attrs: list[tuple]) -> None:
        if self._ignored:
            if tag not in VOID_TAGS:
                self._ignored.append(tag)
            return
        attributes = dict(attrs)
        if tag in SKIP_TAGS or "hidden" in attributes or attributes.get("aria-hidden") == "true":
            if tag not in VOID_TAGS:
                self._ignored.append(tag)
            return
        if tag == "title":
            self._title = True
        elif tag == "head":
            self._head = True
        elif tag == "meta" and self._head:
            key = attributes.get("property") or attributes.get("name") or attributes.get("itemprop")
            value = attributes.get("content")
            if key in {"og:title", "article:published_time", "datePublished", "description"} and value:
                self.metadata.setdefault(key, value)
        elif tag in {"main", "article"}:
            self._main += 1
        if tag in BLOCK_TAGS:
            self.handle_data("\n")

    def handle_endtag(self, tag: str) -> None:
        if self._ignored:
            if tag == self._ignored[-1]:
                self._ignored.pop()
            return
        if tag == "title":
            self._title = False
        elif tag == "head":
            self._head = False
        elif tag in {"main", "article"}:
            self._main = max(0, self._main - 1)
        if tag in BLOCK_TAGS:
            self.handle_data("\n")

    def handle_data(self, data: str) -> None:
        if self._ignored:
            return
        if self._title:
            self.title.append(data)
        elif not self._head:
            self.parts.append(data)
            if self._main:
                self.main.append(data)


async def _resolve_public(host: str, port: int) -> list[str]:
    try:
        return [str(ipaddress.ip_address(host))]
    except ValueError:
        pass
    try:
        records = await asyncio.get_running_loop().getaddrinfo(
            host + ".", port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP,
        )
    except OSError:
        raise WebError("dns_failure", "The public hostname could not be resolved.") from None
    return list(dict.fromkeys(record[4][0] for record in records))


class PublicPageFetcher:
    def __init__(
        self, *, transport: httpx.AsyncBaseTransport | None = None, timeout: float = 12,
        max_bytes: int = MAX_PAGE_BYTES,
    ):
        self._transport = transport
        self._timeout = timeout
        self._max_bytes = max_bytes

    async def fetch(self, value: str) -> tuple[WebSource, str]:
        original = url = canonical_url(value)
        try:
            async with asyncio.timeout(self._timeout):
                visited = set()
                for _ in range(MAX_REDIRECTS + 1):
                    if url in visited:
                        break
                    visited.add(url)
                    data, content_type, location = await self._request(url)
                    if location is None:
                        return self._extract(data, content_type, url, original)
                    try:
                        url = canonical_url(urljoin(url, location))
                    except (WebError, ValueError):
                        raise WebError("blocked_redirect", "The redirect is not a supported public URL.") from None
                raise WebError("redirect_limit", "The page exceeded the public redirect limit.")
        except (TimeoutError, httpx.TimeoutException):
            raise WebError("timeout", "The public page request timed out.") from None
        except (httpx.HTTPError, httpx.InvalidURL):
            raise WebError("fetch_failed", "Could not retrieve the public page.") from None

    async def _request(self, url: str) -> tuple[bytearray, str, str | None]:
        parsed = urlsplit(url)
        host = parsed.hostname
        addresses = await _resolve_public(host, 443 if parsed.scheme == "https" else 80)
        if not addresses or not all(public_ip(address) for address in addresses):
            raise WebError("blocked_address", "The destination resolved outside the public Internet.")
        # httpcore opens the socket at this literal IP. Supply the validated
        # hostname separately for HTTP Host, TLS SNI and certificate validation.
        address = next((ip for ip in addresses if ":" not in ip), addresses[0])
        target = httpx.URL(url).copy_with(host=address)
        headers = {
            "Host": parsed.netloc,
            "Accept": "text/html,application/xhtml+xml,text/plain",
            "Accept-Encoding": "identity",
            "User-Agent": "Kuractus/0.2 (public page retrieval)",
        }
        # Each hop has a new connection and cookie jar. No proxy, credentials,
        # Referer, or conditional headers are carried to the destination.
        async with httpx.AsyncClient(
            trust_env=False,
            follow_redirects=False,
            timeout=min(self._timeout, 7),
            verify=default_ssl_context(),
            transport=self._transport,
        ) as client:
            async with client.stream(
                "GET", target, headers=headers, extensions={"sni_hostname": host},
            ) as response:
                if response.status_code in {301, 302, 303, 307, 308}:
                    location = response.headers.get("location")
                    if not location:
                        raise WebError("fetch_failed", "The page returned a redirect without a location.")
                    return bytearray(), "", location
                if response.status_code != 200:
                    raise WebError("fetch_failed", f"The public page returned HTTP {response.status_code}.")
                content_type = response.headers.get("content-type", "")
                if content_type.partition(";")[0].strip().lower() not in MEDIA_TYPES:
                    raise WebError("content_type", "This page is not a supported HTML or plain-text document.")
                if response.headers.get("content-encoding", "identity").lower() != "identity":
                    raise WebError("content_type", "The page returned an unsupported response encoding.")
                length = response.headers.get("content-length", "")
                if length.isdecimal() and (len(length) > 12 or int(length) > self._max_bytes):
                    raise WebError("size_limit", "The public page exceeded the response size limit.")
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > self._max_bytes:
                        raise WebError("size_limit", "The public page exceeded the response size limit.")
                    data.extend(chunk)
                return data, content_type, None

    def _extract(self, data: bytearray, content_type: str, url: str, original: str) -> tuple[WebSource, str]:
        if b"\x00" in data or data.startswith((b"MZ", b"\x7fELF", b"%PDF-", b"PK\x03\x04")):
            raise WebError("content_type", "The public page returned binary data.")
        charset = re.search(r"charset\s*=\s*[\"']?([\w-]{1,40})", content_type, re.I)
        encoding = "utf-8-sig"
        if charset:
            try:
                candidate = codecs.lookup(charset[1]).name
                if candidate in {"utf-8", "utf-8-sig", "ascii", "iso8859-1", "cp1252"}:
                    encoding = candidate
            except LookupError:
                pass
        raw = data.decode(encoding, errors="replace")
        if raw.count("\ufffd") > max(8, len(raw) // 10):
            raise WebError("content_type", "The page could not be interpreted as public text.")
        media_type = content_type.partition(";")[0].strip().lower()
        host = urlsplit(url).hostname
        title, date = host, None
        if media_type != "text/plain":
            parser = _ReadableHTML()
            parser.feed(raw)
            parser.close()
            title = clean_text(parser.metadata.get("og:title", "".join(parser.title)), 240) or host
            date = published_date(parser.metadata.get("article:published_time") or parser.metadata.get("datePublished"))
            raw = "".join(parser.main if any(part.strip() for part in parser.main) else parser.parts)
        text = clean_text(raw, MAX_PAGE_TEXT + 1)
        if not text:
            raise WebError("empty_page", "No readable text was found in the public page.")
        truncated = len(text) > MAX_PAGE_TEXT
        text = text[:MAX_PAGE_TEXT]
        return WebSource(
            source_id=source_id(url), title=title, url=url, domain=host, snippet=text[:500],
            retrieved_at=datetime.now(timezone.utc), published_date=date,
            publication_source="page_metadata" if date else None,
            provider="public_page", evidence="fetched", content_type=media_type,
            text_length=len(text), truncated=truncated, requested_url=original if original != url else None,
            alternate_ids=[source_id(original)] if original != url else [],
        ), text
