import { buildTool } from "../buildTool.ts";
import {
  coerceOptionalBoolean,
  coerceOptionalInteger,
  coerceOptionalString,
  coerceRequiredString,
  truncatePreview
} from "../common.ts";

type WebSearchHistoryItem = {
  role: "system" | "user" | "assistant";
  content: string;
};

type WebSearchToolInput = {
  query: string;
  query_rewrite?: boolean;
  top_k?: number;
  content_type?: "snippet" | "summary";
  history?: WebSearchHistoryItem[];
};

type WebSearchApiConfig = {
  apiUrl: string;
  apiKey: string;
  timeoutMs: number;
};

type WebSearchResultItem = {
  title: string;
  link: string;
  snippet: string | null;
  content: string | null;
  position: number | null;
};

type WebSearchUsage = {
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

type WebSearchApiResponse = {
  result: {
    search_result: WebSearchResultItem[];
  };
  usage: WebSearchUsage | null;
};

const DEFAULT_TOP_K = 5;
const MAX_TOP_K = 10;
const DEFAULT_TIMEOUT_MS = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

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
    if (!isRecord(entry)) {
      throw new Error(`history[${index}] must be an object.`);
    }
    const role = entry.role;
    if (role !== "system" && role !== "user" && role !== "assistant") {
      throw new Error(`history[${index}].role must be system, user, or assistant.`);
    }
    return {
      role,
      content: coerceRequiredString(entry.content, `history[${index}].content`)
    };
  });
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

function formatSearchResults(query: string, items: WebSearchResultItem[]): string {
  if (items.length === 0) {
    return `No web search results found for "${query}".`;
  }

  return items
    .map((item, index) => {
      const snippet = item.snippet ?? item.content ?? "";
      const parts = [
        `${item.position ?? index + 1}. ${item.title}`,
        item.link,
        snippet
      ].filter(Boolean);
      return parts.join("\n");
    })
    .join("\n\n");
}

export const WebSearchTool = buildTool({
  name: "WebSearch",
  description: `在 Web 上搜索与当前任务相关的公开信息。

用法：
- 当答案依赖 repo 或 transcript 之外的信息时使用，例如官方文档、外部 API、包行为、精确报错、标准规范、发布信息或近期公共事实。
- 在抓取或引用页面之前，先用 WebSearch 找候选网页。
- 优先使用聚焦查询词，例如包名、API 符号、精确报错文本、版本号或厂商/产品名。
- 优先选择权威来源，例如官方文档、厂商页面、标准规范或上游仓库。
- WebSearch 用于发现；在把页面当成已核实事实之前，先抓取你真正打算依赖的页面。
- query 为必填。
- content_type 用来控制 provider 返回轻量 snippet 还是更完整的 summary。
- history 为可选项，可在 provider 受益时提供简短搜索上下文。
- 优先使用精确的技术查询，而不是宽泛的自然语言请求。`,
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
        maximum: MAX_TOP_K,
        description: `最多返回多少条搜索结果。默认值为 ${DEFAULT_TOP_K}。`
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
        description: "snippet 返回轻量摘要片段；summary 可能返回更长的总结。"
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
    if (typeof topK === "number" && (topK < 1 || topK > MAX_TOP_K)) {
      throw new Error(`top_k must be between 1 and ${MAX_TOP_K}.`);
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
    const config = readWebSearchApiConfig(context.appSettings.websearchKey);
    if (!config) {
      throw new Error(
        "WebSearch is not configured. Set PAOPAO_WEB_SEARCH_API_URL and either the websearchKey setting or PAOPAO_WEB_SEARCH_API_KEY."
      );
    }

    const response = await fetch(config.apiUrl, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({
        query: input.query,
        query_rewrite: input.query_rewrite ?? true,
        top_k: input.top_k ?? DEFAULT_TOP_K,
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
    const rawOutputText = formatSearchResults(input.query, parsed.result.search_result);

    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText, 2_000),
      mimeType: "text/plain",
      artifactKind: "report",
      llmContent: {
        query: input.query,
        content_type: input.content_type ?? "snippet",
        query_rewrite: input.query_rewrite ?? true,
        results: parsed.result.search_result.map((item, index) => ({
          title: item.title,
          url: item.link,
          snippet: item.snippet,
          content: item.content,
          position: item.position ?? index + 1
        })),
        usage: parsed.usage
      }
    };
  }
});
