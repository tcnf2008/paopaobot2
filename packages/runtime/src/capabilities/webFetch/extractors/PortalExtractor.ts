import { parseHTML } from "linkedom";
import type { ExtractedWebContent } from "../types.ts";
import { cleanDocument, extractMetaDescription, extractTitle } from "../transform/cleanHtml.ts";
import { buildExcerpt, estimateWordCount, normalizeMarkdown, normalizeText } from "../transform/markdown.ts";

type PortalSection = {
  title: string;
  links: Array<{
    text: string;
    href: string;
  }>;
};

export class PortalExtractor {
  extract(input: {
    html: string;
    baseUrl: string;
  }): ExtractedWebContent {
    const { document } = parseHTML(input.html);
    cleanDocument(document);

    const title = extractTitle(document);
    const description = extractMetaDescription(document);
    let sections = this.extractStructuredSections(document, input.baseUrl);
    if (sections.length === 0) {
      const links = extractMeaningfulLinks(document.body ?? document, input.baseUrl, 18);
      if (links.length > 0) {
        sections = [{ title: "Key links", links }];
      }
    }

    const markdownLines: string[] = [];
    if (description) {
      markdownLines.push(description);
    }
    for (const section of sections.slice(0, 8)) {
      markdownLines.push(`## ${section.title}`);
      for (const link of section.links.slice(0, 8)) {
        markdownLines.push(`- [${link.text}](${link.href})`);
      }
      markdownLines.push("");
    }

    const textParts: string[] = description ? [description] : [];
    for (const section of sections.slice(0, 8)) {
      textParts.push(section.title);
      textParts.push(...section.links.slice(0, 8).map((link) => link.text));
    }
    const contentText = normalizeText(textParts.join("\n"));
    return {
      title,
      excerpt: description ?? buildExcerpt(contentText),
      content_markdown: normalizeMarkdown(markdownLines.join("\n")),
      content_text: contentText,
      section_titles: sections.slice(0, 12).map((section) => section.title),
      word_count: estimateWordCount(contentText),
      kind: "portal"
    };
  }

  private extractStructuredSections(document: Document, baseUrl: string): PortalSection[] {
    const sections: PortalSection[] = [];
    const seenTitles = new Set<string>();
    const seenContainers = new Set<Element>();

    for (const heading of Array.from(
      document.querySelectorAll("h1, h2, h3, .title, .card-title, [role='heading']")
    )) {
      const title = cleanSectionTitle(heading.textContent ?? "");
      if (!isMeaningfulSectionTitle(title)) {
        continue;
      }
      const container = findSectionContainer(heading, baseUrl);
      if (!container || seenContainers.has(container) || seenTitles.has(title)) {
        continue;
      }

      const links = extractMeaningfulLinks(container, baseUrl, 8);
      if (links.length < 3) {
        continue;
      }

      sections.push({ title, links });
      seenTitles.add(title);
      seenContainers.add(container);
      if (sections.length >= 8) {
        return sections;
      }
    }

    const candidates = Array.from(document.querySelectorAll("main, section, article, div"))
      .map((element) => {
        const attrText = `${element.id} ${element.className}`.toLowerCase();
        return { element, attrText };
      })
      .filter(({ attrText }) =>
        /(content|feed|list|grid|card|module|block|main|channel|headline|news|story|topic|result|hot)/.test(
          attrText
        )
      );

    for (const { element } of candidates) {
      const links = extractMeaningfulLinks(element, baseUrl, 8);
      if (links.length < 4) {
        continue;
      }
      const title =
        cleanSectionTitle(element.getAttribute("aria-label") ?? "") ||
        cleanSectionTitle(element.getAttribute("data-title") ?? "") ||
        "Highlights";
      if (seenTitles.has(title)) {
        continue;
      }
      sections.push({ title, links });
      seenTitles.add(title);
      if (sections.length >= 8) {
        break;
      }
    }

    return sections;
  }
}

function findSectionContainer(heading: Element, baseUrl: string): Element | null {
  let current: Element | null = heading;
  while (current) {
    if (extractMeaningfulLinks(current, baseUrl, 8).length >= 3) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function extractMeaningfulLinks(root: ParentNode, baseUrl: string, limit: number) {
  const seen = new Set<string>();
  const links: Array<{ text: string; href: string }> = [];
  for (const anchor of Array.from(root.querySelectorAll("a[href]"))) {
    const href = anchor.getAttribute("href");
    const text = normalizeInlineText(anchor.textContent ?? "");
    if (!href || !isMeaningfulLinkText(text)) {
      continue;
    }
    let resolvedHref: string;
    try {
      resolvedHref = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(resolvedHref) || seen.has(resolvedHref)) {
      continue;
    }
    if (/^(javascript:|mailto:|tel:)/i.test(href)) {
      continue;
    }
    seen.add(resolvedHref);
    links.push({ text, href: resolvedHref });
    if (links.length >= limit) {
      break;
    }
  }
  return links;
}

function normalizeInlineText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function cleanSectionTitle(value: string): string {
  return normalizeInlineText(value).replace(/^[#:>\-\s]+|[\s:|·•-]+$/g, "");
}

function isMeaningfulLinkText(value: string): boolean {
  if (!value) {
    return false;
  }
  if (/^(登录|注册|更多|详情|查看全部|home|more)$/i.test(value)) {
    return false;
  }
  return value.length >= 4 || /[\u3400-\u9fff]/u.test(value);
}

function isMeaningfulSectionTitle(value: string): boolean {
  if (!value) {
    return false;
  }
  if (value.length < 2) {
    return false;
  }
  return !/^(更多|推荐|导航)$/i.test(value);
}
