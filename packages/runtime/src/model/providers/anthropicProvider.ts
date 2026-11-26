import type { QueryProtocolMessage } from "../../planning/prompt.ts";
import { sanitizeMessagesForTrace } from "./openaiCompatibleProvider.ts";
import {
  buildQueryTurnDecisionFromToolCalls,
  type AggregatedToolCall
} from "../providerProtocol.ts";
import type {
  QueryTurnBlock,
  QueryTurnDecision,
  QueryTurnProviderEvent,
  QueryTurnProvider,
  QueryTurnProviderRequest,
  QueryTurnTrace
} from "../types.ts";
import {
  resolveThinkingBudgetTokens,
  type ModelThinkingConfig,
  type ThinkingEffort
} from "@paopao/shared";
import type { Logger } from "pino";
import type { ModelTextGenerationPurpose } from "../gateway.ts";

export type AnthropicAgentTurnConfig = {
  modelId?: string | null;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens?: number;
  enablePromptCaching?: boolean;
  thinkingConfig?: ModelThinkingConfig;
  thinkingEffort?: ThinkingEffort | null;
};

export type AnthropicCacheControl = {
  type: "ephemeral";
};

type AnthropicSystemBlock = {
  type: "text";
  text: string;
  cache_control?: AnthropicCacheControl;
};

type AnthropicTextBlock = {
  type: "text";
  text: string;
  cache_control?: AnthropicCacheControl;
};

type AnthropicToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  cache_control?: AnthropicCacheControl;
};

type AnthropicToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: string | AnthropicTextBlock[];
  is_error?: boolean;
  cache_control?: AnthropicCacheControl;
};

type AnthropicImageBlock = {
  type: "image";
  source: {
    type: "base64";
    media_type: string;
    data: string;
  };
  cache_control?: AnthropicCacheControl;
};

type AnthropicThinkingBlock = {
  type: "thinking";
  thinking: string;
  signature: string;
};

type AnthropicRedactedThinkingBlock = {
  type: "redacted_thinking";
  data: string;
};

type AnthropicMessage = {
  role: "user" | "assistant";
  content: Array<
    | AnthropicThinkingBlock
    | AnthropicRedactedThinkingBlock
    | AnthropicTextBlock
    | AnthropicToolUseBlock
    | AnthropicToolResultBlock
    | AnthropicImageBlock
  >;
};

type AnthropicToolDefinition = {
  name: string;
  description: string;
  input_schema: unknown;
  cache_control?: AnthropicCacheControl;
};

type AnthropicMessagesRequest = {
  model: string;
  max_tokens: number;
  system?: string | AnthropicSystemBlock[];
  messages: AnthropicMessage[];
  tools?: AnthropicToolDefinition[];
  thinking?:
    | {
        type: "enabled";
        budget_tokens: number;
      }
    | {
        type: "adaptive";
      };
  output_config?: {
    effort: "low" | "medium" | "high" | "max";
  };
};

type AnthropicMessagesResponse = {
  id?: string;
  type?: string;
  role?: "assistant";
  content?: Array<
    | { type?: "text"; text?: string }
    | { type?: "thinking"; thinking?: string; signature?: string }
    | { type?: "redacted_thinking"; data?: string }
    | { type?: "tool_use"; id?: string; name?: string; input?: Record<string, unknown> }
  >;
  stop_reason?: string | null;
  error?: {
    message?: string;
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
};

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export function sanitizeAnthropicJsonForLog(jsonStr: string): string {
  if (!jsonStr || !/"type"\s*:\s*"base64"/.test(jsonStr)) {
    return jsonStr;
  }
  return jsonStr
    .replace(
      /("type"\s*:\s*"base64"[^}]*?"data"\s*:\s*")[^"]+/g,
      "$1[omitted]"
    )
    .replace(
      /("data"\s*:\s*")[^"]+("[^}]*?"type"\s*:\s*"base64")/g,
      "$1[omitted]$2"
    );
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

  const enablePromptCaching =
    overrides.enablePromptCaching ??
    (env.PAOPAO_ANTHROPIC_DISABLE_PROMPT_CACHE !== "true" && env.PAOPAO_ANTHROPIC_DISABLE_PROMPT_CACHE !== "1");

  if (!baseUrl || !apiKey || !model) {
    return null;
  }

  return {
    modelId: overrides.modelId ?? null,
    baseUrl: normalizeAnthropicBaseUrl(baseUrl),
    apiKey,
    model,
    timeoutMs: Number.isFinite(timeoutValue) ? timeoutValue : 60_000,
    maxOutputTokens: Number.isFinite(maxOutputTokensValue) && maxOutputTokensValue > 0 ? maxOutputTokensValue : 8_192,
    enablePromptCaching,
    thinkingConfig: overrides.thinkingConfig,
    thinkingEffort: overrides.thinkingEffort ?? null
  };
}

function mapToolResultContent(content: string): string | AnthropicTextBlock[] {
  return content.includes("\n") ? [{ type: "text", text: content }] : content;
}

export function toAnthropicMessages(
  messages: QueryProtocolMessage[],
  options?: { enablePromptCaching?: boolean }
): {
  system?: AnthropicSystemBlock[];
  messages: AnthropicMessage[];
} {
  const systemBlocks: AnthropicSystemBlock[] = [];
  const systemParts: string[] = [];
  const projected: AnthropicMessage[] = [];
  const enableCache = options?.enablePromptCaching ?? true;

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

  let isFirstSystem = true;
  for (const message of messages) {
    if (message.role === "system") {
      const text = message.content.trim();
      if (text) {
        if (isFirstSystem) {
          // 首条系统提示作为静态基础 System Prompt，注入 cache_control 实现长期前缀命中
          systemBlocks.push({
            type: "text",
            text,
            cache_control: enableCache ? { type: "ephemeral" } : undefined
          });
          isFirstSystem = false;
        } else {
          // 后续动态 ContextNotes 归集
          systemParts.push(text);
        }
      }
      continue;
    }

    if (message.role === "user") {
      if (typeof message.content === "string") {
        pushContent("user", {
          type: "text",
          text: message.content
        });
      } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === "text") {
            pushContent("user", {
              type: "text",
              text: part.text
            });
          } else if (part.type === "image") {
            pushContent("user", {
              type: "image",
              source: {
                type: "base64",
                media_type: part.mimeType,
                data: part.dataBase64
              }
            });
          }
        }
      }
      continue;
    }

    if (message.role === "assistant") {
      for (const thinkingBlock of message.thinking_blocks ?? []) {
        if (thinkingBlock.type === "redacted_thinking" && thinkingBlock.data) {
          pushContent("assistant", {
            type: "redacted_thinking",
            data: thinkingBlock.data
          });
        } else if (thinkingBlock.type === "thinking" && thinkingBlock.signature) {
          pushContent("assistant", {
            type: "thinking",
            thinking: thinkingBlock.thinking,
            signature: thinkingBlock.signature
          });
        }
      }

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

  // 若存在后续动态 system 备注，合并为一个不带 cache_control 的 block
  if (systemParts.length > 0) {
    systemBlocks.push({
      type: "text",
      text: systemParts.join("\n\n")
    });
  }

  // Anthropic API 严格要求消息历史的第一条必须为 user 角色。
  // 若因历史裁剪或单任务长工具链导致保留区首条消息为 assistant，自动注入一条用户提示，确保 100% 协议安全。
  if (projected.length > 0 && projected[0].role === "assistant") {
    projected.unshift({
      role: "user",
      content: [{ type: "text", text: "请结合上述系统提示与历史上下文继续推进任务。" }]
    });
  }

  // 多轮历史缓存断点：在倒数第二个 user message 的末尾 content block 上注入 cache_control
  if (enableCache) {
    const userMessageIndexes: number[] = [];
    for (let i = 0; i < projected.length; i += 1) {
      if (projected[i]?.role === "user") {
        userMessageIndexes.push(i);
      }
    }
    if (userMessageIndexes.length >= 2) {
      const secondLastUserIndex = userMessageIndexes[userMessageIndexes.length - 2];
      const targetUserMsg = projected[secondLastUserIndex];
      const lastBlock = targetUserMsg?.content[targetUserMsg.content.length - 1];
      if (lastBlock && lastBlock.type !== "thinking" && lastBlock.type !== "redacted_thinking") {
        lastBlock.cache_control = { type: "ephemeral" };
      }
    }
  }

  return {
    system: systemBlocks.length > 0 ? systemBlocks : undefined,
    messages: projected
  };
}

function extractAssistantText(content: AnthropicMessagesResponse["content"]): string {
  return (content ?? [])
    .filter((block): block is { type?: "text"; text?: string } => block?.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

function extractThoughtText(content: AnthropicMessagesResponse["content"]): string {
  return (content ?? [])
    .filter((block): block is { type?: "thinking"; thinking?: string; signature?: string } => block?.type === "thinking")
    .map((block) => block.thinking ?? "")
    .join("");
}

function extractThinkingTurnBlocks(
  content: AnthropicMessagesResponse["content"]
): Extract<QueryTurnBlock, { type: "thinking" }>[] {
  const blocks: Extract<QueryTurnBlock, { type: "thinking" }>[] = [];
  for (const block of content ?? []) {
    if (block?.type === "thinking") {
      blocks.push({
        type: "thinking",
        thinking: block.thinking ?? "",
        signature: typeof block.signature === "string" ? block.signature : null
      });
    } else if (block?.type === "redacted_thinking" && typeof block.data === "string") {
      blocks.push({
        type: "thinking",
        thinking: "",
        redacted: true,
        redactedData: block.data
      });
    }
  }
  return blocks;
}

export function applyAnthropicThinkingPayload(
  payload: AnthropicMessagesRequest,
  config: Pick<AnthropicAgentTurnConfig, "model" | "thinkingConfig" | "thinkingEffort">,
  logger?: Logger
): AnthropicMessagesRequest {
  const effort = config.thinkingEffort ?? null;
  if (!config.thinkingConfig?.enabled || !effort || effort === "off") {
    return payload;
  }

  const nextPayload: AnthropicMessagesRequest = { ...payload };
  const rawProtocol = config.thinkingConfig.protocol;
  const effectiveProtocol =
    rawProtocol === "anthropic_adaptive" ? "anthropic_adaptive" : "anthropic_budget";

  if (effectiveProtocol === "anthropic_adaptive") {
    nextPayload.thinking = { type: "adaptive" };
    nextPayload.output_config = {
      effort: effort === "minimal" ? "low" : effort
    };
    return nextPayload;
  }

  const maxTokens = nextPayload.max_tokens;
  if (maxTokens <= 1_024) {
    logger?.warn(
      { model: config.model, maxTokens, effort },
      "Skipping Anthropic extended thinking because max_tokens <= 1024"
    );
    return nextPayload;
  }

  const rawBudget = resolveThinkingBudgetTokens(config.thinkingConfig, effort) ?? 4_096;
  const clampedBudget = Math.max(1_024, Math.min(rawBudget, maxTokens - 1_024));
  nextPayload.thinking = {
    type: "enabled",
    budget_tokens: clampedBudget
  };
  return nextPayload;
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
    const enablePromptCaching = this.config.enablePromptCaching ?? true;
    const projected = toAnthropicMessages(input.prompt.queryMessages, {
      enablePromptCaching
    });
    const toolsPayload: AnthropicToolDefinition[] | undefined =
      input.prompt.tools.length > 0
        ? input.prompt.tools.map((tool, index, array) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.input_schema,
            // 在最后一个工具定义上注入 cache_control，将 system 到全部 tools 作为一个整体前缀缓存
            cache_control:
              enablePromptCaching && index === array.length - 1
                ? ({ type: "ephemeral" } as const)
                : undefined
          }))
        : undefined;

    const payload = applyAnthropicThinkingPayload(
      {
        model: this.config.model,
        max_tokens: this.config.maxOutputTokens ?? 8_192,
        system: projected.system || undefined,
        messages: projected.messages,
        tools: toolsPayload
      },
      this.config,
      this.logger
    );
    const response = await this.createMessage(payload, {
      sessionId: input.sessionId ?? null,
      signal: input.signal
    });

    const assistantText = extractAssistantText(response.parsed.content).trim() || null;
    const thought = extractThoughtText(response.parsed.content).trim() || null;
    const thinkingBlocks = extractThinkingTurnBlocks(response.parsed.content);
    const toolCalls = extractToolCalls(response.parsed.content);
    const decisionBlocks: QueryTurnBlock[] = [
      ...thinkingBlocks,
      ...(assistantText ? [{ type: "text", text: assistantText } as const] : []),
      ...toolCalls.map((toolCall, index) => ({
        type: "tool_call" as const,
        toolCallIndex: index,
        toolCallId: toolCall.id,
        toolName: toolCall.function.name,
        argumentsJson: toolCall.function.arguments
      }))
    ];
    const trace: QueryTurnTrace = {
      request: {
        provider: "anthropic",
        model: this.config.model,
        baseUrl: this.config.baseUrl,
        modelId: this.config.modelId ?? null,
        thinkingEffort: this.config.thinkingEffort ?? null,
        workspaceRoot: input.workspaceRoot,
        iterationNo: input.prompt.iterationNo,
        systemPrompt: input.prompt.systemPrompt,
        availableToolNames: input.prompt.availableToolNames,
        toolDefinitionsJson: input.prompt.toolDefinitionsJson,
        transcriptDebugText: input.prompt.transcriptDebugText,
        transcriptMessageCount: input.prompt.queryMessages.length,
        transcriptMessages: sanitizeMessagesForTrace(input.prompt.queryMessages),
        compacted: input.prompt.compacted,
        transportRequestBodyJson: sanitizeAnthropicJsonForLog(response.requestBodyJson)
      },
      response: {
        finishReason: mapStopReason(response.parsed.stop_reason),
        assistantText,
        thought,
        selectedToolName: toolCalls[0]?.function.name ?? null,
        selectedArgumentsJson: toolCalls[0]?.function.arguments ?? null,
        toolCalls: toolCalls.map((toolCall) => ({
          id: toolCall.id,
          name: toolCall.function.name,
          argumentsJson: toolCall.function.arguments
        })),
        blocks: decisionBlocks,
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
      thought,
      finishReason: mapStopReason(response.parsed.stop_reason),
      turnLabel: this.label,
      trace,
      blocks: decisionBlocks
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
        modelId: this.config.modelId ?? null,
        model: this.config.model,
        thinkingEffort: this.config.thinkingEffort ?? null,
        baseUrl: this.config.baseUrl,
        requestUrl,
        sessionId: logContext.sessionId ?? null,
        purpose: logContext.purpose ?? null,
        requestBodyJson: sanitizeAnthropicJsonForLog(requestBodyJson)
      },
      "LLM request"
    );

    const response = await fetch(requestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.config.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31"
      },
      body: requestBodyJson,
      signal: logContext.signal
        ? AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), logContext.signal])
        : AbortSignal.timeout(this.config.timeoutMs)
    });

    const bodyText = await response.text();
    let parsed: AnthropicMessagesResponse;
    try {
      parsed = JSON.parse(bodyText) as AnthropicMessagesResponse;
    } catch {
      this.logger?.warn(
        {
          provider: "anthropic",
          model: this.config.model,
          baseUrl: this.config.baseUrl,
          requestUrl,
          responseStatus: response.status,
          responseBodySnippet: bodyText.slice(0, 500)
        },
        "Anthropic returned non-JSON response"
      );
      throw new Error(`Anthropic returned non-JSON response (status ${response.status}): ${bodyText.slice(0, 500)}`);
    }

    this.logger?.info(
      {
        provider: "anthropic",
        model: this.config.model,
        baseUrl: this.config.baseUrl,
        requestUrl,
        sessionId: logContext.sessionId ?? null,
        purpose: logContext.purpose ?? null,
        responseStatus: response.status,
        promptCacheUsage: parsed.usage
          ? {
              inputTokens: parsed.usage.input_tokens,
              outputTokens: parsed.usage.output_tokens,
              cacheCreationInputTokens: parsed.usage.cache_creation_input_tokens ?? 0,
              cacheReadInputTokens: parsed.usage.cache_read_input_tokens ?? 0
            }
          : null
      },
      "LLM response"
    );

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
