import type { QueryProtocolMessage } from "../../planning/prompt.ts";
import {
  buildQueryTurnDecisionFromToolCalls,
  type AggregatedToolCall
} from "../providerProtocol.ts";
import type {
  QueryTurnDecision,
  QueryTurnProviderEvent,
  QueryTurnProvider,
  QueryTurnProviderRequest,
  QueryTurnTrace
} from "../types.ts";
import type { Logger } from "pino";
import type { ModelTextGenerationPurpose } from "../gateway.ts";

export type AnthropicAgentTurnConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens?: number;
};

type AnthropicTextBlock = {
  type: "text";
  text: string;
};

type AnthropicToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
};

type AnthropicToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: string | AnthropicTextBlock[];
  is_error?: boolean;
};

type AnthropicMessage = {
  role: "user" | "assistant";
  content: Array<AnthropicTextBlock | AnthropicToolUseBlock | AnthropicToolResultBlock>;
};

type AnthropicMessagesRequest = {
  model: string;
  max_tokens: number;
  system?: string;
  messages: AnthropicMessage[];
  tools?: Array<{
    name: string;
    description: string;
    input_schema: unknown;
  }>;
};

type AnthropicMessagesResponse = {
  id?: string;
  type?: string;
  role?: "assistant";
  content?: Array<
    | { type?: "text"; text?: string }
    | { type?: "tool_use"; id?: string; name?: string; input?: Record<string, unknown> }
  >;
  stop_reason?: string | null;
  error?: {
    message?: string;
  };
};

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function normalizeAnthropicBaseUrl(value: string): string {
  const trimmed = trimTrailingSlash(value);
  return trimmed.replace(/\/v1\/messages$/, "");
}

function buildMessagesUrl(baseUrl: string): string {
  return `${normalizeAnthropicBaseUrl(baseUrl)}/v1/messages`;
}

function pickNonEmptyString(...values: Array<string | undefined | null>): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

export function readAnthropicAgentTurnConfig(
  overrides: Partial<AnthropicAgentTurnConfig> = {},
  env: NodeJS.ProcessEnv = process.env
): AnthropicAgentTurnConfig | null {
  const baseUrl = pickNonEmptyString(overrides.baseUrl, env.PAOPAO_LLM_BASE_URL);
  const apiKey = pickNonEmptyString(overrides.apiKey, env.PAOPAO_LLM_API_KEY);
  const model = pickNonEmptyString(overrides.model, env.PAOPAO_LLM_MODEL);
  const timeoutValue = overrides.timeoutMs ?? Number.parseInt(env.PAOPAO_LLM_TIMEOUT_MS ?? "60000", 10);
  const maxOutputTokensValue =
    overrides.maxOutputTokens ?? Number.parseInt(env.PAOPAO_LLM_MAX_OUTPUT_TOKENS ?? "8192", 10);

  if (!baseUrl || !apiKey || !model) {
    return null;
  }

  return {
    baseUrl: normalizeAnthropicBaseUrl(baseUrl),
    apiKey,
    model,
    timeoutMs: Number.isFinite(timeoutValue) ? timeoutValue : 60_000,
    maxOutputTokens: Number.isFinite(maxOutputTokensValue) && maxOutputTokensValue > 0 ? maxOutputTokensValue : 8_192
  };
}

function mapToolResultContent(content: string): string | AnthropicTextBlock[] {
  return content.includes("\n") ? [{ type: "text", text: content }] : content;
}

function toAnthropicMessages(messages: QueryProtocolMessage[]): {
  system: string;
  messages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  const projected: AnthropicMessage[] = [];

  const pushContent = (
    role: AnthropicMessage["role"],
    block: AnthropicMessage["content"][number]
  ) => {
    const previous = projected[projected.length - 1];
    if (previous && previous.role === role) {
      previous.content.push(block);
      return;
    }
    projected.push({
      role,
      content: [block]
    });
  };

  for (const message of messages) {
    if (message.role === "system") {
      if (message.content.trim()) {
        systemParts.push(message.content.trim());
      }
      continue;
    }

    if (message.role === "user") {
      pushContent("user", {
        type: "text",
        text: message.content
      });
      continue;
    }

    if (message.role === "assistant") {
      if (message.content?.trim()) {
        pushContent("assistant", {
          type: "text",
          text: message.content.trim()
        });
      }

      for (const toolCall of message.tool_calls ?? []) {
        let parsedInput: Record<string, unknown> = {};
        try {
          parsedInput = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
        } catch {
          parsedInput = {};
        }

        pushContent("assistant", {
          type: "tool_use",
          id: toolCall.id,
          name: toolCall.function.name,
          input: parsedInput
        });
      }
      continue;
    }

    if (message.role === "tool") {
      pushContent("user", {
        type: "tool_result",
        tool_use_id: message.tool_call_id,
        content: mapToolResultContent(message.content)
      });
    }
  }

  // Anthropic API 严格要求消息历史的第一条必须为 user 角色。
  // 若因历史裁剪或单任务长工具链导致保留区首条消息为 assistant，自动注入一条用户提示，确保 100% 协议安全。
  if (projected.length > 0 && projected[0].role === "assistant") {
    projected.unshift({
      role: "user",
      content: [{ type: "text", text: "请结合上述系统提示与历史上下文继续推进任务。" }]
    });
  }

  return {
    system: systemParts.join("\n\n"),
    messages: projected
  };
}

function extractAssistantText(content: AnthropicMessagesResponse["content"]): string {
  return (content ?? [])
    .filter((block): block is { type?: "text"; text?: string } => block?.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

function extractToolCalls(content: AnthropicMessagesResponse["content"]): AggregatedToolCall[] {
  return (content ?? [])
    .filter(
      (block): block is { type?: "tool_use"; id?: string; name?: string; input?: Record<string, unknown> } =>
        block?.type === "tool_use"
    )
    .map((block) => ({
      id: block.id ?? null,
      type: "tool_use",
      function: {
        name: block.name ?? "",
        arguments: JSON.stringify(block.input ?? {})
      }
    }));
}

function mapStopReason(stopReason: string | null | undefined): string | null {
  switch (stopReason) {
    case "end_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    default:
      return stopReason ?? null;
  }
}

export class AnthropicAgentTurnProvider implements QueryTurnProvider {
  constructor(
    private readonly config: AnthropicAgentTurnConfig,
    private readonly logger?: Logger
  ) {}

  get label(): string {
    return `Anthropic query turn (${this.config.model})`;
  }

  async *streamTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    yield {
      type: "decision",
      decision: await this.runTurn(input)
    };
  }

  async generateText(input: {
    workspaceRoot: string;
    messages: QueryProtocolMessage[];
    maxOutputTokens?: number;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const payload = toAnthropicMessages(input.messages);
    const response = await this.createMessage(
      {
        model: this.config.model,
        max_tokens: input.maxOutputTokens ?? this.config.maxOutputTokens ?? 8_192,
        system: payload.system || undefined,
        messages: payload.messages
      },
      {
        sessionId: input.sessionId,
        purpose: input.purpose,
        signal: input.signal
      }
    );

    return extractAssistantText(response.parsed.content).trim() || null;
  }

  async runTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision> {
    const projected = toAnthropicMessages(input.prompt.queryMessages);
    const payload: AnthropicMessagesRequest = {
      model: this.config.model,
      max_tokens: this.config.maxOutputTokens ?? 8_192,
      system: projected.system || undefined,
      messages: projected.messages,
      tools: input.prompt.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.input_schema
      }))
    };
    const response = await this.createMessage(payload, {
      sessionId: input.sessionId ?? null,
      signal: input.signal
    });

    const assistantText = extractAssistantText(response.parsed.content).trim() || null;
    const toolCalls = extractToolCalls(response.parsed.content);
    const trace: QueryTurnTrace = {
      request: {
        provider: "anthropic",
        model: this.config.model,
        baseUrl: this.config.baseUrl,
        workspaceRoot: input.workspaceRoot,
        iterationNo: input.prompt.iterationNo,
        systemPrompt: input.prompt.systemPrompt,
        availableToolNames: input.prompt.availableToolNames,
        toolDefinitionsJson: input.prompt.toolDefinitionsJson,
        transcriptDebugText: input.prompt.transcriptDebugText,
        transcriptMessageCount: input.prompt.queryMessages.length,
        transcriptMessages: input.prompt.queryMessages,
        compacted: input.prompt.compacted,
        transportRequestBodyJson: response.requestBodyJson
      },
      response: {
        finishReason: mapStopReason(response.parsed.stop_reason),
        assistantText,
        selectedToolName: toolCalls[0]?.function.name ?? null,
        selectedArgumentsJson: toolCalls[0]?.function.arguments ?? null,
        toolCalls: toolCalls.map((toolCall) => ({
          id: toolCall.id,
          name: toolCall.function.name,
          argumentsJson: toolCall.function.arguments
        })),
        blocks: [
          ...(assistantText ? [{ type: "text", text: assistantText } as const] : []),
          ...toolCalls.map((toolCall, index) => ({
            type: "tool_call" as const,
            toolCallIndex: index,
            toolCallId: toolCall.id,
            toolName: toolCall.function.name,
            argumentsJson: toolCall.function.arguments
          }))
        ],
        streamed: false,
        transportResponseStatus: response.status,
        transportResponseBodyText: response.bodyText
      }
    };

    return buildQueryTurnDecisionFromToolCalls({
      workspaceRoot: input.workspaceRoot,
      accessPermission: input.accessPermission,
      allowedRoots: input.allowedRoots,
      sessionDataDir: input.sessionDataDir,
      sessionOutputDir: input.sessionOutputDir,
      sessionScratchDir: input.sessionScratchDir,
      toolCalls,
      assistantText,
      finishReason: mapStopReason(response.parsed.stop_reason),
      turnLabel: this.label,
      trace
    });
  }

  private async createMessage(
    payload: AnthropicMessagesRequest,
    logContext: {
      sessionId?: string | null;
      purpose?: ModelTextGenerationPurpose;
      signal?: AbortSignal;
    }
  ): Promise<{
    parsed: AnthropicMessagesResponse;
    bodyText: string;
    status: number;
    requestBodyJson: string;
  }> {
    const requestUrl = buildMessagesUrl(this.config.baseUrl);
    const requestBodyJson = JSON.stringify(payload);
    this.logger?.info(
      {
        provider: "anthropic",
        model: this.config.model,
        baseUrl: this.config.baseUrl,
        requestUrl,
        sessionId: logContext.sessionId ?? null,
        purpose: logContext.purpose ?? null,
        requestBodyJson
      },
      "LLM request"
    );

    const response = await fetch(requestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.config.apiKey,
        "anthropic-version": "2023-06-01"
      },
      body: requestBodyJson,
      signal: logContext.signal
        ? AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), logContext.signal])
        : AbortSignal.timeout(this.config.timeoutMs)
    });

    const bodyText = await response.text();
    this.logger?.info(
      {
        provider: "anthropic",
        model: this.config.model,
        baseUrl: this.config.baseUrl,
        requestUrl,
        sessionId: logContext.sessionId ?? null,
        purpose: logContext.purpose ?? null,
        responseStatus: response.status,
        responseBodyText: bodyText
      },
      "LLM response"
    );

    let parsed: AnthropicMessagesResponse;
    try {
      parsed = JSON.parse(bodyText) as AnthropicMessagesResponse;
    } catch {
      throw new Error(`Anthropic returned non-JSON response: ${bodyText.slice(0, 500)}`);
    }

    if (!response.ok) {
      throw new Error(parsed.error?.message || `Model request failed with status ${response.status}.`);
    }

    return {
      parsed,
      bodyText,
      status: response.status,
      requestBodyJson
    };
  }
}
