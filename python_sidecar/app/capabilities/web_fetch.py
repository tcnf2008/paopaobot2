from __future__ import annotations

import re
from typing import Literal
from urllib.parse import urljoin, urlparse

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
    extraction_mode: Literal["article", "technical_doc", "portal"] = Field(default="article")


class WebFetchCapability:
    name = "web.fetch"
    provider = "hybrid_readability_bs4"
    description = "Fetches a public web page and extracts readable markdown/text for article, technical doc, or portal layouts."
    session_mode = "stateless"
    session_type = None
    tags = ["web", "fetch", "document"]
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
            verify=False,  # Disable SSL verification to support proxy with self-signed certs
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
        return self._extract_html_result(
            requested_url=payload.url,
            final_url=str(response.url),
            status_code=response.status_code,
            content_type=content_type,
            html=html,
            max_chars=payload.max_chars,
            extraction_mode=payload.extraction_mode,
        )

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
            "word_count": self._estimate_word_count(text_content),
        }

    def _extract_html_result(
        self,
        requested_url: str,
        final_url: str,
        status_code: int,
        content_type: str | None,
        html: str,
        max_chars: int | None,
        extraction_mode: Literal["article", "technical_doc", "portal"],
    ) -> dict:
        raw_soup = BeautifulSoup(html, "html.parser")
        cleaned_html = self._clean_html(html)
        cleaned_soup = BeautifulSoup(cleaned_html, "html.parser")
        title_hint = self._extract_title(raw_soup)
        description = self._extract_meta_description(raw_soup)

        article_result = self._extract_article_content(cleaned_html, title_hint=title_hint)
        result = article_result

        if extraction_mode == "portal" or self._should_fallback_to_portal(article_result, cleaned_soup, final_url):
            portal_result = self._extract_portal_content(
                cleaned_soup=cleaned_soup,
                base_url=final_url,
                title_hint=title_hint,
                description=description,
            )
            if extraction_mode == "portal" or self._prefer_portal_result(article_result, portal_result):
                result = portal_result

        markdown = result["content_markdown"]
        if max_chars is not None and len(markdown) > max_chars:
            markdown = f"{markdown[: max_chars].rstrip()}\n\n...[truncated]"

        return {
            "url": requested_url,
            "final_url": final_url,
            "title": result["title"],
            "excerpt": result["excerpt"],
            "content_markdown": markdown,
            "content_text": result["content_text"],
            "section_titles": result["section_titles"],
            "content_type": content_type,
            "status_code": status_code,
            "word_count": result["word_count"],
        }

    def _clean_html(self, html: str) -> str:
        soup = BeautifulSoup(html, "html.parser")
        for tag_name in ["script", "style", "noscript", "iframe", "svg", "canvas", "form", "dialog", "nav", "footer", "header", "aside"]:
            for element in soup.find_all(tag_name):
                element.decompose()
        for selector in [
            ".sidebar",
            ".toc",
            ".table-of-contents",
            ".advertisement",
            ".ads",
            ".cookie",
            ".comments",
            ".social-share",
            "[role='navigation']",
            "[role='banner']",
            "[role='contentinfo']",
        ]:
            for element in soup.select(selector):
                element.decompose()
        return str(soup)

    def _extract_article_content(self, cleaned_html: str, title_hint: str | None) -> dict:
        document = Document(cleaned_html)
        article_html = document.summary(html_partial=True)
        title = document.short_title() or title_hint
        article_soup = BeautifulSoup(article_html, "html.parser")
        markdown = html_to_markdown(str(article_soup), heading_style="ATX")
        markdown = self._normalize_markdown(markdown)
        text_content = self._normalize_text(article_soup.get_text("\n"))
        excerpt = self._build_excerpt(text_content)
        section_titles = [
            heading.get_text(" ", strip=True)
            for heading in article_soup.find_all(re.compile("^h[1-3]$"))
            if heading.get_text(" ", strip=True)
        ][:12]
        return {
            "title": title,
            "excerpt": excerpt,
            "content_markdown": markdown,
            "content_text": text_content,
            "section_titles": section_titles,
            "word_count": self._estimate_word_count(text_content),
        }

    def _extract_portal_content(
        self,
        cleaned_soup: BeautifulSoup,
        base_url: str,
        title_hint: str | None,
        description: str | None,
    ) -> dict:
        sections = self._extract_structured_sections(cleaned_soup, base_url)
        if not sections:
            links = self._extract_meaningful_links(cleaned_soup, base_url, limit=18)
            if links:
                sections = [{"title": "Key links", "links": links}]

        lines: list[str] = []
        if description:
            lines.append(description)

        for section in sections[:8]:
            lines.append(f"## {section['title']}")
            for link in section["links"][:8]:
                lines.append(f"- [{link['text']}]({link['href']})")

        markdown = self._normalize_markdown("\n\n".join(lines))
        text_parts: list[str] = [description] if description else []
        for section in sections[:8]:
            text_parts.append(section["title"])
            text_parts.extend(link["text"] for link in section["links"][:8])
        text_content = self._normalize_text("\n".join(part for part in text_parts if part))
        excerpt = description or self._build_excerpt(text_content)
        section_titles = [section["title"] for section in sections[:12]]
        return {
            "title": title_hint,
            "excerpt": excerpt,
            "content_markdown": markdown,
            "content_text": text_content,
            "section_titles": section_titles,
            "word_count": self._estimate_word_count(text_content),
        }

    def _extract_structured_sections(self, soup: BeautifulSoup, base_url: str) -> list[dict]:
        sections: list[dict] = []
        seen_titles: set[str] = set()
        seen_containers: set[int] = set()

        for heading in self._iter_heading_like_elements(soup):
            title = self._clean_section_title(self._normalize_inline_text(heading.get_text(" ", strip=True)))
            if not self._is_meaningful_section_title(title):
                continue

            container = self._find_section_container(heading, base_url)
            if container is None:
                continue

            container_id = id(container)
            if container_id in seen_containers or title in seen_titles:
                continue

            links = self._extract_meaningful_links(container, base_url, limit=8)
            if len(links) < 3:
                continue

            sections.append({"title": title, "links": links})
            seen_titles.add(title)
            seen_containers.add(container_id)
            if len(sections) >= 8:
                break

        if sections:
            return sections

        candidates: list[tuple[int, dict]] = []
        for element in soup.find_all(["main", "section", "article", "div"]):
            attr_text = self._collect_attr_text(element)
            if not re.search(r"(content|feed|list|grid|card|module|block|main|channel|headline|news|story|topic|result|hot)", attr_text):
                continue
            if self._looks_like_noise(attr_text):
                continue
            links = self._extract_meaningful_links(element, base_url, limit=8)
            if len(links) < 4:
                continue
            title = self._extract_section_title_from_block(element)
            if not self._is_meaningful_section_title(title):
                title = "Key links"
            candidates.append((len(links), {"title": title, "links": links, "element_id": id(element)}))

        for _, candidate in sorted(candidates, key=lambda item: item[0], reverse=True):
            if candidate["element_id"] in seen_containers or candidate["title"] in seen_titles:
                continue
            sections.append({"title": candidate["title"], "links": candidate["links"]})
            seen_titles.add(candidate["title"])
            seen_containers.add(candidate["element_id"])
            if len(sections) >= 6:
                break

        return sections

    def _iter_heading_like_elements(self, soup: BeautifulSoup):
        yielded: set[int] = set()
        for element in soup.find_all(re.compile("^h[1-6]$")):
            yielded.add(id(element))
            yield element
        for element in soup.find_all(["div", "span", "p", "strong"]):
            if id(element) in yielded:
                continue
            if element.find_parent("a") is not None:
                continue
            text = self._normalize_inline_text(element.get_text(" ", strip=True))
            if len(text) < 2 or len(text) > 30:
                continue
            attr_text = self._collect_attr_text(element)
            if re.search(r"(title|heading|headline|section-title|module-title|card-title)", attr_text):
                yielded.add(id(element))
                yield element

    def _find_section_container(self, heading, base_url: str):
        best_container = None
        best_score = -1
        depth = 0
        for ancestor in heading.parents:
            if getattr(ancestor, "name", None) in {None, "[document]", "body"}:
                break
            depth += 1
            if depth > 6:
                break
            links = self._extract_meaningful_links(ancestor, base_url, limit=8)
            link_count = len(links)
            if link_count < 3:
                continue
            attr_text = self._collect_attr_text(ancestor)
            if 3 <= link_count <= 8 and not self._looks_like_noise(attr_text):
                return ancestor
            score = min(link_count, 8) * 4 - max(0, link_count - 8) * 3 - depth
            if 3 <= link_count <= 8:
                score += 6
            if re.search(r"(content|feed|list|grid|card|module|block|channel|main|hot|headline)", attr_text):
                score += 4
            if self._looks_like_noise(attr_text):
                score -= 8
            if score > best_score:
                best_score = score
                best_container = ancestor
        return best_container

    def _extract_section_title_from_block(self, element) -> str | None:
        heading = element.find(re.compile("^h[1-6]$"))
        if heading is not None:
            title = self._clean_section_title(self._normalize_inline_text(heading.get_text(" ", strip=True)))
            if self._is_meaningful_section_title(title):
                return title
        for candidate in element.find_all(["div", "span", "p", "strong"], limit=12):
            if candidate.find_parent("a") is not None:
                continue
            title = self._clean_section_title(self._normalize_inline_text(candidate.get_text(" ", strip=True)))
            if len(title) > 30:
                continue
            attr_text = self._collect_attr_text(candidate)
            if re.search(r"(title|heading|headline)", attr_text) and self._is_meaningful_section_title(title):
                return title
        return None

    def _extract_meaningful_links(self, container, base_url: str, limit: int) -> list[dict[str, str]]:
        links: list[dict[str, str]] = []
        seen: set[tuple[str, str]] = set()
        for anchor in container.find_all("a", href=True):
            href = self._normalize_href(anchor.get("href"), base_url)
            if href is None:
                continue
            text = self._normalize_inline_text(anchor.get_text(" ", strip=True))
            if not self._is_meaningful_link_text(text):
                continue
            key = (href, text)
            if key in seen:
                continue
            seen.add(key)
            links.append({"text": text, "href": href})
            if len(links) >= limit:
                break
        return links

    def _normalize_href(self, href: str | None, base_url: str) -> str | None:
        if not href:
            return None
        href = href.strip()
        if not href or href.startswith("#") or href.startswith("javascript:") or href.startswith("mailto:") or href.startswith("tel:"):
            return None
        normalized = urljoin(base_url, href)
        parsed = urlparse(normalized)
        if parsed.scheme not in {"http", "https"}:
            return None
        if re.search(r"/(author|login|register|signup|signin)(/|$)", parsed.path, re.IGNORECASE):
            return None
        return normalized

    def _is_meaningful_link_text(self, text: str) -> bool:
        if not text or len(text) < 4 or len(text) > 120:
            return False
        normalized = text.lower()
        if normalized in {
            "more",
            "read more",
            "next",
            "previous",
            "login",
            "register",
            "share",
            "download",
            "详情",
            "更多",
            "查看更多",
            "登录",
            "注册",
            "打开",
            "进入",
        }:
            return False
        if re.fullmatch(r"[\W_]+", text):
            return False
        if re.fullmatch(r"[\d\s:./-]+", text):
            return False
        return True

    def _is_meaningful_section_title(self, title: str | None) -> bool:
        if not title:
            return False
        if len(title) < 2 or len(title) > 30:
            return False
        normalized = title.strip().lower()
        if normalized in {"首页", "腾讯网", "menu", "navigation", "copyright"}:
            return False
        if re.search(r"(登录|注册|广告|隐私|协议|举报|下载|copyright|产品推荐)", title, re.IGNORECASE):
            return False
        return True

    def _should_fallback_to_portal(self, article_result: dict, cleaned_soup: BeautifulSoup, base_url: str) -> bool:
        article_length = self._estimate_content_length(article_result["content_text"])
        if article_length >= 320:
            return False
        page_links = self._extract_meaningful_links(cleaned_soup, base_url, limit=40)
        if len(page_links) < 6:
            return False
        section_count = len(self._extract_structured_sections(cleaned_soup, base_url))
        return (section_count >= 2 and len(page_links) >= 6) or len(page_links) >= 20

    def _prefer_portal_result(self, article_result: dict, portal_result: dict) -> bool:
        if len(portal_result["section_titles"]) >= 2 and len(portal_result["content_markdown"]) > len(article_result["content_markdown"]):
            return True
        return self._estimate_content_length(portal_result["content_text"]) > self._estimate_content_length(article_result["content_text"]) * 1.5

    def _extract_title(self, soup: BeautifulSoup) -> str | None:
        if soup.title and soup.title.string:
            title = soup.title.string.strip()
            if title:
                return title
        meta = soup.find("meta", attrs={"property": "og:title"}) or soup.find("meta", attrs={"name": "title"})
        if meta and meta.get("content"):
            return meta["content"].strip() or None
        return None

    def _extract_meta_description(self, soup: BeautifulSoup) -> str | None:
        meta = soup.find("meta", attrs={"name": "description"}) or soup.find("meta", attrs={"property": "og:description"})
        if meta and meta.get("content"):
            return self._normalize_inline_text(meta["content"])
        return None

    def _collect_attr_text(self, element) -> str:
        classes = element.get("class", [])
        if isinstance(classes, str):
            classes = [classes]
        element_id = element.get("id")
        return " ".join(part for part in [element.name, element_id, *classes] if part).lower()

    def _looks_like_noise(self, attr_text: str) -> bool:
        return bool(re.search(r"(footer|header|nav|menu|toolbar|share|social|cookie|comment|copyright|login|register|search|product|report)", attr_text))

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

    def _normalize_inline_text(self, content: str) -> str:
        return re.sub(r"\s+", " ", content).strip()

    def _clean_section_title(self, title: str) -> str:
        return re.sub(r"\s*(更多|more)\s*$", "", title, flags=re.IGNORECASE).strip()

    def _estimate_content_length(self, content: str) -> int:
        return len(re.sub(r"\s+", "", content))

    def _estimate_word_count(self, content: str) -> int:
        latin_tokens = re.findall(r"[A-Za-z0-9_]+", content)
        cjk_chars = re.findall(r"[\u4e00-\u9fff]", content)
        return len(latin_tokens) + max(0, len(cjk_chars) // 2)
