import test from "node:test";
import assert from "node:assert/strict";
import { WebFetchTool } from "./WebFetchTool.ts";
import type { WebFetchServiceLike } from "../../capabilities/webFetch/types.ts";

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

test("WebFetchTool description explains verification and citation workflow", () => {
  assert.match(WebFetchTool.description, /计划真正依赖的那个页面/);
  assert.match(WebFetchTool.description, /extraction_mode=technical_doc/);
  assert.match(WebFetchTool.description, /首页、频道页或链接密集型索引页优先使用 portal/);
  assert.match(WebFetchTool.description, /引用返回的 final_url/);
});

test("WebFetchTool returns extracted content from the runtime web fetch service", async () => {
  let seenPayload: Record<string, unknown> | null = null;
  const webFetchService: WebFetchServiceLike = {
    async fetch(payload) {
      seenPayload = payload as Record<string, unknown>;
      return {
        data: {
          url: "https://example.com/docs",
          final_url: "https://example.com/docs",
          title: "Example Docs",
          excerpt: "Quick example excerpt.",
          content_markdown: "## Install\n\nUse pnpm install",
          content_text: "Install Use pnpm install",
          section_titles: ["Install"],
          content_type: "text/html",
          status_code: 200,
          word_count: 4
        },
        meta: {
          capability: "web.fetch",
          provider: "node_http_readability",
          duration_ms: 42,
          fallback_used: false
        }
      };
    },
    getManifest() {
      throw new Error("not used");
    }
  };

  const input = WebFetchTool.normalizeInput({
    url: "https://example.com/docs",
    extraction_mode: "technical_doc",
    max_chars: 2000
  }, {
    workspaceRoot: "/tmp/workspace",
    accessPermission: "workspace_only"
  });

  const output = await WebFetchTool.execute(input, {
    workspaceRoot: "/tmp/workspace",
    accessPermission: "workspace_only",
    appSettings: mockAppSettings,
    webFetchService
  });

  assert.deepEqual(seenPayload, {
    url: "https://example.com/docs",
    extraction_mode: "technical_doc",
    max_chars: 2000
  });
  assert.match(output.rawOutputText, /Example Docs/);
  assert.equal(output.artifactKind, "web_extract");
});

test("WebFetchTool accepts portal extraction mode", () => {
  const input = WebFetchTool.normalizeInput({
    url: "https://example.com",
    extraction_mode: "portal",
  }, {
    workspaceRoot: "/tmp/workspace",
    accessPermission: "workspace_only"
  });

  assert.equal(input.extraction_mode, "portal");
});
