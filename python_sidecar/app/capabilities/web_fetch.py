from __future__ import annotations

import re
from urllib.parse import urlparse

import httpx
from bs4 import BeautifulSoup
from markdownify import markdownify as html_to_markdown
from pydantic import BaseModel, Field
from readability import Document
from ..session_store import SidecarSession


MAX_RESPONSE_BYTES = 1_500_000


class WebFetchRequest(BaseModel):
    url: str
    max_chars: int | None = Field(default=None, ge=200, le=50_000)
    extraction_mode: str = Field(default="article")


class WebFetchCapability:
    name = "web.fetch"
    provider = "readability_lxml"
    request_model = WebFetchRequest

    async def handle(self, payload: WebFetchRequest, session: SidecarSession | None = None) -> dict:
        # WebFetch is still stateless today. The session parameter exists so
        # future browser-style capabilities can share the same handler
        # signature and reuse the session store for long-lived resources.
        del session
        parsed_url = urlparse(payload.url)
        if parsed_url.scheme not in {"http", "https"}:
            raise ValueError("Only http and https URLs are supported.")

        async with httpx.AsyncClient(
            follow_redirects=True,
            timeout=httpx.Timeout(20.0, connect=10.0),
            headers={"User-Agent": "PaoPaoBot/0.1 (+https://local.paopao)"},
        ) as client:
            response = await client.get(payload.url)

        content_type = response.headers.get("content-type")
        body = response.content[:MAX_RESPONSE_BYTES]
        if len(response.content) > MAX_RESPONSE_BYTES:
            raise ValueError("Fetched page is too large to process.")

        if content_type and content_type.startswith("application/json"):
            text_content = response.text[: payload.max_chars] if payload.max_chars else response.text
            return self._build_non_html_result(payload.url, response, text_content, content_type, fenced="json")

        if content_type and content_type.startswith("text/plain"):
            text_content = response.text[: payload.max_chars] if payload.max_chars else response.text
            return self._build_non_html_result(payload.url, response, text_content, content_type, fenced=None)

        html = body.decode(response.encoding or "utf-8", errors="ignore")
        cleaned_html = self._clean_html(html)
        document = Document(cleaned_html)
        article_html = document.summary(html_partial=True)
        title = document.short_title() or None
        article_soup = BeautifulSoup(article_html, "html.parser")
        markdown = html_to_markdown(str(article_soup), heading_style="ATX")
        markdown = self._normalize_markdown(markdown)
        if payload.max_chars is not None and len(markdown) > payload.max_chars:
            markdown = f"{markdown[: payload.max_chars].rstrip()}\n\n...[truncated]"
        text_content = self._normalize_text(article_soup.get_text("\n"))
        excerpt = self._build_excerpt(text_content)
        section_titles = [
            heading.get_text(" ", strip=True)
            for heading in article_soup.find_all(re.compile("^h[1-3]$"))
            if heading.get_text(" ", strip=True)
        ][:12]
        return {
            "url": payload.url,
            "final_url": str(response.url),
            "title": title,
            "excerpt": excerpt,
            "content_markdown": markdown,
            "content_text": text_content,
            "section_titles": section_titles,
            "content_type": content_type,
            "status_code": response.status_code,
            "word_count": len(text_content.split()),
        }

    def _build_non_html_result(self, url: str, response: httpx.Response, text_content: str, content_type: str | None, fenced: str | None) -> dict:
        excerpt = self._build_excerpt(text_content)
        content_markdown = text_content if fenced is None else f"```{fenced}\n{text_content}\n```"
        return {
            "url": url,
            "final_url": str(response.url),
            "title": None,
            "excerpt": excerpt,
            "content_markdown": content_markdown,
            "content_text": text_content,
            "section_titles": [],
            "content_type": content_type,
            "status_code": response.status_code,
            "word_count": len(text_content.split()),
        }

    def _clean_html(self, html: str) -> str:
        soup = BeautifulSoup(html, "html.parser")
        for tag_name in ["script", "style", "noscript", "iframe", "svg", "canvas", "form", "dialog", "nav", "footer"]:
            for element in soup.find_all(tag_name):
                element.decompose()
        for selector in [".sidebar", ".toc", ".table-of-contents", ".advertisement", ".ads", ".cookie", ".comments", ".social-share", "[role='navigation']"]:
            for element in soup.select(selector):
                element.decompose()
        return str(soup)

    def _build_excerpt(self, content: str) -> str | None:
        normalized = re.sub(r"\s+", " ", content).strip()
        if not normalized:
            return None
        return normalized[:280]

    def _normalize_text(self, content: str) -> str:
        return "\n".join(line.strip() for line in content.splitlines() if line.strip())

    def _normalize_markdown(self, content: str) -> str:
        normalized = "\n".join(line.rstrip() for line in content.splitlines()).strip()
        return re.sub(r"\n{3,}", "\n\n", normalized)
