import { buildTool } from "../buildTool.ts";
import {
  coerceOptionalBoolean,
  coerceOptionalInteger,
  coerceRequiredString,
  truncatePreview
} from "../common.ts";
import {
  performWebSearch,
  type WebSearchHistoryItem,
  type WebSearchResultItem,
  type WebSearchToolInput
} from "./webSearchRuntime.ts";

function coerceContentType(value: unknown): "snippet" | "summary" | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (value === "snippet" || value === "summary") {
    return value;
  }
  throw new Error("content_type must be snippet or summary.");
}

function coerceHistory(value: unknown): WebSearchHistoryItem[] | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("history must be a list.");
  }

  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`history[${index}] must be an object.`);
    }

    const record = entry as Record<string, unknown>;
    const role = record.role;
    if (role !== "system" && role !== "user" && role !== "assistant") {
      throw new Error(`history[${index}].role must be system, user, or assistant.`);
    }

    return {
      role,
      content: coerceRequiredString(record.content, `history[${index}].content`)
    };
  });
}

function formatSearchResults(query: string, items: WebSearchResultItem[]): string {
  if (items.length === 0) {
    return `No web search results found for "${query}".`;
  }

  return items
    .map((item, index) => {
      const snippet = item.snippet ?? item.content ?? "";
      const parts = [`${item.position ?? index + 1}. ${item.title}`, item.link, snippet].filter(Boolean);
      return parts.join("\n");
    })
    .join("\n\n");
}

export const WebSearchTool = buildTool({
  name: "WebSearch",
  description: `在 Web 上搜索与当前任务相关的公开信息。

用法：
- 当答案依赖 repo 或 transcript 之外的信息时使用，例如官方文档、外部 API、包行为、精确报错、标准规范、发布信息或近期公开事实。
- 在抓取或引用页面之前，先用 WebSearch 找候选网页。
- 优先使用聚焦查询词，例如包名、API 符号、精确报错文本、版本号或厂商品牌名称。
- 优先选择权威来源，例如官方文档、厂商页面、标准规范或上游仓库。
- WebSearch 用于发现；在把页面当成已核实事实之前，先抓取你真正打算依赖的页面。
- query 为必填。
- content_type 用来控制 provider 返回轻量 snippet 还是更完整的 summary。
- history 为可选项，可在 provider 受益时提供简短搜索上下文。
- 如果阿里云搜索 API 不可用，或者 key/url 没配置，自动降级到内部 Puppeteer 搜索。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: {
        type: "string",
        description: "搜索查询词。"
      },
      query_rewrite: {
        type: "boolean",
        description: "是否允许搜索后端改写 query。默认值为 true。"
      },
      top_k: {
        type: "integer",
        minimum: 1,
        maximum: 10,
        description: "最多返回多少条搜索结果。默认值为 5。"
      },
      history: {
        type: "array",
        description: "可选的简短对话历史，用于帮助理解搜索 query。",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            role: {
              type: "string",
              enum: ["system", "user", "assistant"],
              description: "消息角色。"
            },
            content: {
              type: "string",
              description: "消息内容。"
            }
          },
          required: ["role", "content"]
        }
      },
      content_type: {
        type: "string",
        enum: ["snippet", "summary"],
        description: "snippet 返回轻量摘要片段，summary 可能返回更完整的总结。"
      }
    },
    required: ["query"]
  },
  maxResultSizeChars: 16_000,
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input): WebSearchToolInput {
    const topK = coerceOptionalInteger(input.top_k, "top_k");
    if (typeof topK === "number" && (topK < 1 || topK > 10)) {
      throw new Error("top_k must be between 1 and 10.");
    }

    return {
      query: coerceRequiredString(input.query, "query"),
      query_rewrite: coerceOptionalBoolean(input.query_rewrite, "query_rewrite"),
      top_k: topK,
      content_type: coerceContentType(input.content_type),
      history: coerceHistory(input.history)
    };
  },
  getInputSummary(input): string {
    const parts = [input.query];
    if (input.content_type) {
      parts.push(`type=${input.content_type}`);
    }
    if (typeof input.top_k === "number") {
      parts.push(`top_k=${input.top_k}`);
    }
    return parts.join(" ");
  },
  getStepTitle(): string {
    return "Search the web";
  },
  async execute(input, context): Promise<{
    rawOutputText: string;
    preview: string;
    mimeType: string;
    artifactKind: "report";
    llmContent: Record<string, unknown>;
  }> {
    const execution = await performWebSearch(input, {
      apiKeyOverride: context.appSettings.websearchKey
    });
    const rawOutputText = formatSearchResults(input.query, execution.searchResult);

    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText, 2_000),
      mimeType: "text/plain",
      artifactKind: "report",
      llmContent: {
        query: input.query,
        content_type: input.content_type ?? "snippet",
        query_rewrite: input.query_rewrite ?? true,
        search_source: execution.source,
        fallback_reason: execution.fallbackReason ?? null,
        search_url: execution.searchUrl ?? null,
        results: execution.searchResult.map((item, index) => ({
          title: item.title,
          url: item.link,
          snippet: item.snippet,
          content: item.content,
          position: item.position ?? index + 1
        })),
        usage: execution.usage
      }
    };
  }
});
