import test from "node:test";
import assert from "node:assert/strict";
import { WebSearchTool } from "./WebSearchTool.ts";
import {
  buildWebSearchUrl,
  performWebSearch,
  parseWebSearchApiResponse,
  readWebSearchApiConfig,
  type WebSearchResultItem
} from "./webSearchRuntime.ts";

const mockAppSettings = {
  accessPermission: "workspace_only" as const,
  llmBaseUrl: "",
  llmApiKey: "",
  llmModel: "",
  llmContextWindowTokens: 128_000,
  llmMaxOutputTokens: 8_192,
  websearchKey: "",
  isTaskPanelCollapsed: false
};

function createFakeBrowser(resultItems: WebSearchResultItem[]) {
  const seen: { gotoUrl: string | null; closed: boolean } = {
    gotoUrl: null,
    closed: false
  };

  const page = {
    goto: async (url: string): Promise<undefined> => {
      seen.gotoUrl = url;
      return undefined;
    },
    waitForSelector: async (): Promise<undefined> => undefined,
    evaluate: async <T,>(_pageFunction: (...args: any[]) => unknown, ..._args: any[]): Promise<T> =>
      resultItems as T,
    close: async () => {
      seen.closed = true;
    }
  };

  return {
    browserFactory: async () => ({
      newPage: async () => page,
      close: async () => {
        seen.closed = true;
      }
    }),
    seen
  };
}

test("WebSearchTool description explains discovery and verification workflow", () => {
  assert.match(WebSearchTool.description, /官方文档、外部 API、包行为/);
  assert.match(WebSearchTool.description, /WebSearch 用于发现/);
  assert.match(WebSearchTool.description, /优先选择权威来源/);
  assert.match(WebSearchTool.description, /Puppeteer/);
});

test("readWebSearchApiConfig returns null when configuration is incomplete", () => {
  assert.equal(readWebSearchApiConfig(undefined, {}), null);
});

test("parseWebSearchApiResponse extracts search results and usage", () => {
  const parsed = parseWebSearchApiResponse({
    result: {
      search_result: [
        {
          title: "VIX Index Overview",
          link: "https://example.com/vix",
          snippet: "Current VIX movement.",
          content: "Current VIX movement with more detail.",
          position: 1
        }
      ]
    },
    usage: {
      search_count: 1,
      rewrite_model: {
        input_tokens: 10,
        output_tokens: 8,
        total_tokens: 18
      }
    }
  });

  assert.deepEqual(parsed, {
    result: {
      search_result: [
        {
          title: "VIX Index Overview",
          link: "https://example.com/vix",
          snippet: "Current VIX movement.",
          content: "Current VIX movement with more detail.",
          position: 1
        }
      ]
    },
    usage: {
      search_count: 1,
      rewrite_model: {
        input_tokens: 10,
        output_tokens: 8,
        total_tokens: 18
      },
      filter_model: null
    }
  });
});

test("performWebSearch falls back to Puppeteer when configuration is missing", async () => {
  const { browserFactory, seen } = createFakeBrowser([
    {
      title: "Fallback result",
      link: "https://example.com/fallback",
      snippet: "Fallback snippet",
      content: "Fallback snippet",
      position: 1
    }
  ]);

  const result = await performWebSearch(
    {
      query: "local search fallback",
      top_k: 1,
      content_type: "snippet"
    },
    {
      apiKeyOverride: "",
      env: {},
      browserFactory
    }
  );

  assert.equal(result.source, "puppeteer_fallback");
  assert.equal(result.usage, null);
  assert.equal(result.fallbackReason, undefined);
  assert.deepEqual(result.searchResult, [
    {
      title: "Fallback result",
      link: "https://example.com/fallback",
      snippet: "Fallback snippet",
      content: "Fallback snippet",
      position: 1
    }
  ]);
  assert.equal(seen.gotoUrl, buildWebSearchUrl("local search fallback"));
  assert.equal(seen.closed, true);
});

test("performWebSearch falls back to Puppeteer when the API request fails", async () => {
  const originalEnv = {
    PAOPAO_WEB_SEARCH_API_URL: process.env.PAOPAO_WEB_SEARCH_API_URL,
    PAOPAO_WEB_SEARCH_API_KEY: process.env.PAOPAO_WEB_SEARCH_API_KEY,
    PAOPAO_WEB_SEARCH_TIMEOUT_MS: process.env.PAOPAO_WEB_SEARCH_TIMEOUT_MS
  };

  process.env.PAOPAO_WEB_SEARCH_API_URL = "https://example.com/web-search";
  process.env.PAOPAO_WEB_SEARCH_API_KEY = "token-123";
  process.env.PAOPAO_WEB_SEARCH_TIMEOUT_MS = "5000";

  const { browserFactory, seen } = createFakeBrowser([
    {
      title: "Fallback after API failure",
      link: "https://example.com/fallback-after-api",
      snippet: "Fallback snippet after API failure",
      content: "Fallback snippet after API failure",
      position: 1
    }
  ]);

  try {
    const result = await performWebSearch(
      {
        query: "api failure fallback",
        top_k: 1,
        content_type: "snippet"
      },
      {
        env: process.env,
        fetchImpl: async () =>
          new Response(JSON.stringify({ message: "upstream unavailable" }), {
            status: 503,
            headers: {
              "Content-Type": "application/json"
            }
          }),
        browserFactory
      }
    );

    assert.equal(result.source, "puppeteer_fallback");
    assert.equal(result.fallbackReason, "upstream unavailable");
    assert.deepEqual(result.searchResult, [
      {
        title: "Fallback after API failure",
        link: "https://example.com/fallback-after-api",
        snippet: "Fallback snippet after API failure",
        content: "Fallback snippet after API failure",
        position: 1
      }
    ]);
    assert.equal(seen.gotoUrl, buildWebSearchUrl("api failure fallback"));
  } finally {
    process.env.PAOPAO_WEB_SEARCH_API_URL = originalEnv.PAOPAO_WEB_SEARCH_API_URL;
    process.env.PAOPAO_WEB_SEARCH_API_KEY = originalEnv.PAOPAO_WEB_SEARCH_API_KEY;
    process.env.PAOPAO_WEB_SEARCH_TIMEOUT_MS = originalEnv.PAOPAO_WEB_SEARCH_TIMEOUT_MS;
  }
});

test("WebSearchTool executes against the configured provider and returns structured results", async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    PAOPAO_WEB_SEARCH_API_URL: process.env.PAOPAO_WEB_SEARCH_API_URL,
    PAOPAO_WEB_SEARCH_API_KEY: process.env.PAOPAO_WEB_SEARCH_API_KEY,
    PAOPAO_WEB_SEARCH_TIMEOUT_MS: process.env.PAOPAO_WEB_SEARCH_TIMEOUT_MS
  };

  process.env.PAOPAO_WEB_SEARCH_API_URL = "https://example.com/web-search";
  process.env.PAOPAO_WEB_SEARCH_API_KEY = "token-123";
  process.env.PAOPAO_WEB_SEARCH_TIMEOUT_MS = "5000";

  let seenRequest: {
    url: string;
    method: string;
    authorization: string | null;
    body: Record<string, unknown>;
  } | null = null;

  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    seenRequest = {
      url: String(input),
      method: init?.method ?? "GET",
      authorization: headers.get("Authorization"),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    };

    return new Response(
      JSON.stringify({
        result: {
          search_result: [
            {
              title: "实时 VIX 指数",
              link: "https://example.com/vix-live",
              snippet: "实时 VIX 指数摘要",
              content: "实时 VIX 指数详细摘要",
              position: 1
            }
          ]
        },
        usage: {
          search_count: 1
        }
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  };

  try {
    const normalizedInput = WebSearchTool.normalizeInput(
      {
        query: "实时VIX指数",
        top_k: 3,
        query_rewrite: false,
        content_type: "snippet",
        history: [
          {
            role: "user",
            content: "我想看一下波动率指数"
          }
        ]
      },
      {
        workspaceRoot: "/tmp/workspace",
        accessPermission: "workspace_only"
      }
    );
    const result = await WebSearchTool.execute(normalizedInput, {
      workspaceRoot: "/tmp/workspace",
      accessPermission: "workspace_only",
      appSettings: mockAppSettings
    });

    assert.deepEqual(seenRequest, {
      url: "https://example.com/web-search",
      method: "POST",
      authorization: "Bearer token-123",
      body: {
        query: "实时VIX指数",
        query_rewrite: false,
        top_k: 3,
        content_type: "snippet",
        history: [
          {
            role: "user",
            content: "我想看一下波动率指数"
          }
        ]
      }
    });

    assert.match(result.rawOutputText, /实时 VIX 指数/);
    assert.deepEqual(result.llmContent, {
      query: "实时VIX指数",
      content_type: "snippet",
      query_rewrite: false,
      search_source: "aliyun_api",
      fallback_reason: null,
      search_url: null,
      results: [
        {
          title: "实时 VIX 指数",
          url: "https://example.com/vix-live",
          snippet: "实时 VIX 指数摘要",
          content: "实时 VIX 指数详细摘要",
          position: 1
        }
      ],
      usage: {
        search_count: 1,
        rewrite_model: null,
        filter_model: null
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    process.env.PAOPAO_WEB_SEARCH_API_URL = originalEnv.PAOPAO_WEB_SEARCH_API_URL;
    process.env.PAOPAO_WEB_SEARCH_API_KEY = originalEnv.PAOPAO_WEB_SEARCH_API_KEY;
    process.env.PAOPAO_WEB_SEARCH_TIMEOUT_MS = originalEnv.PAOPAO_WEB_SEARCH_TIMEOUT_MS;
  }
});
