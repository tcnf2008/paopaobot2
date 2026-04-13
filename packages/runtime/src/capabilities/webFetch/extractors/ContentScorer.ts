import type { ExtractedWebContent } from "../types.ts";

export function shouldFallbackToPortal(input: {
  html: string;
  article: ExtractedWebContent;
}): boolean {
  const linkCount = countLinks(input.html);
  return (
    input.article.word_count < 120 &&
    (linkCount >= 12 || hasPortalSignals(input.html)) &&
    input.article.section_titles.length <= 1
  );
}

export function preferPortalResult(input: {
  article: ExtractedWebContent;
  portal: ExtractedWebContent;
}): boolean {
  return (
    input.portal.section_titles.length >= 1 &&
    (input.article.word_count < 160 || input.portal.word_count >= input.article.word_count * 0.75)
  );
}

export function shouldFallbackToBrowser(input: {
  html: string;
  extracted: ExtractedWebContent;
}): string | null {
  if (isClientRenderedShell(input.html) && input.extracted.word_count < 180) {
    return "client_rendered_shell";
  }
  if (input.extracted.word_count < 60 && /enable javascript|loading|skeleton/i.test(input.html)) {
    return "thin_initial_html";
  }
  return null;
}

function countLinks(html: string): number {
  return (html.match(/<a\b/gi) ?? []).length;
}

function hasPortalSignals(html: string): boolean {
  return /(headline|channel|feed|hot|news|story|list|grid)/i.test(html);
}

function isClientRenderedShell(html: string): boolean {
  return (
    /__NEXT_DATA__|__NUXT__|id=(['"])(root|app)\1|data-reactroot|webpack|vite/i.test(html) &&
    /<script/gi.test(html)
  );
}
