import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import type { ExtractedWebContent, WebFetchExtractionMode } from "../types.ts";
import { cleanDocument, extractMetaDescription, extractTitle } from "../transform/cleanHtml.ts";
import {
  buildExcerpt,
  estimateWordCount,
  normalizeMarkdown,
  normalizeText,
  toMarkdown
} from "../transform/markdown.ts";

export class ArticleExtractor {
  extract(input: {
    html: string;
    baseUrl: string;
    extractionMode: WebFetchExtractionMode;
  }): ExtractedWebContent {
    const { document } = parseHTML(input.html);
    Object.defineProperty(document, "URL", {
      value: input.baseUrl,
      configurable: true
    });
    Object.defineProperty(document, "documentURI", {
      value: input.baseUrl,
      configurable: true
    });
    cleanDocument(document);

    const titleHint = extractTitle(document);
    const description = extractMetaDescription(document);
    const parsedReadable = new Readability(document, {
      charThreshold: input.extractionMode === "technical_doc" ? 80 : 140
    }).parse();

    const articleHtml = parsedReadable?.content ?? document.body?.innerHTML ?? "";
    const articleText = normalizeText(parsedReadable?.textContent ?? document.body?.textContent ?? "");
    const sectionTitles = collectHeadings(articleHtml);
    const excerpt = buildExcerpt(parsedReadable?.excerpt ?? description ?? articleText);
    const markdown = articleHtml ? toMarkdown(articleHtml) : normalizeMarkdown(articleText);

    return {
      title: parsedReadable?.title?.trim() || titleHint,
      excerpt,
      content_markdown: markdown,
      content_text: articleText,
      section_titles: sectionTitles,
      word_count: estimateWordCount(articleText),
      kind: "article"
    };
  }
}

function collectHeadings(html: string): string[] {
  if (!html.trim()) {
    return [];
  }
  const { document } = parseHTML(html);
  const seen = new Set<string>();
  const headings: string[] = [];
  for (const element of Array.from(document.querySelectorAll("h1, h2, h3"))) {
    const title = normalizeText(element.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!title || seen.has(title)) {
      continue;
    }
    seen.add(title);
    headings.push(title);
    if (headings.length >= 12) {
      break;
    }
  }
  return headings;
}
