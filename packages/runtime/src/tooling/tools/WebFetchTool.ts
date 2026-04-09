import { buildTool } from "../buildTool.ts";
import { coerceOptionalInteger, coerceRequiredString, truncatePreview } from "../common.ts";
import { ToolExecutionError } from "../types.ts";
import type { WebFetchCapabilityResponseData } from "../../integrations/pythonSidecar/types.ts";

type WebFetchToolInput = {
  url: string;
  max_chars?: number;
  extraction_mode?: "article" | "technical_doc";
};

function coerceExtractionMode(value: unknown): "article" | "technical_doc" | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (value === "article" || value === "technical_doc") {
    return value;
  }
  throw new Error("extraction_mode must be article or technical_doc.");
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
  description: `Fetch a public web page and extract its main content via the local Python sidecar.

Usage:
- Use after WebSearch or when you already know a specific URL.
- The returned content is a cleaned markdown/text extraction rather than raw HTML.
- extraction_mode can bias extraction toward technical documentation.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      url: {
        type: "string",
        description: "Public HTTP or HTTPS URL to fetch."
      },
      max_chars: {
        type: "integer",
        minimum: 200,
        maximum: 50000,
        description: "Optional cap on returned extracted markdown length."
      },
      extraction_mode: {
        type: "string",
        enum: ["article", "technical_doc"],
        description: "Bias extraction toward general article text or technical documentation."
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
