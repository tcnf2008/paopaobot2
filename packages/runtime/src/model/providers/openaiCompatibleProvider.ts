import { randomUUID } from "node:crypto";
import {
  isSimulatedToolCallText,
  resolveThinkingBudgetTokens,
  type ModelThinkingConfig,
  type ThinkingEffort
} from "@paopao/shared";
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
import type { QueryProtocolMessage } from "../../planning/prompt.ts";
import {
  buildQueryTurnDecisionFromToolCalls,
  type AggregatedToolCall
} from "../providerProtocol.ts";
import type { Logger } from "pino";
import type { ModelTextGenerationPurpose } from "../gateway.ts";

export type OpenAICompatibleAgentTurnConfig = {
  modelId?: string | null;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens?: number;
  thinkingConfig?: ModelThinkingConfig;
  thinkingEffort?: ThinkingEffort | null;
};

type OpenAICompatibleChatCompletionResponse = {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    prompt_cache_hit_tokens?: number;
  };
  error?: {
    message?: string;
    code?: string | null;
    type?: string | null;
  };
};

type OpenAICompatibleChatCompletionChunk = {
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    prompt_cache_hit_tokens?: number;
  };
  error?: {
    message?: string;
    code?: string | null;
    type?: string | null;
  };
};

export function sanitizeMessagesForTrace(messages: QueryProtocolMessage[]): QueryProtocolMessage[] {
  return messages.map((message) => {
    if (message.role !== "user" || !Array.isArray(message.content)) {
      return message;
    }
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type === "image") {
          return {
            ...part,
            dataBase64: `[base64 omitted (${part.dataBase64.length} chars)]`
          };
        }
        return part;
      })
    };
  });
}

export function sanitizeJsonForLog(jsonStr: string): string {
  if (!jsonStr || !jsonStr.includes(";base64,")) {
    return jsonStr;
  }
  return jsonStr.replace(/(data:[a-zA-Z0-9/+-]+;base64,)[^"'\\]+/g, "$1[omitted]");
}

export type OpenAIChatMessage =
  | {
      role: "system";
      content: string;
    }
  | {
      role: "user";
      content:
        | string
        | Array<
            | { type: "text"; text: string }
            | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } }
          >;
    }
  | {
      role: "assistant";
      content: string | null;
      reasoning_content?: string;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: {
          name: string;
          arguments: string;
        };
      }>;
    }
  | {
      role: "tool";
      tool_call_id: string;
      content: string;
    };

export function toOpenAIMessages(messages: QueryProtocolMessage[]): OpenAIChatMessage[] {
  const result: OpenAIChatMessage[] = [];
  let seenNonSystem = false;
  let pendingToolImages: Array<{ mimeType: string; dataBase64: string }> = [];

  const flushPendingToolImages = () => {
    if (pendingToolImages.length === 0) {
      return;
    }
    result.push({
      role: "user",
      content: [
        { type: "text", text: "[Attached tool screenshot/image for visual inspection]" },
        ...pendingToolImages.map((image) => ({
          type: "image_url" as const,
          image_url: {
            url: `data:${image.mimeType};base64,${image.dataBase64}`
          }
        }))
      ]
    });
    pendingToolImages = [];
  };

  for (const message of messages) {
    if (message.role !== "tool") {
      flushPendingToolImages();
    }
    if (message.role === "user") {
      seenNonSystem = true;
      if (Array.isArray(message.content)) {
        result.push({
          role: "user",
          content: message.content.map((part) => {
            if (part.type === "image") {
              return {
                type: "image_url",
                image_url: {
                  url: `data:${part.mimeType};base64,${part.dataBase64}`
                }
              };
            }
            return {
              type: "text",
              text: part.text
            };
          })
        });
      } else {
        result.push({
          role: "user",
          content: message.content
        });
      }
      continue;
    }

    if (message.role === "assistant") {
      seenNonSystem = true;
      const reasoningContent = message.thinking_blocks?.length
        ? message.thinking_blocks
            .map((block) => (block.type === "thinking" ? block.thinking : ""))
            .filter(Boolean)
            .join("\n")
        : "";
      result.push({
        role: "assistant",
        content: message.content,
        ...(reasoningContent && message.tool_calls?.length ? { reasoning_content: reasoningContent } : {}),
        tool_calls: message.tool_calls
      });
      continue;
    }

    if (message.role === "tool") {
      seenNonSystem = true;
      result.push({
        role: "tool",
        tool_call_id: message.tool_call_id,
        content: message.content
      });
      if (message.images && message.images.length > 0) {
        pendingToolImages.push(...message.images);
      }
      continue;
    }

    // 对话历史之后追加的尾部 system 提醒（如 <system-reminder>）：
    // 许多 OpenAI 兼容网关（DeepSeek/Qwen/vLLM 等）禁止在 user/tool 之后出现 role="system"，
    // 因此将其合并到末条 user 消息末尾，或作为尾部 user 消息发送，兼顾协议兼容性与前缀缓存命中。
    if (seenNonSystem) {
      const text = message.content.trim();
      if (!text) {
        continue;
      }
      const prev = result[result.length - 1];
      if (prev && prev.role === "user") {
        if (typeof prev.content === "string") {
          prev.content = prev.content ? `${prev.content}\n\n${text}` : text;
        } else {
          prev.content.push({ type: "text", text });
        }
      } else {
        result.push({
          role: "user",
          content: text
        });
      }
      continue;
    }

    result.push({
      role: "system",
      content: message.content
    });
  }

  flushPendingToolImages();
  return result;
}

type ChatCompletionRequestPayload = {
  model: string;
  temperature?: number;
  messages: OpenAIChatMessage[];
  stream?: boolean;
  max_tokens?: number;
  max_completion_tokens?: number;
  reasoning_effort?: "minimal" | "low" | "medium" | "high";
  enable_thinking?: boolean;
  thinking_budget?: number;
  thinking?: { type: "enabled" | "disabled" };
  parallel_tool_calls?: boolean;
  tool_choice?: string;
  tools?: Array<{
    type: "function";
    function: {
      name: string;
      description: string;
      parameters: unknown;
    };
  }>;
};

function isOpenAIReasoningModel(model: string): boolean {
  return /^(o1|o3|o4|gpt-5)/i.test(model.trim());
}

function resolveOpenAIThinkingOutputTarget(
  effort: ThinkingEffort,
  explicitBudget?: number | null
): number {
  const effortFloor =
    effort === "max"
      ? 32_768
      : effort === "high"
        ? 16_384
        : effort === "medium"
          ? 12_288
          : 8_192;
  if (explicitBudget && explicitBudget > 0) {
    return Math.min(32_768, Math.max(effortFloor, explicitBudget + 4_096));
  }
  return effortFloor;
}

function raiseDefaultOutputLimitForThinking(
  payload: ChatCompletionRequestPayload,
  targetTokens: number
): void {
  // 仅当当前输出上限仍为默认值 8192 时自动抬高，避免思考 token 吃光输出预算导致空回复或截断工具 JSON，
  // 同时尊重用户显式配置的非默认 maxOutputTokens。
  if (payload.max_completion_tokens === 8_192 && targetTokens > 8_192) {
    payload.max_completion_tokens = targetTokens;
  } else if (payload.max_tokens === 8_192 && targetTokens > 8_192) {
    payload.max_tokens = targetTokens;
  }
}

export function applyOpenAICompatibleThinkingPayload(
  payload: ChatCompletionRequestPayload,
  config: Pick<OpenAICompatibleAgentTurnConfig, "baseUrl" | "model" | "thinkingConfig" | "thinkingEffort">
): ChatCompletionRequestPayload {
  const nextPayload: ChatCompletionRequestPayload = { ...payload };
  const effort = config.thinkingEffort ?? null;
  const reasoningModel = isOpenAIReasoningModel(config.model);

  // OpenAI 推理系列模型（o1/o3/o4/gpt-5）即使未显式开启思考强度，
  // 也不接受非默认 temperature（且官方端点要求 max_completion_tokens）。
  if (reasoningModel) {
    delete nextPayload.temperature;
    if (/api\.openai\.com/i.test(config.baseUrl) && nextPayload.max_tokens !== undefined) {
      nextPayload.max_completion_tokens = nextPayload.max_tokens;
      delete nextPayload.max_tokens;
    }
  }

  if (!config.thinkingConfig?.enabled) {
    return nextPayload;
  }

  const rawProtocol = config.thinkingConfig.protocol;
  const effectiveProtocol =
    rawProtocol === "auto" ||
    rawProtocol === "anthropic_budget" ||
    rawProtocol === "anthropic_adaptive"
      ? "openai_reasoning_effort"
      : rawProtocol;

  if (effectiveProtocol === "qwen_thinking") {
    if (!effort || effort === "off") {
      nextPayload.enable_thinking = false;
    } else {
      nextPayload.enable_thinking = true;
      const budget = resolveThinkingBudgetTokens(config.thinkingConfig, effort);
      if (budget && budget > 0) {
        nextPayload.thinking_budget = budget;
      }
      raiseDefaultOutputLimitForThinking(
        nextPayload,
        resolveOpenAIThinkingOutputTarget(effort, budget)
      );
    }
    return nextPayload;
  }

  if (effectiveProtocol === "glm_thinking") {
    const enabled = Boolean(effort && effort !== "off");
    nextPayload.thinking = { type: enabled ? "enabled" : "disabled" };
    if (enabled && effort) {
      raiseDefaultOutputLimitForThinking(
        nextPayload,
        resolveOpenAIThinkingOutputTarget(effort)
      );
    }
    return nextPayload;
  }

  // openai_reasoning_effort
  if (effort && effort !== "off") {
    nextPayload.reasoning_effort = effort === "max" ? "high" : effort;
    delete nextPayload.temperature;
    raiseDefaultOutputLimitForThinking(
      nextPayload,
      resolveOpenAIThinkingOutputTarget(effort)
    );
  }

  return nextPayload;
}

type StreamAggregation = {
  assistantText: string;
  thoughtText: string;
  finishReason: string | null;
  usage: QueryTurnUsage | null;
  toolCalls: AggregatedToolCall[];
  blocks: QueryTurnBlock[];
  completedToolCallIndex: number | null;
  interruptedForToolCall: boolean;
  interruptedForSimulatedToolCallText: boolean;
  transportRequestBodyJson: string | null;
  transportResponseStatus: number | null;
  transportResponseBodyText: string;
};

type ParsedChatCompletionResult = {
  parsed: OpenAICompatibleChatCompletionResponse;
  bodyText: string;
  status: number;
  requestBodyJson: string;
};

type StreamIdleTimeoutController = {
  signal: AbortSignal;
  refresh: () => void;
  dispose: () => void;
};

type ProviderLogContext = {
  sessionId?: string | null;
  purpose?: ModelTextGenerationPurpose;
  signal?: AbortSignal;
};

const MODEL_TEMPERATURE = 0.1;
const MAX_TRANSPORT_RESPONSE_LOG_CHARS = 256 * 1024;
const SIMULATED_TOOL_CALL_RETRY_PROMPT = [
  "你在上一轮尝试中用纯文本模拟了工具调用。",
  "不要在 assistant 内容里描述工具调用。",
  "要么发出合法的结构化工具调用，要么正常直接回答。"
].join("\n");

function shouldLogFullLlmPayload(): boolean {
  const flag = process.env.PAOPAO_LOG_LLM_PAYLOAD?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function normalizeOpenAICompatibleBaseUrl(value: string): string {
  const trimmed = trimTrailingSlash(value);
  return trimmed.replace(/\/chat\/completions$/, "");
}

function buildChatCompletionsUrl(baseUrl: string): string {
  return `${normalizeOpenAICompatibleBaseUrl(baseUrl)}/chat/completions`;
}

function createStreamIdleTimeoutError(timeoutMs: number): Error {
  const error = new Error(`Streaming request aborted due to timeout after ${timeoutMs}ms of inactivity.`);
  error.name = "TimeoutError";
  return error;
}

function pickNonEmptyString(...values: Array<string | undefined | null>): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

export function readOpenAICompatibleAgentTurnConfig(
  overrides: Partial<OpenAICompatibleAgentTurnConfig> = {},
  env: NodeJS.ProcessEnv = process.env
): OpenAICompatibleAgentTurnConfig | null {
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
    modelId: overrides.modelId ?? null,
    baseUrl: normalizeOpenAICompatibleBaseUrl(baseUrl),
    apiKey,
    model,
    timeoutMs: Number.isFinite(timeoutValue) ? timeoutValue : 60_000,
    maxOutputTokens: Number.isFinite(maxOutputTokensValue) && maxOutputTokensValue > 0 ? maxOutputTokensValue : 8_192,
    thinkingConfig: overrides.thinkingConfig,
    thinkingEffort: overrides.thinkingEffort ?? null
  };
}

export class OpenAICompatibleAgentTurnProvider implements QueryTurnProvider {
  private readonly config: OpenAICompatibleAgentTurnConfig;

  constructor(
    config: OpenAICompatibleAgentTurnConfig,
    private readonly logger?: Logger
  ) {
    this.config = config;
  }

  get label(): string {
    return `LLM query turn (${this.config.model})`;
  }

  async generateText(input: {
    workspaceRoot: string;
    messages: QueryProtocolMessage[];
    maxOutputTokens?: number;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const aggregation = this.createEmptyAggregation();
    const payload = applyOpenAICompatibleThinkingPayload(
      {
        model: this.config.model,
        temperature: MODEL_TEMPERATURE,
        messages: toOpenAIMessages(input.messages),
        max_tokens: input.maxOutputTokens ?? this.config.maxOutputTokens ?? 8_192
      },
      this.config
    );
    for await (const _event of this.streamChatCompletion(payload, aggregation, {
      sessionId: input.sessionId,
      purpose: input.purpose,
      signal: input.signal
    })) {
      // Text-generation callers only need the fully aggregated response.
    }

    if (aggregation.toolCalls.some((toolCall) => Boolean(toolCall.function.name.trim()))) {
      this.logger?.warn(
        {
          sessionId: input.sessionId ?? null,
          purpose: input.purpose ?? null,
          toolCalls: aggregation.toolCalls.map((toolCall) => ({
            id: toolCall.id,
            name: toolCall.function.name
          }))
        },
        "Text generation returned tool calls; tool calls ignored"
      );
    }

    return aggregation.assistantText.trim() || null;
  }

  private async createChatCompletion(
    payload: ChatCompletionRequestPayload,
    logContext: ProviderLogContext = {}
  ): Promise<ParsedChatCompletionResult> {
    const requestId = randomUUID();
    const requestUrl = buildChatCompletionsUrl(this.config.baseUrl);
    const requestBodyJson = JSON.stringify(payload);
    this.logTransportRequest({
      requestId,
      requestUrl,
      requestBodyJson,
      stream: Boolean(payload.stream),
      sessionId: logContext.sessionId,
      purpose: logContext.purpose
    });
    const response = await fetch(requestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.apiKey}`
      },
      body: requestBodyJson,
      signal: logContext.signal
        ? AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), logContext.signal])
        : AbortSignal.timeout(this.config.timeoutMs)
    });

    const bodyText = await response.text();
    this.logTransportResponse({
      requestId,
      requestUrl,
      responseStatus: response.status,
      responseBodyText: bodyText,
      stream: Boolean(payload.stream),
      sessionId: logContext.sessionId,
      purpose: logContext.purpose
    });
    let parsed: OpenAICompatibleChatCompletionResponse;

    try {
      parsed = JSON.parse(bodyText) as OpenAICompatibleChatCompletionResponse;
    } catch {
      throw new Error(`Model returned non-JSON response: ${bodyText.slice(0, 500)}`);
    }

    if (!response.ok) {
      throw createModelRequestError({
        statusCode: response.status,
        errorCode: parsed.error?.code ?? parsed.error?.type ?? null,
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

  private createEmptyAggregation(): StreamAggregation {
    return {
      assistantText: "",
      thoughtText: "",
      finishReason: null,
      usage: null,
      toolCalls: [],
      blocks: [],
      completedToolCallIndex: null,
      interruptedForToolCall: false,
      interruptedForSimulatedToolCallText: false,
      transportRequestBodyJson: null,
      transportResponseStatus: null,
      transportResponseBodyText: ""
    };
  }

  private appendTransportResponseText(aggregation: StreamAggregation, chunkText: string): void {
    if (!chunkText) {
      return;
    }

    if (aggregation.transportResponseBodyText.length >= MAX_TRANSPORT_RESPONSE_LOG_CHARS) {
      return;
    }

    const remaining = MAX_TRANSPORT_RESPONSE_LOG_CHARS - aggregation.transportResponseBodyText.length;
    if (chunkText.length <= remaining) {
      aggregation.transportResponseBodyText += chunkText;
    } else {
      aggregation.transportResponseBodyText += `${chunkText.slice(0, remaining)}\n...[truncated]`;
    }
  }

  private createStreamIdleTimeoutController(): StreamIdleTimeoutController {
    const controller = new AbortController();
    let timeoutHandle: NodeJS.Timeout | null = null;

    const schedule = () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      timeoutHandle = setTimeout(() => {
        controller.abort(createStreamIdleTimeoutError(this.config.timeoutMs));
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

  private logTransportRequest(input: {
    requestId: string;
    requestUrl: string;
    requestBodyJson: string;
    stream: boolean;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
  }): void {
    const logPayload = shouldLogFullLlmPayload();
    this.logger?.info(
      {
        requestId: input.requestId,
        modelId: this.config.modelId ?? null,
        model: this.config.model,
        thinkingEffort: this.config.thinkingEffort ?? null,
        baseUrl: this.config.baseUrl,
        requestUrl: input.requestUrl,
        stream: input.stream,
        sessionId: input.sessionId ?? null,
        purpose: input.purpose ?? null,
        requestBodyBytes: input.requestBodyJson.length
      },
      "LLM request"
    );
    if (logPayload) {
      this.logger?.debug(
        {
          requestId: input.requestId,
          sessionId: input.sessionId ?? null,
          purpose: input.purpose ?? null,
          requestBodyJson: sanitizeJsonForLog(input.requestBodyJson)
        },
        "LLM request payload"
      );
    }
  }

  private logTransportResponse(input: {
    requestId: string;
    requestUrl: string;
    responseStatus: number | null;
    responseBodyText: string;
    stream: boolean;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
    usage?: QueryTurnUsage | null;
    finishReason?: string | null;
  }): void {
    const logPayload = shouldLogFullLlmPayload();
    this.logger?.info(
      {
        requestId: input.requestId,
        model: this.config.model,
        baseUrl: this.config.baseUrl,
        requestUrl: input.requestUrl,
        stream: input.stream,
        sessionId: input.sessionId ?? null,
        purpose: input.purpose ?? null,
        responseStatus: input.responseStatus,
        responseBodyBytes: input.responseBodyText.length,
        finishReason: input.finishReason ?? null,
        usage: input.usage ?? null
      },
      "LLM response"
    );
    if (logPayload) {
      this.logger?.debug(
        {
          requestId: input.requestId,
          sessionId: input.sessionId ?? null,
          purpose: input.purpose ?? null,
          responseStatus: input.responseStatus,
          responseBodyText: input.responseBodyText
        },
        "LLM response payload"
      );
    }
  }

  private logMergedStreamResponse(input: {
    requestId: string;
    aggregation: StreamAggregation;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
  }): void {
    if (!shouldLogFullLlmPayload()) {
      return;
    }
    this.logger?.debug(
      {
        requestId: input.requestId,
        model: this.config.model,
        baseUrl: this.config.baseUrl,
        requestUrl: buildChatCompletionsUrl(this.config.baseUrl),
        stream: true,
        sessionId: input.sessionId ?? null,
        purpose: input.purpose ?? null,
        responseStatus: input.aggregation.transportResponseStatus,
        mergedResponse: {
          finishReason: input.aggregation.finishReason,
          assistantText: input.aggregation.assistantText || null,
          toolCalls: input.aggregation.toolCalls
            .filter((toolCall) => Boolean(toolCall.function.name))
            .map((toolCall) => ({
              id: toolCall.id,
              type: toolCall.type,
              function: {
                name: toolCall.function.name,
                arguments: toolCall.function.arguments
              }
            })),
          blocks: input.aggregation.blocks
        }
      },
      "LLM response merged"
    );
  }

  private looksLikeMalformedToolResponse(aggregation: StreamAggregation): boolean {
    const assistantText = aggregation.assistantText.trim();
    if (!assistantText) {
      return false;
    }

    const hasStructuredToolCall = aggregation.toolCalls.some((toolCall) =>
      Boolean(toolCall.function.name.trim())
    );
    if (hasStructuredToolCall) {
      return false;
    }

    return isSimulatedToolCallText(assistantText) || /^Calling\s+[A-Za-z][A-Za-z0-9_]*:/.test(assistantText);
  }

  private shouldInterruptForSimulatedToolCallText(aggregation: StreamAggregation): boolean {
    if (aggregation.toolCalls.some((toolCall) => Boolean(toolCall.function.name.trim()))) {
      return false;
    }

    return isSimulatedToolCallText(aggregation.assistantText);
  }

  private insertRetrySystemPrompt(messages: OpenAIChatMessage[]): OpenAIChatMessage[] {
    // 尾部追加重试提示（合并到末条 user 消息或新增尾部 user 消息），
    // 避免插入头部 system 区域击穿 Prefix Cache，同时兼容禁止中插 system 的网关。
    const appendedMessages = messages.map((msg) => msg);
    const reminder = `<system-reminder>\n${SIMULATED_TOOL_CALL_RETRY_PROMPT}\n</system-reminder>`;
    const lastMessage = appendedMessages[appendedMessages.length - 1];
    if (lastMessage && lastMessage.role === "user") {
      if (typeof lastMessage.content === "string") {
        appendedMessages[appendedMessages.length - 1] = {
          role: "user",
          content: lastMessage.content ? `${lastMessage.content}\n\n${reminder}` : reminder
        };
      } else {
        appendedMessages[appendedMessages.length - 1] = {
          role: "user",
          content: [...lastMessage.content, { type: "text", text: reminder }]
        };
      }
      return appendedMessages;
    }

    appendedMessages.push({
      role: "user",
      content: reminder
    });
    return appendedMessages;
  }

  private ensureToolCallSlot(
    toolCalls: AggregatedToolCall[],
    index: number
  ): AggregatedToolCall {
    const existing = toolCalls[index];
    if (existing) {
      return existing;
    }

    const created: AggregatedToolCall = {
      id: null,
      type: null,
      function: {
        name: "",
        arguments: ""
      }
    };
    toolCalls[index] = created;
    return created;
  }

  private ensureToolCallBlock(
    aggregation: StreamAggregation,
    toolCallIndex: number
  ): Extract<QueryTurnBlock, { type: "tool_call" }> {
    const existing = aggregation.blocks.find(
      (block) => block.type === "tool_call" && block.toolCallIndex === toolCallIndex
    );
    if (existing && existing.type === "tool_call") {
      return existing;
    }

    const created: Extract<QueryTurnBlock, { type: "tool_call" }> = {
      type: "tool_call",
      toolCallIndex,
      toolCallId: null,
      toolName: "",
      argumentsJson: ""
    };
    aggregation.blocks.push(created);
    return created;
  }

  private collectChunkEvents(
    aggregation: StreamAggregation,
    chunk: OpenAICompatibleChatCompletionChunk
  ): QueryTurnStreamEvent[] {
    const events: QueryTurnStreamEvent[] = [];
    if (chunk.usage && typeof chunk.usage.prompt_tokens === "number") {
      const cachedTokens =
        chunk.usage.prompt_tokens_details?.cached_tokens ??
        chunk.usage.prompt_cache_hit_tokens;
      const rawReasoning = chunk.usage.completion_tokens_details?.reasoning_tokens;
      const reasoningTokens =
        typeof rawReasoning === "number" && Number.isFinite(rawReasoning) && rawReasoning >= 0
          ? rawReasoning
          : undefined;
      aggregation.usage = {
        inputTokens: chunk.usage.prompt_tokens,
        outputTokens: chunk.usage.completion_tokens,
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(typeof cachedTokens === "number" ? { cacheReadInputTokens: cachedTokens } : {})
      };
    }
    const choice = chunk.choices?.[0];
    if (!choice) {
      return events;
    }

    if (choice.finish_reason) {
      aggregation.finishReason = choice.finish_reason;
    }

    const delta = choice.delta;
    if (!delta) {
      return events;
    }

    let mutatedBlocks = false;

    const rawDelta = delta as Record<string, unknown>;
    const reasoningDelta =
      typeof rawDelta.reasoning_content === "string"
        ? rawDelta.reasoning_content
        : typeof rawDelta.reasoning === "string"
          ? rawDelta.reasoning
          : undefined;

    if (reasoningDelta) {
      aggregation.thoughtText += reasoningDelta;
      const previousBlock = aggregation.blocks.at(-1);
      if (previousBlock?.type === "thinking") {
        previousBlock.thinking += reasoningDelta;
      } else {
        aggregation.blocks.push({
          type: "thinking",
          thinking: reasoningDelta
        });
      }
      mutatedBlocks = true;
      events.push({
        type: "thought_delta",
        thoughtDelta: reasoningDelta
      });
    }

    if (delta.content) {
      aggregation.assistantText += delta.content;
      const previousBlock = aggregation.blocks.at(-1);
      if (previousBlock?.type === "text") {
        previousBlock.text += delta.content;
      } else {
        aggregation.blocks.push({
          type: "text",
          text: delta.content
        });
      }
      mutatedBlocks = true;
      events.push({
        type: "text_delta",
        textDelta: delta.content
      });
    }

    for (const toolCallDelta of delta.tool_calls ?? []) {
      const toolCallIndex = toolCallDelta.index ?? 0;
      const toolCall = this.ensureToolCallSlot(aggregation.toolCalls, toolCallIndex);
      const toolCallBlock = this.ensureToolCallBlock(aggregation, toolCallIndex);

      if (toolCallDelta.id) {
        toolCall.id = toolCallDelta.id;
        toolCallBlock.toolCallId = toolCallDelta.id;
      }
      if (toolCallDelta.type) {
        toolCall.type = toolCallDelta.type;
      }
      if (toolCallDelta.function?.name) {
        const nameChunk = toolCallDelta.function.name;
        // 部分兼容网关会在后续 chunk 重复下发完整函数名，防止拼成 ReadRead
        if (toolCall.function.name !== nameChunk) {
          toolCall.function.name += nameChunk;
          toolCallBlock.toolName += nameChunk;
        }
      }
      if (toolCallDelta.function?.arguments) {
        toolCall.function.arguments += toolCallDelta.function.arguments;
        toolCallBlock.argumentsJson += toolCallDelta.function.arguments;
      }
      mutatedBlocks = true;

      events.push({
        type: "tool_call_delta",
        toolCallIndex,
        toolCallId: toolCall.id,
        toolName: toolCall.function.name || null,
        argumentsDelta: toolCallDelta.function?.arguments ?? ""
      });
    }

    if (mutatedBlocks) {
      events.push({
        type: "block_snapshot",
        blocks: aggregation.blocks.map((block) => ({ ...block }))
      });
    }

    return events;
  }

  private static readonly endpointsWithoutStreamOptions = new Set<string>();
  private static readonly modelOutputTokenCaps = new Map<string, number>();
  private static readonly MAX_CACHED_OUTPUT_CAPS = 256;

  private static isContextLengthErrorText(errorText: string): boolean {
    return /context[_ ]length|context[_ ]window|maximum context|too many tokens|prompt.*too long|input.*too long|exceeds.*context/i.test(
      errorText
    );
  }

  private static resolveFallbackOutputTokenCap(
    errorText: string,
    currentLimit: number
  ): number | null {
    if (currentLimit <= 8_192) {
      return null;
    }
    const rangeMatch = /range of \[1,\s*(\d+)\]/i.exec(errorText);
    if (rangeMatch) {
      const parsedCap = Number.parseInt(rangeMatch[1], 10);
      if (Number.isFinite(parsedCap) && parsedCap >= 8_192 && parsedCap < currentLimit) {
        return parsedCap;
      }
    }
    // 阶梯式降级：先尝试 16384，再回退到 8192，避免 32768 被拒时把支持 16384 的模型一刀切锁死到 8192
    if (currentLimit > 16_384) {
      return 16_384;
    }
    return 8_192;
  }

  private static clampPayloadOutputTokens(
    payload: ChatCompletionRequestPayload,
    cap: number
  ): ChatCompletionRequestPayload {
    return {
      ...payload,
      ...(payload.max_tokens !== undefined && payload.max_tokens > cap ? { max_tokens: cap } : {}),
      ...(payload.max_completion_tokens !== undefined && payload.max_completion_tokens > cap
        ? { max_completion_tokens: cap }
        : {})
    };
  }

  private static rememberModelOutputCap(cacheKey: string, cap: number): void {
    const existing = OpenAICompatibleAgentTurnProvider.modelOutputTokenCaps.get(cacheKey);
    const nextCap = existing !== undefined ? Math.min(existing, cap) : cap;
    if (
      !OpenAICompatibleAgentTurnProvider.modelOutputTokenCaps.has(cacheKey) &&
      OpenAICompatibleAgentTurnProvider.modelOutputTokenCaps.size >=
        OpenAICompatibleAgentTurnProvider.MAX_CACHED_OUTPUT_CAPS
    ) {
      const oldestKey = OpenAICompatibleAgentTurnProvider.modelOutputTokenCaps.keys().next().value;
      if (oldestKey !== undefined) {
        OpenAICompatibleAgentTurnProvider.modelOutputTokenCaps.delete(oldestKey);
      }
    }
    OpenAICompatibleAgentTurnProvider.modelOutputTokenCaps.set(cacheKey, nextCap);
  }

  private async *streamChatCompletion(
    payload: ChatCompletionRequestPayload,
    aggregation: StreamAggregation,
    logContext: ProviderLogContext = {}
  ): AsyncGenerator<QueryTurnStreamEvent, StreamAggregation, void> {
    const requestId = randomUUID();
    const idleTimeout = this.createStreamIdleTimeoutController();
    const signal = logContext.signal
      ? AbortSignal.any([idleTimeout.signal, logContext.signal])
      : idleTimeout.signal;
    const requestUrl = buildChatCompletionsUrl(this.config.baseUrl);
    const capCacheKey = `${requestUrl}::${payload.model}`;
    const cachedOutputCap = OpenAICompatibleAgentTurnProvider.modelOutputTokenCaps.get(capCacheKey);
    const effectivePayload: ChatCompletionRequestPayload =
      cachedOutputCap !== undefined
        ? OpenAICompatibleAgentTurnProvider.clampPayloadOutputTokens(payload, cachedOutputCap)
        : payload;
    const includeStreamOptions = !OpenAICompatibleAgentTurnProvider.endpointsWithoutStreamOptions.has(requestUrl);
    const buildBody = (
      currentPayload: ChatCompletionRequestPayload,
      withStreamOptions: boolean
    ) =>
      JSON.stringify({
        ...currentPayload,
        stream: true,
        ...(withStreamOptions ? { stream_options: { include_usage: true } } : {})
      });
    let currentPayload = effectivePayload;
    let currentWithStreamOptions = includeStreamOptions;
    let requestBodyJson = buildBody(currentPayload, currentWithStreamOptions);
    aggregation.transportRequestBodyJson = requestBodyJson;
    this.logTransportRequest({
      requestId,
      requestUrl,
      requestBodyJson,
      stream: true,
      sessionId: logContext.sessionId,
      purpose: logContext.purpose
    });
    let response: Response;
    try {
      const postRequest = (body: string) =>
        fetch(requestUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.config.apiKey}`
          },
          body,
          signal
        });
      response = await postRequest(requestBodyJson);
      for (let fallbackAttempt = 0; !response.ok && response.status === 400 && fallbackAttempt < 3; fallbackAttempt += 1) {
        const errorText = await response.text();
        if (currentWithStreamOptions && /stream_options|include_usage|unknown|unrecognized/i.test(errorText)) {
          OpenAICompatibleAgentTurnProvider.endpointsWithoutStreamOptions.add(requestUrl);
          currentWithStreamOptions = false;
          requestBodyJson = buildBody(currentPayload, currentWithStreamOptions);
          aggregation.transportRequestBodyJson = requestBodyJson;
          this.logger?.info(
            { requestId, requestUrl, model: currentPayload.model, fallbackAttempt: fallbackAttempt + 1 },
            "Retrying OpenAI-compatible stream without stream_options after 400"
          );
          this.logTransportRequest({
            requestId,
            requestUrl,
            requestBodyJson,
            stream: true,
            sessionId: logContext.sessionId,
            purpose: logContext.purpose
          });
          response = await postRequest(requestBodyJson);
          continue;
        }
        const currentOutputLimit = Math.max(
          currentPayload.max_tokens ?? 0,
          currentPayload.max_completion_tokens ?? 0
        );
        const fallbackCap =
          currentOutputLimit > 8_192 &&
          !OpenAICompatibleAgentTurnProvider.isContextLengthErrorText(errorText) &&
          /max_tokens|max_completion_tokens|output.*token|range of \[1,/i.test(errorText)
            ? OpenAICompatibleAgentTurnProvider.resolveFallbackOutputTokenCap(errorText, currentOutputLimit)
            : null;
        if (fallbackCap !== null) {
          OpenAICompatibleAgentTurnProvider.rememberModelOutputCap(capCacheKey, fallbackCap);
          currentPayload = OpenAICompatibleAgentTurnProvider.clampPayloadOutputTokens(
            currentPayload,
            fallbackCap
          );
          requestBodyJson = buildBody(currentPayload, currentWithStreamOptions);
          aggregation.transportRequestBodyJson = requestBodyJson;
          this.logger?.info(
            {
              requestId,
              requestUrl,
              model: currentPayload.model,
              previousOutputLimit: currentOutputLimit,
              fallbackOutputCap: fallbackCap,
              fallbackAttempt: fallbackAttempt + 1
            },
            "Retrying OpenAI-compatible stream with lowered output token cap after 400"
          );
          this.logTransportRequest({
            requestId,
            requestUrl,
            requestBodyJson,
            stream: true,
            sessionId: logContext.sessionId,
            purpose: logContext.purpose
          });
          response = await postRequest(requestBodyJson);
          continue;
        }

        aggregation.transportResponseStatus = response.status;
        aggregation.transportResponseBodyText = errorText;
        this.logTransportResponse({
          requestId,
          requestUrl,
          responseStatus: response.status,
          responseBodyText: errorText,
          stream: true,
          sessionId: logContext.sessionId,
          purpose: logContext.purpose
        });
        let parsed: OpenAICompatibleChatCompletionResponse | null = null;
        try {
          parsed = JSON.parse(errorText) as OpenAICompatibleChatCompletionResponse;
        } catch {
          parsed = null;
        }
        throw createModelRequestError({
          statusCode: response.status,
          errorCode: parsed?.error?.code ?? parsed?.error?.type ?? null,
          message: parsed?.error?.message || `Model request failed with status ${response.status}.`
        });
      }
    } catch (error) {
      idleTimeout.dispose();
      this.rethrowStreamAbortReason(signal, error);
    }
    aggregation.transportResponseStatus = response.status;

    if (!response.ok) {
      const bodyText = await response.text();
      aggregation.transportResponseBodyText = bodyText;
      this.logTransportResponse({
        requestId,
        requestUrl,
        responseStatus: response.status,
        responseBodyText: bodyText,
        stream: true,
        sessionId: logContext.sessionId,
        purpose: logContext.purpose
      });
      let parsed: OpenAICompatibleChatCompletionResponse | null = null;
      try {
        parsed = JSON.parse(bodyText) as OpenAICompatibleChatCompletionResponse;
      } catch {
        parsed = null;
      }

      throw createModelRequestError({
        statusCode: response.status,
        errorCode: parsed?.error?.code ?? parsed?.error?.type ?? null,
        message: parsed?.error?.message || `Model request failed with status ${response.status}.`
      });
    }

    if (!response.body) {
      const fallbackAggregation = await this.createAggregationFromNonStream(currentPayload, logContext);
      for (const block of fallbackAggregation.blocks) {
        aggregation.blocks.push({ ...block });
      }
      aggregation.thoughtText = fallbackAggregation.thoughtText;
      aggregation.assistantText = fallbackAggregation.assistantText;
      aggregation.finishReason = fallbackAggregation.finishReason;
      aggregation.toolCalls = fallbackAggregation.toolCalls.map((toolCall) => ({
        id: toolCall.id,
        type: toolCall.type,
        function: {
          name: toolCall.function.name,
          arguments: toolCall.function.arguments
        }
      }));
      if (aggregation.blocks.length > 0) {
        yield {
          type: "block_snapshot",
          blocks: aggregation.blocks.map((block) => ({ ...block }))
        };
      }
      yield {
        type: "completed",
        finishReason: aggregation.finishReason
      };
      return aggregation;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let receivedDone = false;
    let streamFinished = false;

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
          this.appendTransportResponseText(aggregation, decoder.decode());
          break;
        }

        idleTimeout.refresh();
        const chunkText = decoder.decode(value, { stream: true });
        this.appendTransportResponseText(aggregation, chunkText);
        buffer += chunkText;

        while (true) {
          const lineBreakIndex = buffer.indexOf("\n");
          if (lineBreakIndex === -1) {
            break;
          }

          const rawLine = buffer.slice(0, lineBreakIndex);
          buffer = buffer.slice(lineBreakIndex + 1);
          const line = rawLine.trim();

          if (!line || !line.startsWith("data:")) {
            continue;
          }

          const data = line.slice(5).trim();
          if (!data) {
            continue;
          }
          if (data === "[DONE]") {
            receivedDone = true;
            streamFinished = true;
            yield {
              type: "completed",
              finishReason: aggregation.finishReason
            };
            return aggregation;
          }

          let parsedChunk: OpenAICompatibleChatCompletionChunk;
          try {
            parsedChunk = JSON.parse(data) as OpenAICompatibleChatCompletionChunk;
          } catch {
            continue;
          }

          if (parsedChunk.error?.message) {
            throw createModelRequestError({
              errorCode: parsedChunk.error.code ?? parsedChunk.error.type ?? null,
              message: parsedChunk.error.message
            });
          }

          const events = this.collectChunkEvents(aggregation, parsedChunk);
          if (this.shouldInterruptForSimulatedToolCallText(aggregation)) {
            aggregation.interruptedForSimulatedToolCallText = true;
            return aggregation;
          }
          for (const event of events) {
            yield event;
          }
        }
      }

      const trailing = buffer.trim();
      if (trailing.startsWith("data:")) {
        const data = trailing.slice(5).trim();
        if (data === "[DONE]") {
          receivedDone = true;
        } else if (data) {
          let parsedChunk: OpenAICompatibleChatCompletionChunk | null = null;
          try {
            parsedChunk = JSON.parse(data) as OpenAICompatibleChatCompletionChunk;
          } catch (error) {
            this.logger?.warn({ err: error, data }, "Failed to parse trailing SSE chunk");
          }
          if (parsedChunk) {
            if (parsedChunk.error?.message) {
              throw createModelRequestError({
                errorCode: parsedChunk.error.code ?? parsedChunk.error.type ?? null,
                message: parsedChunk.error.message
              });
            }
            const events = this.collectChunkEvents(aggregation, parsedChunk);
            if (this.shouldInterruptForSimulatedToolCallText(aggregation)) {
              aggregation.interruptedForSimulatedToolCallText = true;
              return aggregation;
            }
            for (const event of events) {
              yield event;
            }
          }
        }
      }

      if (!receivedDone && aggregation.finishReason === null && !signal.aborted) {
        throw createModelRequestError({
          statusCode: 502,
          errorCode: "stream_truncated",
          message: "OpenAI-compatible stream ended unexpectedly before [DONE] or finish_reason."
        });
      }

      streamFinished = true;
      yield {
        type: "completed",
        finishReason: aggregation.finishReason
      };
      return aggregation;
    } finally {
      idleTimeout.dispose();
      if (!streamFinished) {
        try {
          await reader.cancel();
        } catch {
          // Ignore reader cancellation errors during early turn truncation.
        }
      }
      this.logTransportResponse({
        requestId,
        requestUrl,
        responseStatus: aggregation.transportResponseStatus,
        responseBodyText: aggregation.transportResponseBodyText,
        stream: true,
        sessionId: logContext.sessionId,
        purpose: logContext.purpose,
        usage: aggregation.usage,
        finishReason: aggregation.finishReason
      });
      this.logMergedStreamResponse({
        requestId,
        aggregation,
        sessionId: logContext.sessionId,
        purpose: logContext.purpose
      });
    }
  }

  private async createAggregationFromNonStream(
    payload: ChatCompletionRequestPayload,
    logContext: ProviderLogContext = {}
  ): Promise<StreamAggregation> {
    const completion = await this.createChatCompletion({
      ...payload,
      stream: false
    }, logContext);
    const aggregation = this.createEmptyAggregation();
    aggregation.transportRequestBodyJson = completion.requestBodyJson;
    aggregation.transportResponseStatus = completion.status;
    aggregation.transportResponseBodyText = completion.bodyText;
    const firstChoice = completion.parsed.choices?.[0];

    const nonStreamReasoning =
      typeof firstChoice?.message?.reasoning_content === "string"
        ? firstChoice.message.reasoning_content
        : typeof firstChoice?.message?.reasoning === "string"
          ? firstChoice.message.reasoning
          : "";
    aggregation.thoughtText = nonStreamReasoning;
    aggregation.assistantText = firstChoice?.message?.content ?? "";
    aggregation.finishReason = firstChoice?.finish_reason ?? null;
    if (completion.parsed.usage && typeof completion.parsed.usage.prompt_tokens === "number") {
      const cachedTokens =
        completion.parsed.usage.prompt_tokens_details?.cached_tokens ??
        completion.parsed.usage.prompt_cache_hit_tokens;
      const rawReasoning = completion.parsed.usage.completion_tokens_details?.reasoning_tokens;
      const reasoningTokens =
        typeof rawReasoning === "number" && Number.isFinite(rawReasoning) && rawReasoning >= 0
          ? rawReasoning
          : undefined;
      aggregation.usage = {
        inputTokens: completion.parsed.usage.prompt_tokens,
        outputTokens: completion.parsed.usage.completion_tokens,
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(typeof cachedTokens === "number" ? { cacheReadInputTokens: cachedTokens } : {})
      };
    }
    if (aggregation.thoughtText) {
      aggregation.blocks.push({
        type: "thinking",
        thinking: aggregation.thoughtText
      });
    }
    if (aggregation.assistantText) {
      aggregation.blocks.push({
        type: "text",
        text: aggregation.assistantText
      });
    }

    for (const [toolCallIndex, toolCall] of (firstChoice?.message?.tool_calls ?? []).entries()) {
      aggregation.toolCalls.push({
        id: toolCall.id ?? null,
        type: toolCall.type ?? null,
        function: {
          name: toolCall.function?.name ?? "",
          arguments: toolCall.function?.arguments ?? ""
        }
      });
      aggregation.blocks.push({
        type: "tool_call",
        toolCallIndex,
        toolCallId: toolCall.id ?? null,
        toolName: toolCall.function?.name ?? "",
        argumentsJson: toolCall.function?.arguments ?? ""
      });
    }

    return aggregation;
  }

  private buildDecision(
    input: QueryTurnProviderRequest,
    requestTraceBase: {
      provider: "openai-compatible";
      model: string;
      baseUrl: string;
      modelId?: string | null;
      thinkingEffort?: ThinkingEffort | null;
      workspaceRoot: string;
      iterationNo: number;
      systemPrompt: string;
      availableToolNames: string[];
      toolDefinitionsJson: string;
      transcriptDebugText: string;
      transcriptMessageCount: number;
      transcriptMessages: QueryProtocolMessage[];
      compacted: boolean;
    },
    aggregation: StreamAggregation
  ): QueryTurnDecision {
    const toolCalls = aggregation.toolCalls
      .filter((toolCall) => Boolean(toolCall.function.name))
      .map((toolCall) => ({
        id: toolCall.id,
        name: toolCall.function.name,
        argumentsJson: toolCall.function.arguments
      }));
    const malformedToolResponse = this.looksLikeMalformedToolResponse(aggregation);
    if (malformedToolResponse) {
      this.logger?.warn(
        {
          model: this.config.model,
          baseUrl: this.config.baseUrl,
          finishReason: aggregation.finishReason,
          transportRequestBodyJson: aggregation.transportRequestBodyJson,
          transportResponseStatus: aggregation.transportResponseStatus,
          transportResponseBodyText: aggregation.transportResponseBodyText
        },
        "Model returned tool-like text without structured tool_calls"
      );
    }
    const trace: QueryTurnTrace = {
      request: {
        ...requestTraceBase,
        ...(malformedToolResponse && aggregation.transportRequestBodyJson
          ? {
              transportRequestBodyJson: aggregation.transportRequestBodyJson
            }
          : {})
      },
      response: {
        finishReason: aggregation.finishReason,
        assistantText: aggregation.assistantText || null,
        thought: aggregation.thoughtText || null,
        selectedToolName: aggregation.toolCalls[0]?.function.name || null,
        selectedArgumentsJson: aggregation.toolCalls[0]?.function.arguments || null,
        toolCalls,
        blocks: aggregation.blocks,
        usage: aggregation.usage,
        streamed: true,
        ...(malformedToolResponse
          ? {
              transportResponseStatus: aggregation.transportResponseStatus,
              transportResponseBodyText: aggregation.transportResponseBodyText
            }
          : {})
      }
    };

    return buildQueryTurnDecisionFromToolCalls({
      workspaceRoot: input.workspaceRoot,
      accessPermission: input.accessPermission,
      allowedRoots: input.allowedRoots,
      sessionDataDir: input.sessionDataDir,
      sessionOutputDir: input.sessionOutputDir,
      sessionScratchDir: input.sessionScratchDir,
      toolCalls: aggregation.toolCalls,
      assistantText: aggregation.assistantText || null,
      thought: aggregation.thoughtText || null,
      finishReason: aggregation.finishReason,
      turnLabel: this.label,
      trace,
      blocks: aggregation.blocks,
      usage: aggregation.usage
    });
  }

  async *streamTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    const requestTraceBase = {
      provider: "openai-compatible",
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
      compacted: input.prompt.compacted
    } as const;

    const openAiMessages = toOpenAIMessages(input.prompt.queryMessages);
    const payload = applyOpenAICompatibleThinkingPayload(
      {
        model: this.config.model,
        temperature: MODEL_TEMPERATURE,
        tool_choice: "auto",
        max_tokens: this.config.maxOutputTokens ?? 8_192,
        messages: openAiMessages,
        tools: input.prompt.tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.input_schema
          }
        }))
      },
      this.config
    );
    let payloadForAttempt = payload;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const aggregation = this.createEmptyAggregation();
      for await (const event of this.streamChatCompletion(payloadForAttempt, aggregation, {
        sessionId: input.sessionId ?? null,
        signal: input.signal
      })) {
        yield {
          type: "stream_event",
          event
        };
      }

      if (aggregation.interruptedForSimulatedToolCallText) {
        this.logger?.warn(
          {
            model: this.config.model,
            baseUrl: this.config.baseUrl,
            sessionId: input.sessionId ?? null,
            attempt: attempt + 1,
            transportRequestBodyJson: aggregation.transportRequestBodyJson,
            transportResponseStatus: aggregation.transportResponseStatus,
            transportResponseBodyText: aggregation.transportResponseBodyText
          },
          "Detected simulated tool call text without structured tool_calls"
        );

        if (attempt === 0) {
          payloadForAttempt = {
            ...payload,
            messages: this.insertRetrySystemPrompt(openAiMessages)
          };
          continue;
        }
      }

      if (aggregation.interruptedForToolCall && aggregation.completedToolCallIndex !== null) {
        yield {
          type: "tool_call_completed",
          toolCallIndex: aggregation.completedToolCallIndex,
          decision: this.buildDecision(input, requestTraceBase, aggregation)
        };
        return;
      }

      yield {
        type: "decision",
        decision: this.buildDecision(input, requestTraceBase, aggregation)
      };
      return;
    }
  }

  async runTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision> {
    let finalDecision: QueryTurnDecision | null = null;

    for await (const event of this.streamTurn(input)) {
      if (event.type === "decision" || event.type === "tool_call_completed") {
        finalDecision = event.decision;
      }
    }

    if (!finalDecision) {
      throw new Error("Provider stream ended without a final turn decision.");
    }

    return finalDecision;
  }
}
