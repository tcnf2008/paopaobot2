import { resolveBrowserExecutablePath } from "../../browser/BrowserSessionManager.ts";

export type WebSearchHistoryItem = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type WebSearchToolInput = {
  query: string;
  query_rewrite?: boolean;
  top_k?: number;
  content_type?: "snippet" | "summary";
  history?: WebSearchHistoryItem[];
};

export type WebSearchApiConfig = {
  apiUrl: string;
  apiKey: string;
  timeoutMs: number;
};

export type WebSearchResultItem = {
  title: string;
  link: string;
  snippet: string | null;
  content: string | null;
  position: number | null;
};

export type WebSearchUsage = {
  search_count: number | null;
  rewrite_model: {
    input_tokens: number | null;
    output_tokens: number | null;
    total_tokens: number | null;
  } | null;
  filter_model: {
    input_tokens: number | null;
    output_tokens: number | null;
    total_tokens: number | null;
  } | null;
};

export type WebSearchApiResponse = {
  result: {
    search_result: WebSearchResultItem[];
  };
  usage: WebSearchUsage | null;
};

export type WebSearchExecutionResult = {
  searchResult: WebSearchResultItem[];
  usage: WebSearchUsage | null;
  source: "aliyun_api" | "puppeteer_fallback";
  fallbackReason?: string;
  searchUrl?: string;
};

type WebSearchProviderResult = {
  searchResult: WebSearchResultItem[];
  searchUrl: string;
};

type WebSearchExecutionOptions = {
  apiKeyOverride?: string | null;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  browserFactory?: SearchBrowserFactory;
};

type WebSearchFallbackOptions = {
  query: string;
  topK: number;
  timeoutMs: number;
  browserFactory?: SearchBrowserFactory;
};

type SearchPageLike = {
  goto(
    url: string,
    options?: {
      waitUntil?: "domcontentloaded" | "load" | "networkidle0" | "networkidle2";
      timeout?: number;
    }
  ): Promise<unknown>;
  waitForSelector(
    selector: string,
    options?: {
      timeout?: number;
    }
  ): Promise<unknown>;
  evaluate<T>(pageFunction: (...args: any[]) => unknown, ...args: any[]): Promise<T>;
  close(): Promise<void>;
};

type SearchBrowserLike = {
  newPage(): Promise<SearchPageLike>;
  close(): Promise<void>;
};

type SearchBrowserFactory = () => Promise<SearchBrowserLike>;

const DEFAULT_TIMEOUT_MS = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asOptionalInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  return null;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}

export function readWebSearchApiConfig(
  apiKeyOverride?: string | null,
  env: NodeJS.ProcessEnv = process.env
): WebSearchApiConfig | null {
  const apiUrl = env.PAOPAO_WEB_SEARCH_API_URL?.trim() ?? "";
  const apiKey = (typeof apiKeyOverride === "string" && apiKeyOverride.trim()
    ? apiKeyOverride.trim()
    : env.PAOPAO_WEB_SEARCH_API_KEY?.trim() ?? "");
  const timeoutRaw = Number.parseInt(env.PAOPAO_WEB_SEARCH_TIMEOUT_MS ?? "", 10);

  if (!apiUrl || !apiKey) {
    return null;
  }

  return {
    apiUrl,
    apiKey,
    timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_TIMEOUT_MS
  };
}

export function readWebSearchTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const timeoutRaw = Number.parseInt(env.PAOPAO_WEB_SEARCH_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_TIMEOUT_MS;
}

export function parseWebSearchApiResponse(payload: unknown): WebSearchApiResponse {
  const response = isRecord(payload) ? payload : {};
  const result = isRecord(response.result) ? response.result : {};
  const rawItems = Array.isArray(result.search_result) ? result.search_result : [];
  const search_result = rawItems
    .filter(isRecord)
    .map((item) => ({
      title: asOptionalString(item.title) ?? "(untitled)",
      link: asOptionalString(item.link) ?? "",
      snippet: asOptionalString(item.snippet),
      content: asOptionalString(item.content),
      position: asOptionalInteger(item.position)
    }))
    .filter((item) => item.link);
  const usage = isRecord(response.usage) ? response.usage : null;

  return {
    result: {
      search_result
    },
    usage: usage
      ? {
          search_count: asOptionalInteger(usage.search_count),
          rewrite_model: isRecord(usage.rewrite_model)
            ? {
                input_tokens: asOptionalInteger(usage.rewrite_model.input_tokens),
                output_tokens: asOptionalInteger(usage.rewrite_model.output_tokens),
                total_tokens: asOptionalInteger(usage.rewrite_model.total_tokens)
              }
            : null,
          filter_model: isRecord(usage.filter_model)
            ? {
                input_tokens: asOptionalInteger(usage.filter_model.input_tokens),
                output_tokens: asOptionalInteger(usage.filter_model.output_tokens),
                total_tokens: asOptionalInteger(usage.filter_model.total_tokens)
              }
            : null
        }
      : null
  };
}

export async function performWebSearch(
  input: WebSearchToolInput,
  options: WebSearchExecutionOptions = {}
): Promise<WebSearchExecutionResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = readWebSearchTimeoutMs(env);
  const config = readWebSearchApiConfig(options.apiKeyOverride, env);

  if (config) {
    try {
      const response = await fetchImpl(config.apiUrl, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`
        },
        body: JSON.stringify({
          query: input.query,
          query_rewrite: input.query_rewrite ?? true,
          top_k: input.top_k ?? 5,
          content_type: input.content_type ?? "snippet",
          history: input.history ?? null
        }),
        signal: AbortSignal.timeout(config.timeoutMs)
      });

      const bodyText = await response.text();
      let parsedPayload: unknown;
      try {
        parsedPayload = bodyText ? JSON.parse(bodyText) : {};
      } catch {
        throw new Error(`WebSearch returned non-JSON response (status ${response.status}).`);
      }

      if (!response.ok) {
        const message = isRecord(parsedPayload) && typeof parsedPayload.message === "string"
          ? parsedPayload.message
          : `WebSearch request failed with status ${response.status}.`;
        throw new Error(message);
      }

      const parsed = parseWebSearchApiResponse(parsedPayload);
      return {
        searchResult: parsed.result.search_result,
        usage: parsed.usage,
        source: "aliyun_api"
      };
    } catch (error) {
      try {
        const fallback = await performWebSearchFallback({
          query: input.query,
          topK: input.top_k ?? 5,
          timeoutMs,
          browserFactory: options.browserFactory
        });

        return {
          ...fallback,
          source: "puppeteer_fallback",
          usage: null,
          fallbackReason: formatErrorMessage(error)
        };
      } catch (fallbackError) {
        throw new Error(
          `WebSearch API failed (${formatErrorMessage(error)}), and Puppeteer fallback failed (${formatErrorMessage(fallbackError)}).`
        );
      }
    }
  }

  try {
    const fallback = await performWebSearchFallback({
      query: input.query,
      topK: input.top_k ?? 5,
      timeoutMs,
      browserFactory: options.browserFactory
    });

    return {
      ...fallback,
      source: "puppeteer_fallback",
      usage: null
    };
  } catch (error) {
    throw new Error(`WebSearch fallback failed (${formatErrorMessage(error)}).`);
  }
}

export function buildWebSearchUrl(query: string): string {
  const params = new URLSearchParams({
    q: query,
    kl: "us-en",
    ia: "web"
  });
  return `https://html.duckduckgo.com/html/?${params.toString()}`;
}

async function performWebSearchFallback(
  options: WebSearchFallbackOptions
): Promise<WebSearchProviderResult> {
  const browser = options.browserFactory
    ? await options.browserFactory()
    : await launchSearchBrowser();

  let page: SearchPageLike | null = null;
  try {
    page = await browser.newPage();
    const searchUrl = buildWebSearchUrl(options.query);
    await page.goto(searchUrl, {
      waitUntil: "domcontentloaded",
      timeout: options.timeoutMs
    });

    try {
      await page.waitForSelector("a.result__a", {
        timeout: Math.min(options.timeoutMs, 5_000)
      });
    } catch {
      // The results page can still be parsable even if the selector never appears.
    }

    const searchResult = await page.evaluate((topK) => {
      const seenLinks = new Set<string>();
      const items = Array.from(document.querySelectorAll("a.result__a"))
        .slice(0, topK)
        .map((anchor, index) => {
          const htmlAnchor = anchor as HTMLAnchorElement;
          const link = (() => {
            const rawHref = htmlAnchor.getAttribute("href") ?? htmlAnchor.href;
            try {
              const url = new URL(rawHref, location.href);
              const redirected = url.searchParams.get("uddg") ?? url.searchParams.get("rut");
              if (redirected) {
                return decodeURIComponent(redirected);
              }
              return url.toString();
            } catch {
              return rawHref;
            }
          })();

          const container = anchor.closest(".result, article, li") ?? anchor.parentElement;
          const snippet =
            container?.querySelector(".result__snippet, .b_caption p, p")?.textContent?.trim() ?? null;
          const title = (anchor.textContent || snippet || "(untitled)").trim();

          return {
            title: title || "(untitled)",
            link,
            snippet: snippet && snippet.trim() ? snippet.trim() : null,
            content: snippet && snippet.trim() ? snippet.trim() : null,
            position: index + 1
          };
        })
        .filter((item) => {
          if (!item.link || seenLinks.has(item.link)) {
            return false;
          }
          seenLinks.add(item.link);
          return true;
        });

      return items;
    }, options.topK) as WebSearchResultItem[];

    return {
      searchResult,
      searchUrl
    };
  } finally {
    try {
      await page?.close();
    } catch {
      // Ignore close failures during fallback cleanup.
    }
    try {
      await browser.close();
    } catch {
      // Ignore close failures during fallback cleanup.
    }
  }
}

async function launchSearchBrowser(): Promise<SearchBrowserLike> {
  const { default: puppeteer } = await import("puppeteer");
  const executablePath = resolveBrowserExecutablePath();

  return (await puppeteer.launch({
    headless: true,
    executablePath: executablePath ?? undefined,
    defaultViewport: {
      width: 1440,
      height: 960
    },
    args: process.platform === "linux" ? ["--no-sandbox", "--disable-setuid-sandbox"] : []
  })) as SearchBrowserLike;
}
