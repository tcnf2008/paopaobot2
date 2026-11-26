import test from "node:test";
import assert from "node:assert/strict";
import { WebSearchTool } from "./WebSearchTool.ts";
import {
  buildWebSearchUrl,
  performWebSearch,
  type WebSearchResultItem
} from "./webSearchRuntime.ts";

const mockAppSettings = {
  accessPermission: "workspace_only" as const,
  models: [],
  defaultModelId: null,
  lastUsedModelId: null,
  lastUsedThinkingEffort: null,
  llmBaseUrl: "",
  llmApiKey: "",
  llmModel: "",
  llmContextWindowTokens: 128_000,
  llmMaxOutputTokens: 8_192,
  maxToolIterations: 1_000,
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

test("performWebSearch uses the Puppeteer provider", async () => {
  const { browserFactory, seen } = createFakeBrowser([
    {
      title: "Search result",
      link: "https://example.com/result",
      snippet: "Search result snippet",
      content: "Search result snippet",
      position: 1
    }
  ]);

  const result = await performWebSearch(
    {
      query: "local search",
      top_k: 1,
      content_type: "snippet"
    },
    {
      browserFactory
    }
  );

  assert.equal(result.source, "puppeteer");
  assert.equal(result.usage, null);
  assert.equal(result.fallbackReason, undefined);
  assert.deepEqual(result.searchResult, [
    {
      title: "Search result",
      link: "https://example.com/result",
      snippet: "Search result snippet",
      content: "Search result snippet",
      position: 1
    }
  ]);
  assert.equal(seen.gotoUrl, buildWebSearchUrl("local search"));
  assert.equal(seen.closed, true);
});

test("performWebSearch surfaces Puppeteer failures directly", async () => {
  await assert.rejects(
    () =>
      performWebSearch(
        {
          query: "broken search"
        },
        {
          browserFactory: async () => {
            throw new Error("browser unavailable");
          }
        }
      ),
    /WebSearch failed \(browser unavailable\)\./
  );
});

test("WebSearchTool returns structured results from the Puppeteer provider", async () => {
  const { browserFactory } = createFakeBrowser([
    {
      title: "实时 VIX 指数",
      link: "https://example.com/vix-live",
      snippet: "实时 VIX 指数摘要",
      content: "实时 VIX 指数详细摘要",
      position: 1
    }
  ]);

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
    appSettings: mockAppSettings,
    webSearchBrowserFactory: browserFactory
  });

  assert.match(result.rawOutputText, /实时 VIX 指数/);
  assert.deepEqual(result.llmContent, {
    query: "实时VIX指数",
    content_type: "snippet",
    query_rewrite: false,
    search_source: "puppeteer",
    fallback_reason: null,
    search_url: "https://html.duckduckgo.com/html/?q=%E5%AE%9E%E6%97%B6VIX%E6%8C%87%E6%95%B0&kl=us-en&ia=web",
    results: [
      {
        title: "实时 VIX 指数",
        url: "https://example.com/vix-live",
        snippet: "实时 VIX 指数摘要",
        content: "实时 VIX 指数详细摘要",
        position: 1
      }
    ],
    usage: null
  });
});
