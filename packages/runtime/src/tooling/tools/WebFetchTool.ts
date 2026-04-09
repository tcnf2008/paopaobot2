import { buildTool } from "../buildTool.ts";
import { coerceOptionalInteger, coerceRequiredString, truncatePreview } from "../common.ts";
import { ToolExecutionError } from "../types.ts";
import type { WebFetchCapabilityResponseData } from "../../integrations/pythonSidecar/types.ts";

type WebFetchToolInput = {
  url: string;
  max_chars?: number;
  extraction_mode?: "article" | "technical_doc" | "portal";
};

function coerceExtractionMode(value: unknown): "article" | "technical_doc" | "portal" | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (value === "article" || value === "technical_doc" || value === "portal") {
    return value;
  }
  throw new Error("extraction_mode must be article, technical_doc, or portal.");
}

function buildRawOutput(data: WebFetchCapabilityResponseData, maxChars?: number): string {
  const markdown =
    typeof maxChars === "number" && data.content_markdown.length > maxChars
      ? `${data.content_markdown.slice(0, maxChars).trimEnd()}\n\n...[truncated]`
      : data.content_markdown;
  return [
    data.title ? `# ${data.title}` : `# ${data.final_url}`,
    `Source: ${data.final_url}`,
    data.excerpt ? `Excerpt: ${data.excerpt}` : null,
    data.section_titles.length > 0 ? `Sections: ${data.section_titles.join(" | ")}` : null,
    "",
    markdown
  ]
    .filter(Boolean)
    .join("\n");
}

export const WebFetchTool = buildTool({
  name: "WebFetch",
  description: `抓取公开网页，并通过本地 Python sidecar 提取其主体内容。

用法：
- 在 WebSearch 之后使用，或者在你已经知道具体 URL 时使用。
- 抓取你计划真正依赖的那个页面，用于核实、引用或最终回答中的出处说明。
- 返回的是清洗后的 markdown/text 提取结果，而不是原始 HTML。
- 文档/参考页优先使用 extraction_mode=technical_doc；新闻、博客、文章类页面优先使用 article；首页、频道页或链接密集型索引页优先使用 portal。
- 如果首页或列表页返回内容过薄，提取器可能会自动回退为结构化链接摘要。
- 总结结论时应引用返回的 final_url，因为中间可能发生跳转。
- 如果抓取到的页面内容太薄或不相关，就优化搜索 query，再抓取更好的来源。`,
  inputSchema: {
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
        maximum: 50000,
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
  maxResultSizeChars: 12_000,
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input): WebFetchToolInput {
    const maxChars = coerceOptionalInteger(input.max_chars, "max_chars");
    if (typeof maxChars === "number" && (maxChars < 200 || maxChars > 50_000)) {
      throw new Error("max_chars must be between 200 and 50000.");
    }
    return {
      url: coerceRequiredString(input.url, "url"),
      max_chars: maxChars,
      extraction_mode: coerceExtractionMode(input.extraction_mode)
    };
  },
  getInputSummary(input) {
    const pieces = [input.url];
    if (input.extraction_mode) {
      pieces.push(`mode=${input.extraction_mode}`);
    }
    if (typeof input.max_chars === "number") {
      pieces.push(`max_chars=${input.max_chars}`);
    }
    return pieces.join(" ");
  },
  getStepTitle() {
    return "Fetch web page";
  },
  async execute(input, context) {
    if (!context.pythonSidecarClient) {
      throw new ToolExecutionError("Python sidecar client is not available in this runtime.", {
        code: "python_sidecar_unavailable"
      });
    }
    const response = await context.pythonSidecarClient.callCapability<
      WebFetchToolInput,
      WebFetchCapabilityResponseData
    >({
      capability: "web.fetch",
      payload: input,
      session: {
        mode: "stateless",
        metadata: context.sessionId ? { parent_runtime_session_id: context.sessionId } : null
      }
    });

    if (!response.ok) {
      throw new ToolExecutionError(response.error.message, {
        code: response.error.code || "python_sidecar_error",
        llmContent: response.error.details ?? undefined
      });
    }

    const rawOutputText = buildRawOutput(response.data, input.max_chars);
    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText, 2_000),
      mimeType: "text/markdown",
      artifactKind: "web_extract" as const,
      llmContent: {
        url: response.data.url,
        final_url: response.data.final_url,
        title: response.data.title,
        excerpt: response.data.excerpt,
        section_titles: response.data.section_titles,
        content_preview: truncatePreview(response.data.content_markdown, 3_000),
        word_count: response.data.word_count,
        provider: response.meta.provider,
        status_code: response.data.status_code,
        content_type: response.data.content_type
      }
    };
  }
});
