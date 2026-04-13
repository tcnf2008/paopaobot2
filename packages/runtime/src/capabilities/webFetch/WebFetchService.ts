import type { RuntimeCapabilityManifest } from "../types.ts";
import { ArticleExtractor } from "./extractors/ArticleExtractor.ts";
import {
  preferPortalResult,
  shouldFallbackToBrowser,
  shouldFallbackToPortal
} from "./extractors/ContentScorer.ts";
import { PortalExtractor } from "./extractors/PortalExtractor.ts";
import { HttpWebFetchProvider } from "./providers/HttpWebFetchProvider.ts";
import { PlaywrightWebFetchProvider } from "./providers/PlaywrightWebFetchProvider.ts";
import {
  buildExcerpt,
  estimateWordCount,
  normalizeMarkdown,
  normalizeText
} from "./transform/markdown.ts";
import type {
  ExtractedWebContent,
  RawWebPage,
  WebFetchProvider,
  WebFetchExecutionOptions,
  WebFetchRequest,
  WebFetchResponse,
  WebFetchResult,
  WebFetchServiceLike
} from "./types.ts";

export class WebFetchService implements WebFetchServiceLike {
  private readonly articleExtractor = new ArticleExtractor();

  private readonly portalExtractor = new PortalExtractor();

  private readonly httpProvider: WebFetchProvider;

  private readonly playwrightProvider: WebFetchProvider;

  constructor(options: {
    httpProvider?: WebFetchProvider;
    playwrightProvider?: WebFetchProvider;
  } = {}) {
    this.httpProvider = options.httpProvider ?? new HttpWebFetchProvider();
    this.playwrightProvider = options.playwrightProvider ?? new PlaywrightWebFetchProvider();
  }

  getManifest(): RuntimeCapabilityManifest {
    return {
      name: "web.fetch",
      description:
        "Fetches a public web page and extracts readable markdown/text for article, technical doc, or portal layouts.",
      provider: "runtime_web_fetch_auto",
      input_schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          url: {
            type: "string",
            description: "要抓取的公开 HTTP 或 HTTPS URL。"
          },
          max_chars: {
            type: "integer",
            minimum: 200,
            maximum: 50_000,
            description: "可选的返回长度上限，用于限制提取后的 markdown 文本长度。"
          },
          extraction_mode: {
            type: "string",
            enum: ["article", "technical_doc", "portal"],
            description: "让提取更偏向通用文章文本、技术文档，或 portal/index 摘要。"
          }
        },
        required: ["url"]
      },
      tags: ["web", "fetch", "document"],
      session: {
        mode: "stateless",
        session_type: null
      }
    };
  }

  async fetch(input: WebFetchRequest, options: WebFetchExecutionOptions = {}): Promise<WebFetchResponse> {
    const extractionMode = input.extraction_mode ?? "article";
    const startedAt = Date.now();
    const strategy = options.strategy ?? "auto";

    const firstPage =
      strategy === "playwright"
        ? await this.playwrightProvider.fetch({ url: input.url, signal: options.signal })
        : await this.httpProvider.fetch({ url: input.url, signal: options.signal });
    const primaryResult = this.extractResult(firstPage, extractionMode, input.max_chars);

    if (strategy === "auto" && firstPage.bodyKind === "html" && firstPage.provider === this.httpProvider.name) {
      const fallbackReason = shouldFallbackToBrowser({
        html: firstPage.bodyText,
        extracted: primaryResult
      });
      if (fallbackReason) {
        const renderedPage = await this.playwrightProvider.fetch({
          url: input.url,
          signal: options.signal
        });
        const fallbackResult = this.extractResult(renderedPage, extractionMode, input.max_chars);
        return {
          data: this.toOutput(input.url, renderedPage, fallbackResult, input.max_chars),
          meta: {
            capability: "web.fetch",
            provider: renderedPage.provider,
            duration_ms: Date.now() - startedAt,
            fallback_used: true,
            fallback_reason: fallbackReason
          }
        };
      }
    }

    return {
      data: this.toOutput(input.url, firstPage, primaryResult, input.max_chars),
      meta: {
        capability: "web.fetch",
        provider: firstPage.provider,
        duration_ms: Date.now() - startedAt,
        fallback_used: false
      }
    };
  }

  private extractResult(
    page: RawWebPage,
    extractionMode: NonNullable<WebFetchRequest["extraction_mode"]>,
    maxChars?: number
  ): ExtractedWebContent {
    if (page.bodyKind === "json") {
      return buildTextResult(page.bodyText, "json");
    }
    if (page.bodyKind === "text") {
      return buildTextResult(page.bodyText, "text");
    }

    if (extractionMode === "portal") {
      return this.portalExtractor.extract({
        html: page.bodyText,
        baseUrl: page.finalUrl
      });
    }

    const article = this.articleExtractor.extract({
      html: page.bodyText,
      baseUrl: page.finalUrl,
      extractionMode
    });
    if (shouldFallbackToPortal({ html: page.bodyText, article })) {
      const portal = this.portalExtractor.extract({
        html: page.bodyText,
        baseUrl: page.finalUrl
      });
      if (preferPortalResult({ article, portal })) {
        return portal;
      }
    }

    if (typeof maxChars === "number" && article.content_markdown.length > maxChars) {
      return {
        ...article,
        content_markdown: `${article.content_markdown.slice(0, maxChars).trimEnd()}\n\n...[truncated]`
      };
    }

    return article;
  }

  private toOutput(
    requestedUrl: string,
    page: RawWebPage,
    extracted: ExtractedWebContent,
    maxChars?: number
  ): WebFetchResult {
    const markdown =
      typeof maxChars === "number" && extracted.content_markdown.length > maxChars
        ? `${extracted.content_markdown.slice(0, maxChars).trimEnd()}\n\n...[truncated]`
        : extracted.content_markdown;

    return {
      url: requestedUrl,
      final_url: page.finalUrl,
      title: extracted.title ?? page.titleHint,
      excerpt: extracted.excerpt,
      content_markdown: markdown,
      content_text: extracted.content_text,
      section_titles: extracted.section_titles,
      content_type: page.contentType,
      status_code: page.statusCode,
      word_count: extracted.word_count
    };
  }
}

function buildTextResult(text: string, fenced: "json" | "text"): ExtractedWebContent {
  const normalized = normalizeText(text);
  return {
    title: null,
    excerpt: buildExcerpt(normalized),
    content_markdown:
      fenced === "json" ? `\`\`\`json\n${normalized}\n\`\`\`` : normalizeMarkdown(normalized),
    content_text: normalized,
    section_titles: [],
    word_count: estimateWordCount(normalized),
    kind: "text"
  };
}
