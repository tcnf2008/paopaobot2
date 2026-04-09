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
  env: NodeJS.ProcessEnv = process.env
): WebSearchApiConfig | null {
  const apiUrl = env.PAOPAO_WEB_SEARCH_API_URL?.trim() ?? "";
  const apiKey = env.PAOPAO_WEB_SEARCH_API_KEY?.trim() ?? "";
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
  description: `Search the web for public information relevant to the current task.

Usage:
- Use WebSearch to find candidate web pages before fetching or citing them.
- query is required.
- content_type controls whether the provider returns lightweight snippets or fuller summaries.
- history is optional and can provide short search context when the provider benefits from it.
- Prefer precise technical queries over broad natural-language requests.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: {
        type: "string",
        description: "Search query."
      },
      query_rewrite: {
        type: "boolean",
        description: "Whether the search backend may rewrite the query. Defaults to true."
      },
      top_k: {
        type: "integer",
        minimum: 1,
        maximum: MAX_TOP_K,
        description: `Maximum number of search results to return. Defaults to ${DEFAULT_TOP_K}.`
      },
      history: {
        type: "array",
        description: "Optional short conversation history to help search query understanding.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            role: {
              type: "string",
              enum: ["system", "user", "assistant"],
              description: "Message role."
            },
            content: {
              type: "string",
              description: "Message content."
            }
          },
          required: ["role", "content"]
        }
      },
      content_type: {
        type: "string",
        enum: ["snippet", "summary"],
        description: "snippet returns lightweight excerpts; summary may return longer summaries."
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
  async execute(input): Promise<{
    rawOutputText: string;
    preview: string;
    mimeType: string;
    artifactKind: "report";
    llmContent: Record<string, unknown>;
  }> {
    const config = readWebSearchApiConfig();
    if (!config) {
      throw new Error(
        "WebSearch is not configured. Set PAOPAO_WEB_SEARCH_API_URL and PAOPAO_WEB_SEARCH_API_KEY."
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
