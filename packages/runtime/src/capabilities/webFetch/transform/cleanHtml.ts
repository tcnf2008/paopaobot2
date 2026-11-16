const NOISY_SELECTORS = [
  "script",
  "style",
  "noscript",
  "iframe",
  "svg",
  "canvas",
  "dialog",
  "nav",
  "footer",
  "header",
  "aside",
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
  "form[role='search']",
  ".search-form"
];

export function cleanDocument(document: Document): void {
  for (const selector of NOISY_SELECTORS) {
    for (const element of Array.from(document.querySelectorAll(selector))) {
      element.remove();
    }
  }
}

export function extractMetaDescription(document: Document): string | null {
  const meta = document.querySelector("meta[name='description'], meta[property='og:description']");
  const content = meta?.getAttribute("content")?.trim();
  return content ? content : null;
}

export function extractTitle(document: Document): string | null {
  const candidates = [
    document.querySelector("meta[property='og:title']")?.getAttribute("content"),
    document.querySelector("meta[name='twitter:title']")?.getAttribute("content"),
    document.title
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}
