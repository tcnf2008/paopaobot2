import { parseHTML } from "linkedom";
import type { ExtractedWebContent } from "../types.ts";
import { cleanDocument, extractMetaDescription, extractTitle } from "../transform/cleanHtml.ts";
import { buildExcerpt, estimateWordCount, normalizeMarkdown, normalizeText } from "../transform/markdown.ts";

const MAX_PORTAL_SECTIONS = 32;
const MAX_LINKS_PER_SECTION = 15;
const MAX_CONTAINER_ASCENT_STEPS = 4;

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
    for (const section of sections.slice(0, MAX_PORTAL_SECTIONS)) {
      markdownLines.push(`## ${section.title}`);
      for (const link of section.links.slice(0, MAX_LINKS_PER_SECTION)) {
        markdownLines.push(`- [${link.text}](${link.href})`);
      }
      markdownLines.push("");
    }

    const textParts: string[] = description ? [description] : [];
    for (const section of sections.slice(0, MAX_PORTAL_SECTIONS)) {
      textParts.push(section.title);
      textParts.push(...section.links.slice(0, MAX_LINKS_PER_SECTION).map((link) => link.text));
    }
    const contentText = normalizeText(textParts.join("\n"));
    return {
      title,
      excerpt: description ?? buildExcerpt(contentText),
      content_markdown: normalizeMarkdown(markdownLines.join("\n")),
      content_text: contentText,
      section_titles: sections.slice(0, MAX_PORTAL_SECTIONS).map((section) => section.title),
      word_count: estimateWordCount(contentText),
      kind: "portal"
    };
  }

  private extractStructuredSections(document: Document, baseUrl: string): PortalSection[] {
    const sections: PortalSection[] = [];
    const seenTitles = new Set<string>();
    const seenContainers = new Set<Element>();
    const seenLinkSets: Array<Set<string>> = [];

    const candidatesHeadings = collectSectionHeadings(document);

    for (const { element: heading, title } of candidatesHeadings) {
      if (seenTitles.has(title)) {
        continue;
      }
      const container = findSectionContainer(heading, title, candidatesHeadings, baseUrl);
      if (!container || seenContainers.has(container)) {
        continue;
      }

      const links = extractMeaningfulLinks(container, baseUrl, MAX_LINKS_PER_SECTION);
      if (links.length < 3 || hasHighLinkOverlap(links, seenLinkSets)) {
        continue;
      }

      sections.push({ title, links });
      seenTitles.add(title);
      seenContainers.add(container);
      seenLinkSets.push(new Set(links.map((link) => link.href)));
      if (sections.length >= MAX_PORTAL_SECTIONS) {
        return sections;
      }
    }

    if (sections.length > 0) {
      return sections;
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
      const links = extractMeaningfulLinks(element, baseUrl, MAX_LINKS_PER_SECTION);
      if (links.length < 4 || hasHighLinkOverlap(links, seenLinkSets)) {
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
      seenLinkSets.push(new Set(links.map((link) => link.href)));
      if (sections.length >= MAX_PORTAL_SECTIONS) {
        break;
      }
    }

    return sections;
  }
}

type HeadingCandidate = {
  element: Element;
  title: string;
};

function collectSectionHeadings(document: Document): HeadingCandidate[] {
  const raw = Array.from(
    document.querySelectorAll("h1, h2, h3, .title, .card-title, [role='heading']")
  );
  const accepted: HeadingCandidate[] = [];

  for (const element of raw) {
    // Skip article links styled with `.title` or headings nested inside an anchor card.
    if (element.tagName === "A" || hasAncestorTag(element, "A")) {
      continue;
    }
    // Skip inner nested heading elements when an outer heading container (e.g. `.card-title > .title`) was already accepted.
    if (accepted.some((item) => isAncestor(item.element, element))) {
      continue;
    }
    const title = extractHeadingTitle(element);
    if (!isMeaningfulSectionTitle(title)) {
      continue;
    }
    accepted.push({ element, title });
  }
  return accepted;
}

function findSectionContainer(
  heading: Element,
  headingTitle: string,
  allHeadings: HeadingCandidate[],
  baseUrl: string
): Element | null {
  let current: Element | null = heading;
  for (let depth = 0; current && depth <= MAX_CONTAINER_ASCENT_STEPS; depth += 1) {
    const tag = current.tagName;
    if (tag === "BODY" || tag === "HTML" || tag === "MAIN") {
      break;
    }
    // Stop ascending if this container spans another independent section heading.
    const spansOtherHeading = allHeadings.some(
      (other) =>
        other.element !== heading &&
        other.title !== headingTitle &&
        !isAncestor(heading, other.element) &&
        isAncestor(current!, other.element)
    );
    if (spansOtherHeading) {
      break;
    }
    if (extractMeaningfulLinks(current, baseUrl, MAX_LINKS_PER_SECTION).length >= 3) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function hasHighLinkOverlap(
  links: Array<{ href: string }>,
  seenLinkSets: Array<Set<string>>
): boolean {
  if (links.length === 0) {
    return false;
  }
  for (const existing of seenLinkSets) {
    let overlap = 0;
    for (const link of links) {
      if (existing.has(link.href)) {
        overlap += 1;
      }
    }
    if (overlap / links.length >= 0.8) {
      return true;
    }
  }
  return false;
}

function extractHeadingTitle(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  for (const anchor of Array.from(clone.querySelectorAll("a"))) {
    const text = normalizeInlineText(anchor.textContent ?? "");
    if (/^(更多|查看全部|全部|more|view all)$/i.test(text)) {
      anchor.remove();
    }
  }
  return cleanSectionTitle(clone.textContent ?? "");
}

function isAncestor(ancestor: Element, node: Element): boolean {
  let current: Element | null = node.parentElement;
  while (current) {
    if (current === ancestor) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function hasAncestorTag(node: Element, tagName: string): boolean {
  let current: Element | null = node.parentElement;
  while (current) {
    if (current.tagName === tagName) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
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
