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
  QueryTurnStreamEvent,
  QueryTurnTrace,
  QueryTurnUsage
} from "../types.ts";
import { createModelRequestError } from "../errors.ts";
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
  sendPromptCacheBeta?: boolean;
  thinkingConfig?: ModelThinkingConfig;
  thinkingEffort?: ThinkingEffort | null;
};

function shouldLogFullLlmPayload(): boolean {
  const flag = process.env.PAOPAO_LOG_LLM_PAYLOAD?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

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
  content: string | Array<AnthropicTextBlock | AnthropicImageBlock>;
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
  stream?: boolean;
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
    type?: string;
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
  const sendPromptCacheBeta =
    overrides.sendPromptCacheBeta ??
    (env.PAOPAO_ANTHROPIC_DISABLE_CACHE_BETA !== "true" && env.PAOPAO_ANTHROPIC_DISABLE_CACHE_BETA !== "1");

  if (!baseUrl || !apiKey || !model) {
    return null;
  }

  return {
    modelId: overrides.modelId ?? null,
    baseUrl: normalizeAnthropicBaseUrl(baseUrl),
    apiKey,
    model,
    timeoutMs: Number.isFinite(timeoutValue) && timeoutValue > 0 ? timeoutValue : 60_000,
    maxOutputTokens: Number.isFinite(maxOutputTokensValue) && maxOutputTokensValue > 0 ? maxOutputTokensValue : 8_192,
    enablePromptCaching,
    sendPromptCacheBeta,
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
        if (projected.length > 0) {
          // 对话历史之后追加的尾部动态 system 提醒（如 <system-reminder>）：
          // 合并到尾部 user 消息的 content block 中，绝不提回顶部 system 字段，
          // 以免破坏顶部 system 与历史消息的 Anthropic Prompt Caching 前缀。
          pushContent("user", {
            type: "text",
            text
          });
        } else if (isFirstSystem) {
          // 首条系统提示作为静态基础 System Prompt，注入 cache_control 实现长期前缀命中
          systemBlocks.push({
            type: "text",
            text,
            cache_control: enableCache ? { type: "ephemeral" } : undefined
          });
          isFirstSystem = false;
        } else {
          // 前置静态/低频 ContextNotes 归集
          systemParts.push(text);
        }
      }
      continue;
    }

    if (message.role === "user") {
      if (typeof message.content === "string") {
        if (message.content.trim().length > 0) {
          pushContent("user", {
            type: "text",
            text: message.content
          });
        }
      } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === "text") {
            if (part.text.trim().length > 0) {
              pushContent("user", {
                type: "text",
                text: part.text
              });
            }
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
          const parsed = JSON.parse(toolCall.function.arguments) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedInput = parsed as Record<string, unknown>;
          }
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
      if (message.images && message.images.length > 0) {
        const blocks: Array<AnthropicTextBlock | AnthropicImageBlock> = [
          { type: "text", text: message.content || "[image attached]" },
          ...message.images.map((image) => ({
            type: "image" as const,
            source: {
              type: "base64" as const,
              media_type: image.mimeType,
              data: image.dataBase64
            }
          }))
        ];
        pushContent("user", {
          type: "tool_result",
          tool_use_id: message.tool_call_id,
          content: blocks
        });
      } else {
        pushContent("user", {
          type: "tool_result",
          tool_use_id: message.tool_call_id,
          content: mapToolResultContent(message.content)
        });
      }
    }
  }

  // 若存在后续静态/低频 system 备注（如 memory manifest、已激活 skill 正文），合并为第二个 block；
  // 当内容达到一定规模时也注入 cache_control（与 tools、system[0]、倒数第二个 user 合计不超过 4 个断点），
  // 保障首轮长 Skill / Memory 上下文也能享受 Prompt Caching。
  if (systemParts.length > 0) {
    const mergedSystemNotes = systemParts.join("\n\n");
    systemBlocks.push({
      type: "text",
      text: mergedSystemNotes,
      ...(enableCache && mergedSystemNotes.length >= 512
        ? { cache_control: { type: "ephemeral" as const } }
        : {})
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

function hasUnsignedAssistantInCurrentToolLoop(messages: AnthropicMessage[]): boolean {
  // 找到最后一条真实用户输入（非 tool_result）的位置；其后的所有 assistant 消息在开启 thinking 时
  // 必须以 thinking / redacted_thinking 开头，否则 Anthropic API 会返回 HTTP 400。
  let lastRealUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === "user" && !msg.content.some((block) => block.type === "tool_result")) {
      lastRealUserIndex = i;
      break;
    }
  }
  for (let i = Math.max(0, lastRealUserIndex + 1); i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg?.role !== "assistant") {
      continue;
    }
    const firstBlock = msg.content[0];
    if (!firstBlock || (firstBlock.type !== "thinking" && firstBlock.type !== "redacted_thinking")) {
      return true;
    }
  }
  return false;
}

function resolveAnthropicMaxOutputCap(model: string, configuredMaxTokens: number): number {
  const normalizedModel = model.trim();
  const modelCeiling = /claude-opus-4(?:-(?:0|1)(?:-\d{8})?|-20250514)?$|claude-3-7/i.test(normalizedModel)
    ? 32_000
    : 64_000;
  // 若用户显式配置了非默认（8192）的 maxOutputTokens，尊重用户配置且不超过模型安全上界；
  // 若为默认值 8192，则允许按模型族安全上界（Opus 4 / 4.1 / Claude 3.7 为 32K，Sonnet 4+ 等为 64K）自动抬高。
  if (configuredMaxTokens !== 8_192) {
    return Math.min(modelCeiling, configuredMaxTokens);
  }
  return modelCeiling;
}

function mapAnthropicStreamErrorStatusCode(errorType: string | null | undefined): number | null {
  switch (errorType) {
    case "invalid_request_error":
    case "request_too_large":
      return 400;
    case "authentication_error":
      return 401;
    case "permission_error":
      return 403;
    case "not_found_error":
      return 404;
    case "rate_limit_error":
      return 429;
    case "api_error":
      return 500;
    case "overloaded_error":
      return 529;
    default:
      return null;
  }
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

  if (hasUnsignedAssistantInCurrentToolLoop(payload.messages)) {
    logger?.warn(
      { model: config.model, effort },
      "Skipping Anthropic extended thinking because current tool loop contains assistant message without thinking block"
    );
    return payload;
  }

  const nextPayload: AnthropicMessagesRequest = { ...payload };
  const rawProtocol = config.thinkingConfig.protocol;
  const effectiveProtocol =
    rawProtocol === "anthropic_adaptive" ? "anthropic_adaptive" : "anthropic_budget";
  const maxTokens = nextPayload.max_tokens;
  const effectiveCap = resolveAnthropicMaxOutputCap(config.model, maxTokens);

  if (effectiveProtocol === "anthropic_adaptive") {
    const adaptiveMinTarget =
      effort === "max"
        ? 32_768
        : effort === "high"
          ? 16_384
          : effort === "medium"
            ? 12_288
            : nextPayload.max_tokens;
    if (nextPayload.max_tokens < adaptiveMinTarget) {
      nextPayload.max_tokens = Math.min(effectiveCap, adaptiveMinTarget);
    }
    nextPayload.thinking = { type: "adaptive" };
    nextPayload.output_config = {
      effort: effort === "minimal" ? "low" : effort
    };
    return nextPayload;
  }

  if (maxTokens <= 1_024) {
    logger?.warn(
      { model: config.model, maxTokens, effort },
      "Skipping Anthropic extended thinking because max_tokens <= 1024"
    );
    return nextPayload;
  }

  // 保证输出正文与 tool_use JSON 至少保留 4096 tokens；先按目标思考档位确定 budget_tokens，
  // 再在模型安全上界内同步抬高 max_tokens，避免被默认 8192 截死 high/max 思考预算或超出模型上限
  const minOutputReserve = 4_096;
  const rawBudget = resolveThinkingBudgetTokens(config.thinkingConfig, effort) ?? 4_096;
  const maxThinkingBudget = Math.max(1_024, effectiveCap - minOutputReserve);
  const clampedBudget = Math.max(1_024, Math.min(rawBudget, maxThinkingBudget));
  if (nextPayload.max_tokens < clampedBudget + minOutputReserve) {
    nextPayload.max_tokens = Math.min(effectiveCap, clampedBudget + minOutputReserve);
  }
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

function createAnthropicStreamIdleTimeoutError(timeoutMs: number): Error {
  const error = new Error(
    `Anthropic streaming request aborted due to timeout after ${timeoutMs}ms of inactivity.`
  );
  error.name = "TimeoutError";
  return error;
}

function toAnthropicUsage(
  usage?: AnthropicMessagesResponse["usage"] | null
): QueryTurnUsage | null {
  if (!usage) {
    return null;
  }
  const inputTokens =
    (usage.input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0);
  if (inputTokens <= 0 && !usage.output_tokens) {
    return null;
  }
  return {
    inputTokens,
    outputTokens: usage.output_tokens,
    cacheCreationInputTokens: usage.cache_creation_input_tokens,
    cacheReadInputTokens: usage.cache_read_input_tokens
  };
}

type AnthropicStreamBlockState =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; argumentsJson: string; toolCallIndex: number };

export class AnthropicAgentTurnProvider implements QueryTurnProvider {
  constructor(
    private readonly config: AnthropicAgentTurnConfig,
    private readonly logger?: Logger
  ) {}

  get label(): string {
    return `Anthropic query turn (${this.config.model})`;
  }

  private createStreamIdleTimeoutController() {
    const controller = new AbortController();
    let timeoutHandle: NodeJS.Timeout | null = null;
    const schedule = () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      timeoutHandle = setTimeout(() => {
        controller.abort(createAnthropicStreamIdleTimeoutError(this.config.timeoutMs));
      }, this.config.timeoutMs);
    };
    schedule();
    return {
      signal: controller.signal,
      refresh: () => {
        if (!controller.signal.aborted) {
          schedule();
        }
      },
      dispose: () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      }
    };
  }

  private rethrowStreamAbortReason(signal: AbortSignal, error: unknown): never {
    if (signal.aborted && signal.reason instanceof Error) {
      throw signal.reason;
    }
    throw error;
  }

  private buildTurnPayload(input: QueryTurnProviderRequest, stream: boolean): AnthropicMessagesRequest {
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

    return applyAnthropicThinkingPayload(
      {
        model: this.config.model,
        max_tokens: this.config.maxOutputTokens ?? 8_192,
        ...(stream ? { stream: true } : {}),
        system: projected.system || undefined,
        messages: projected.messages,
        tools: toolsPayload
      },
      this.config,
      this.logger
    );
  }

  private buildDecisionFromParsedResponse(
    input: QueryTurnProviderRequest,
    response: {
      parsed: AnthropicMessagesResponse;
      bodyText: string;
      status: number;
      requestBodyJson: string;
      streamed: boolean;
    }
  ): QueryTurnDecision {
    const assistantText = extractAssistantText(response.parsed.content).trim() || null;
    const thought = extractThoughtText(response.parsed.content).trim() || null;
    const thinkingBlocks = extractThinkingTurnBlocks(response.parsed.content);
    const toolCalls = extractToolCalls(response.parsed.content);
    const usage = toAnthropicUsage(response.parsed.usage);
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
    const finishReason = mapStopReason(response.parsed.stop_reason);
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
        finishReason,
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
        usage,
        streamed: response.streamed,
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
      finishReason,
      turnLabel: this.label,
      trace,
      blocks: decisionBlocks,
      usage
    });
  }

  private snapshotStreamBlocks(blockMap: Map<number, AnthropicStreamBlockState>): QueryTurnBlock[] {
    const blocks: QueryTurnBlock[] = [];
    const sortedIndexes = [...blockMap.keys()].sort((a, b) => a - b);
    for (const idx of sortedIndexes) {
      const state = blockMap.get(idx);
      if (!state) continue;
      if (state.type === "text") {
        blocks.push({ type: "text", text: state.text });
      } else if (state.type === "thinking") {
        blocks.push({
          type: "thinking",
          thinking: state.thinking,
          signature: state.signature || null
        });
      } else if (state.type === "redacted_thinking") {
        blocks.push({
          type: "thinking",
          thinking: "",
          redacted: true,
          redactedData: state.data
        });
      } else if (state.type === "tool_use") {
        blocks.push({
          type: "tool_call",
          toolCallIndex: state.toolCallIndex,
          toolCallId: state.id || null,
          toolName: state.name,
          argumentsJson: state.argumentsJson
        });
      }
    }
    return blocks;
  }

  async *streamTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    const payload = this.buildTurnPayload(input, true);
    const requestUrl = buildMessagesUrl(this.config.baseUrl);
    const requestBodyJson = JSON.stringify(payload);
    const idleTimeout = this.createStreamIdleTimeoutController();
    const signal = input.signal
      ? AbortSignal.any([idleTimeout.signal, input.signal])
      : idleTimeout.signal;

    const enablePromptCaching = this.config.enablePromptCaching ?? true;
    const sendPromptCacheBeta = this.config.sendPromptCacheBeta ?? true;
    const logPayload = shouldLogFullLlmPayload();
    this.logger?.info(
      {
        provider: "anthropic",
        modelId: this.config.modelId ?? null,
        model: this.config.model,
        thinkingEffort: this.config.thinkingEffort ?? null,
        baseUrl: this.config.baseUrl,
        requestUrl,
        stream: true,
        sessionId: input.sessionId ?? null,
        messageCount: payload.messages.length,
        toolCount: payload.tools?.length ?? 0,
        requestBodyBytes: requestBodyJson.length
      },
      "LLM request"
    );
    if (logPayload) {
      this.logger?.debug(
        {
          provider: "anthropic",
          sessionId: input.sessionId ?? null,
          requestBodyJson: sanitizeAnthropicJsonForLog(requestBodyJson)
        },
        "LLM request payload"
      );
    }

    let response: Response;
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "x-api-key": this.config.apiKey,
        "anthropic-version": "2023-06-01"
      };
      if (enablePromptCaching && sendPromptCacheBeta) {
        headers["anthropic-beta"] = "prompt-caching-2024-07-31";
      }
      response = await fetch(requestUrl, {
        method: "POST",
        headers,
        body: requestBodyJson,
        signal
      });
    } catch (error) {
      idleTimeout.dispose();
      this.rethrowStreamAbortReason(signal, error);
    }

    if (!response.ok) {
      let bodyText = "";
      try {
        bodyText = await response.text();
      } finally {
        idleTimeout.dispose();
      }
      let parsedError: AnthropicMessagesResponse | null = null;
      try {
        parsedError = JSON.parse(bodyText) as AnthropicMessagesResponse;
      } catch {
        parsedError = null;
      }
      throw createModelRequestError({
        statusCode: response.status,
        errorCode: parsedError?.error?.type ?? null,
        message: parsedError?.error?.message || `Model request failed with status ${response.status}.`
      });
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!response.body || contentType.includes("application/json")) {
      let bodyText = "";
      try {
        bodyText = await response.text();
      } finally {
        idleTimeout.dispose();
      }
      let parsed: AnthropicMessagesResponse;
      try {
        parsed = JSON.parse(bodyText) as AnthropicMessagesResponse;
      } catch {
        throw createModelRequestError({
          statusCode: response.status,
          message: `Anthropic returned non-JSON response (status ${response.status}): ${bodyText.slice(0, 500)}`
        });
      }
      const decision = this.buildDecisionFromParsedResponse(input, {
        parsed,
        bodyText,
        status: response.status,
        requestBodyJson,
        streamed: false
      });
      yield { type: "decision", decision };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const blockMap = new Map<number, AnthropicStreamBlockState>();
    let nextToolCallIndex = 0;
    let stopReason: string | null = null;
    let rawUsage: NonNullable<AnthropicMessagesResponse["usage"]> = {};
    let buffer = "";
    let receivedMessageStop = false;
    let streamFinished = false;

    const processSseData = (rawData: string): QueryTurnStreamEvent[] => {
      let eventPayload: Record<string, unknown>;
      try {
        eventPayload = JSON.parse(rawData) as Record<string, unknown>;
      } catch {
        this.logger?.warn(
          { provider: "anthropic", model: this.config.model, snippet: rawData.slice(0, 200) },
          "Ignoring malformed Anthropic SSE JSON payload"
        );
        return [];
      }

      const eventType = typeof eventPayload.type === "string" ? eventPayload.type : "";
      const emitted: QueryTurnStreamEvent[] = [];

      if (eventType === "error") {
        const errObj = eventPayload.error as { type?: string; message?: string } | undefined;
        throw createModelRequestError({
          statusCode: mapAnthropicStreamErrorStatusCode(errObj?.type),
          errorCode: errObj?.type ?? null,
          message: errObj?.message || "Anthropic streaming request failed."
        });
      }

      if (eventType === "message_stop") {
        receivedMessageStop = true;
        return emitted;
      }

      if (eventType === "message_start") {
        const msg = eventPayload.message as { usage?: AnthropicMessagesResponse["usage"] } | undefined;
        if (msg?.usage) {
          rawUsage = {
            ...rawUsage,
            ...msg.usage
          };
        }
        return emitted;
      }

      if (eventType === "content_block_start") {
        const index = typeof eventPayload.index === "number" ? eventPayload.index : blockMap.size;
        const block = eventPayload.content_block as Record<string, unknown> | undefined;
        const blockType = typeof block?.type === "string" ? block.type : "";
        if (blockType === "text") {
          const initialText = typeof block?.text === "string" ? block.text : "";
          blockMap.set(index, { type: "text", text: initialText });
          if (initialText) {
            emitted.push({ type: "text_delta", textDelta: initialText });
          }
        } else if (blockType === "thinking") {
          const initialThinking = typeof block?.thinking === "string" ? block.thinking : "";
          const initialSignature = typeof block?.signature === "string" ? block.signature : "";
          blockMap.set(index, {
            type: "thinking",
            thinking: initialThinking,
            signature: initialSignature
          });
          if (initialThinking) {
            emitted.push({ type: "thought_delta", thoughtDelta: initialThinking });
          }
        } else if (blockType === "redacted_thinking") {
          blockMap.set(index, {
            type: "redacted_thinking",
            data: typeof block?.data === "string" ? block.data : ""
          });
        } else if (blockType === "tool_use") {
          const toolCallIndex = nextToolCallIndex++;
          const id = typeof block?.id === "string" ? block.id : "";
          const name = typeof block?.name === "string" ? block.name : "";
          const rawInput = block?.input;
          const initialArgs =
            rawInput && typeof rawInput === "object" && Object.keys(rawInput as Record<string, unknown>).length > 0
              ? JSON.stringify(rawInput)
              : "";
          blockMap.set(index, {
            type: "tool_use",
            id,
            name,
            argumentsJson: initialArgs,
            toolCallIndex
          });
          emitted.push({
            type: "tool_call_delta",
            toolCallIndex,
            toolCallId: id || null,
            toolName: name || null,
            argumentsDelta: initialArgs
          });
        }
        if (blockMap.has(index)) {
          emitted.push({
            type: "block_snapshot",
            blocks: this.snapshotStreamBlocks(blockMap)
          });
        }
        return emitted;
      }

      if (eventType === "content_block_delta") {
        const index = typeof eventPayload.index === "number" ? eventPayload.index : -1;
        const state = blockMap.get(index);
        const delta = eventPayload.delta as Record<string, unknown> | undefined;
        const deltaType = typeof delta?.type === "string" ? delta.type : "";
        if (!state || !delta) {
          return emitted;
        }

        if (deltaType === "text_delta" && state.type === "text" && typeof delta.text === "string") {
          state.text += delta.text;
          emitted.push({ type: "text_delta", textDelta: delta.text });
          emitted.push({ type: "block_snapshot", blocks: this.snapshotStreamBlocks(blockMap) });
        } else if (
          deltaType === "thinking_delta" &&
          state.type === "thinking" &&
          typeof delta.thinking === "string"
        ) {
          state.thinking += delta.thinking;
          emitted.push({ type: "thought_delta", thoughtDelta: delta.thinking });
          emitted.push({ type: "block_snapshot", blocks: this.snapshotStreamBlocks(blockMap) });
        } else if (
          deltaType === "signature_delta" &&
          state.type === "thinking" &&
          typeof delta.signature === "string"
        ) {
          state.signature += delta.signature;
        } else if (
          deltaType === "input_json_delta" &&
          state.type === "tool_use" &&
          typeof delta.partial_json === "string"
        ) {
          state.argumentsJson += delta.partial_json;
          emitted.push({
            type: "tool_call_delta",
            toolCallIndex: state.toolCallIndex,
            toolCallId: state.id || null,
            toolName: state.name || null,
            argumentsDelta: delta.partial_json
          });
          emitted.push({ type: "block_snapshot", blocks: this.snapshotStreamBlocks(blockMap) });
        }
        return emitted;
      }

      if (eventType === "message_delta") {
        const delta = eventPayload.delta as { stop_reason?: string | null } | undefined;
        if (delta?.stop_reason !== undefined) {
          stopReason = delta.stop_reason;
        }
        const deltaUsage = eventPayload.usage as AnthropicMessagesResponse["usage"] | undefined;
        if (deltaUsage) {
          if (typeof deltaUsage.input_tokens === "number" && deltaUsage.input_tokens > 0) {
            rawUsage.input_tokens = deltaUsage.input_tokens;
          }
          if (
            typeof deltaUsage.cache_creation_input_tokens === "number" &&
            deltaUsage.cache_creation_input_tokens > 0
          ) {
            rawUsage.cache_creation_input_tokens = deltaUsage.cache_creation_input_tokens;
          }
          if (
            typeof deltaUsage.cache_read_input_tokens === "number" &&
            deltaUsage.cache_read_input_tokens > 0
          ) {
            rawUsage.cache_read_input_tokens = deltaUsage.cache_read_input_tokens;
          }
          if (typeof deltaUsage.output_tokens === "number") {
            rawUsage.output_tokens = deltaUsage.output_tokens;
          }
        }
        return emitted;
      }

      return emitted;
    };

    try {
      while (true) {
        let done: boolean;
        let value: Uint8Array | undefined;
        try {
          ({ done, value } = await reader.read());
        } catch (error) {
          this.rethrowStreamAbortReason(signal, error);
        }

        if (done) {
          const tail = decoder.decode();
          if (tail) {
            buffer += tail;
          }
          break;
        }

        idleTimeout.refresh();
        const chunkText = decoder.decode(value, { stream: true });
        buffer += chunkText;

        while (true) {
          const lineBreakIndex = buffer.indexOf("\n");
          if (lineBreakIndex === -1) {
            break;
          }
          const line = buffer.slice(0, lineBreakIndex).trim();
          buffer = buffer.slice(lineBreakIndex + 1);
          if (!line.startsWith("data:")) {
            continue;
          }
          const rawData = line.slice(5).trim();
          if (!rawData || rawData === "[DONE]") {
            continue;
          }
          for (const event of processSseData(rawData)) {
            yield { type: "stream_event", event };
          }
        }
      }

      const trailingLine = buffer.trim();
      if (trailingLine.startsWith("data:")) {
        const rawData = trailingLine.slice(5).trim();
        if (rawData && rawData !== "[DONE]") {
          for (const event of processSseData(rawData)) {
            yield { type: "stream_event", event };
          }
        }
      }

      if (!receivedMessageStop && stopReason === null && !signal.aborted) {
        throw createModelRequestError({
          statusCode: 502,
          errorCode: "stream_truncated",
          message: "Anthropic stream ended unexpectedly before message_stop or stop_reason."
        });
      }

      streamFinished = true;
      const finishReason = mapStopReason(stopReason);
      yield {
        type: "stream_event",
        event: {
          type: "completed",
          finishReason
        }
      };

      const sortedIndexes = [...blockMap.keys()].sort((a, b) => a - b);
      const aggregatedBlocks = this.snapshotStreamBlocks(blockMap);
      const textParts: string[] = [];
      const thoughtParts: string[] = [];
      const toolCalls: AggregatedToolCall[] = [];
      for (const idx of sortedIndexes) {
        const state = blockMap.get(idx);
        if (!state) continue;
        if (state.type === "text") {
          textParts.push(state.text);
        } else if (state.type === "thinking") {
          thoughtParts.push(state.thinking);
        } else if (state.type === "tool_use") {
          toolCalls.push({
            id: state.id || null,
            type: "tool_use",
            function: {
              name: state.name,
              arguments: state.argumentsJson.trim() || (finishReason === "length" ? "" : "{}")
            }
          });
        }
      }

      const assistantText = textParts.join("").trim() || null;
      const thought = thoughtParts.join("").trim() || null;
      const usage = toAnthropicUsage(rawUsage);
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
          transportRequestBodyJson: sanitizeAnthropicJsonForLog(requestBodyJson)
        },
        response: {
          finishReason,
          assistantText,
          thought,
          selectedToolName: toolCalls[0]?.function.name ?? null,
          selectedArgumentsJson: toolCalls[0]?.function.arguments ?? null,
          toolCalls: toolCalls.map((toolCall) => ({
            id: toolCall.id,
            name: toolCall.function.name,
            argumentsJson: toolCall.function.arguments
          })),
          blocks: aggregatedBlocks,
          usage,
          streamed: true,
          transportResponseStatus: response.status
        }
      };

      this.logger?.info(
        {
          provider: "anthropic",
          model: this.config.model,
          baseUrl: this.config.baseUrl,
          requestUrl,
          stream: true,
          sessionId: input.sessionId ?? null,
          responseStatus: response.status,
          promptCacheUsage: usage
        },
        "LLM response"
      );

      yield {
        type: "decision",
        decision: buildQueryTurnDecisionFromToolCalls({
          workspaceRoot: input.workspaceRoot,
          accessPermission: input.accessPermission,
          allowedRoots: input.allowedRoots,
          sessionDataDir: input.sessionDataDir,
          sessionOutputDir: input.sessionOutputDir,
          sessionScratchDir: input.sessionScratchDir,
          toolCalls,
          assistantText,
          thought,
          finishReason,
          turnLabel: this.label,
          trace,
          blocks: aggregatedBlocks,
          usage
        })
      };
    } finally {
      idleTimeout.dispose();
      if (!streamFinished) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancellation errors on aborted streams.
        }
      }
    }
  }

  async generateText(input: {
    workspaceRoot: string;
    messages: QueryProtocolMessage[];
    maxOutputTokens?: number;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const payload = toAnthropicMessages(input.messages, {
      enablePromptCaching: this.config.enablePromptCaching ?? true
    });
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
    let finalDecision: QueryTurnDecision | null = null;
    for await (const event of this.streamTurn(input)) {
      if (event.type === "decision" || event.type === "tool_call_completed") {
        finalDecision = event.decision;
      }
    }
    if (!finalDecision) {
      throw new Error("Anthropic stream ended without a final turn decision.");
    }
    return finalDecision;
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
    const logPayload = shouldLogFullLlmPayload();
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
        messageCount: payload.messages.length,
        requestBodyBytes: requestBodyJson.length
      },
      "LLM request"
    );
    if (logPayload) {
      this.logger?.debug(
        {
          provider: "anthropic",
          sessionId: logContext.sessionId ?? null,
          purpose: logContext.purpose ?? null,
          requestBodyJson: sanitizeAnthropicJsonForLog(requestBodyJson)
        },
        "LLM request payload"
      );
    }

    const enablePromptCaching = this.config.enablePromptCaching ?? true;
    const sendPromptCacheBeta = this.config.sendPromptCacheBeta ?? true;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-api-key": this.config.apiKey,
      "anthropic-version": "2023-06-01"
    };
    if (enablePromptCaching && sendPromptCacheBeta) {
      headers["anthropic-beta"] = "prompt-caching-2024-07-31";
    }
    const response = await fetch(requestUrl, {
      method: "POST",
      headers,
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
      throw createModelRequestError({
        statusCode: response.status,
        message: `Anthropic returned non-JSON response (status ${response.status}): ${bodyText.slice(0, 500)}`
      });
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
        promptCacheUsage: parsed.usage ? toAnthropicUsage(parsed.usage) : null
      },
      "LLM response"
    );

    if (!response.ok) {
      throw createModelRequestError({
        statusCode: response.status,
        errorCode: parsed.error?.type ?? null,
        message: parsed.error?.message || `Model request failed with status ${response.status}.`
      });
    }

    return {
      parsed,
      bodyText,
      status: response.status,
      requestBodyJson
    };
  }
}
