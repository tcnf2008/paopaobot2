import type { RuntimeCapabilityManifest } from "../types.ts";

export type WebFetchExtractionMode = "article" | "technical_doc" | "portal";

export type WebFetchRequest = {
  url: string;
  max_chars?: number;
  extraction_mode?: WebFetchExtractionMode;
};

export type WebFetchExecutionOptions = {
  signal?: AbortSignal;
  strategy?: "auto" | "http" | "playwright";
};

export type WebFetchResult = {
  url: string;
  final_url: string;
  title: string | null;
  excerpt: string | null;
  content_markdown: string;
  content_text: string;
  section_titles: string[];
  content_type: string | null;
  status_code: number;
  word_count: number;
};

export type WebFetchMeta = {
  capability: "web.fetch";
  provider: string;
  duration_ms: number;
  fallback_used: boolean;
  fallback_reason?: string;
};

export type WebFetchResponse = {
  data: WebFetchResult;
  meta: WebFetchMeta;
};

export type RawWebPage = {
  url: string;
  finalUrl: string;
  titleHint: string | null;
  contentType: string | null;
  statusCode: number;
  bodyKind: "html" | "text" | "json";
  bodyText: string;
  provider: string;
};

export type ExtractedWebContent = {
  title: string | null;
  excerpt: string | null;
  content_markdown: string;
  content_text: string;
  section_titles: string[];
  word_count: number;
  kind: "article" | "portal" | "text";
};

export interface WebFetchProvider {
  readonly name: string;

  fetch(input: {
    url: string;
    signal?: AbortSignal;
  }): Promise<RawWebPage>;
}

export interface WebFetchServiceLike {
  fetch(input: WebFetchRequest, options?: WebFetchExecutionOptions): Promise<WebFetchResponse>;
  getManifest(): RuntimeCapabilityManifest;
}
