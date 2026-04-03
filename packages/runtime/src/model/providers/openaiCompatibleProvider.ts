import type { ToolName } from "@paopao/shared";
import type {
  QueryTurnDecision,
  QueryTurnProvider,
  QueryTurnProviderRequest,
  QueryTurnStreamEvent,
  QueryTurnTrace
} from "../types.ts";
import { createToolPlanFromInput, getToolByName } from "../../tooling/registry.ts";
import type { QueryProtocolMessage } from "../../planning/prompt.ts";

export type OpenAICompatibleAgentTurnConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
};

type OpenAICompatibleChatCompletionResponse = {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      role?: string;
      content?: string | null;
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
  error?: {
    message?: string;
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
  error?: {
    message?: string;
  };
};

type ChatCompletionRequestPayload = {
  model: string;
  temperature: number;
  messages: QueryProtocolMessage[];
  stream?: boolean;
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

type AggregatedToolCall = {
  id: string | null;
  type: string | null;
  function: {
    name: string;
    arguments: string;
  };
};

type StreamAggregation = {
  assistantText: string;
  finishReason: string | null;
  toolCalls: AggregatedToolCall[];
};

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export function readOpenAICompatibleAgentTurnConfig(
  overrides: Partial<OpenAICompatibleAgentTurnConfig> = {}
): OpenAICompatibleAgentTurnConfig | null {
  const baseUrl = overrides.baseUrl ?? process.env.PAOPAO_LLM_BASE_URL ?? "";
  const apiKey = overrides.apiKey ?? process.env.PAOPAO_LLM_API_KEY ?? "";
  const model = overrides.model ?? process.env.PAOPAO_LLM_MODEL ?? "";
  const timeoutValue =
    overrides.timeoutMs ?? Number.parseInt(process.env.PAOPAO_LLM_TIMEOUT_MS ?? "30000", 10);

  if (!baseUrl || !apiKey || !model) {
    return null;
  }

  return {
    baseUrl: trimTrailingSlash(baseUrl),
    apiKey,
    model,
    timeoutMs: Number.isFinite(timeoutValue) ? timeoutValue : 30_000
  };
}

export class OpenAICompatibleAgentTurnProvider implements QueryTurnProvider {
  private readonly config: OpenAICompatibleAgentTurnConfig;

  constructor(config: OpenAICompatibleAgentTurnConfig) {
    this.config = config;
  }

  get label(): string {
    return `LLM query turn (${this.config.model})`;
  }

  private async createChatCompletion(
    payload: ChatCompletionRequestPayload
  ): Promise<OpenAICompatibleChatCompletionResponse> {
    const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.apiKey}`
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.config.timeoutMs)
    });

    const bodyText = await response.text();
    let parsed: OpenAICompatibleChatCompletionResponse;

    try {
      parsed = JSON.parse(bodyText) as OpenAICompatibleChatCompletionResponse;
    } catch {
      throw new Error(`Model returned non-JSON response: ${bodyText.slice(0, 500)}`);
    }

    if (!response.ok) {
      throw new Error(parsed.error?.message || `Model request failed with status ${response.status}.`);
    }

    return parsed;
  }

  private createEmptyAggregation(): StreamAggregation {
    return {
      assistantText: "",
      finishReason: null,
      toolCalls: []
    };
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

  private emitStreamEvent(
    input: QueryTurnProviderRequest,
    event: QueryTurnStreamEvent
  ): void {
    input.onStreamEvent?.(event);
  }

  private applyChunkToAggregation(
    aggregation: StreamAggregation,
    chunk: OpenAICompatibleChatCompletionChunk,
    input: QueryTurnProviderRequest
  ): void {
    const choice = chunk.choices?.[0];
    if (!choice) {
      return;
    }

    if (choice.finish_reason) {
      aggregation.finishReason = choice.finish_reason;
    }

    const delta = choice.delta;
    if (!delta) {
      return;
    }

    if (delta.content) {
      aggregation.assistantText += delta.content;
      this.emitStreamEvent(input, {
        type: "text_delta",
        textDelta: delta.content
      });
    }

    for (const toolCallDelta of delta.tool_calls ?? []) {
      const toolCallIndex = toolCallDelta.index ?? 0;
      const toolCall = this.ensureToolCallSlot(aggregation.toolCalls, toolCallIndex);

      if (toolCallDelta.id) {
        toolCall.id = toolCallDelta.id;
      }
      if (toolCallDelta.type) {
        toolCall.type = toolCallDelta.type;
      }
      if (toolCallDelta.function?.name) {
        toolCall.function.name += toolCallDelta.function.name;
      }
      if (toolCallDelta.function?.arguments) {
        toolCall.function.arguments += toolCallDelta.function.arguments;
      }

      this.emitStreamEvent(input, {
        type: "tool_call_delta",
        toolCallIndex,
        toolCallId: toolCall.id,
        toolName: toolCall.function.name || null,
        argumentsDelta: toolCallDelta.function?.arguments ?? ""
      });
    }
  }

  private async createStreamingChatCompletion(
    payload: ChatCompletionRequestPayload,
    input: QueryTurnProviderRequest
  ): Promise<StreamAggregation> {
    const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.apiKey}`
      },
      body: JSON.stringify({
        ...payload,
        stream: true
      }),
      signal: AbortSignal.timeout(this.config.timeoutMs)
    });

    if (!response.ok) {
      const bodyText = await response.text();
      let parsed: OpenAICompatibleChatCompletionResponse | null = null;
      try {
        parsed = JSON.parse(bodyText) as OpenAICompatibleChatCompletionResponse;
      } catch {
        parsed = null;
      }

      throw new Error(
        parsed?.error?.message || `Model request failed with status ${response.status}.`
      );
    }

    if (!response.body) {
      return this.createAggregationFromNonStream(payload);
    }

    const aggregation = this.createEmptyAggregation();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });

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
          this.emitStreamEvent(input, {
            type: "completed",
            finishReason: aggregation.finishReason
          });
          return aggregation;
        }

        let parsedChunk: OpenAICompatibleChatCompletionChunk;
        try {
          parsedChunk = JSON.parse(data) as OpenAICompatibleChatCompletionChunk;
        } catch {
          continue;
        }

        if (parsedChunk.error?.message) {
          throw new Error(parsedChunk.error.message);
        }

        this.applyChunkToAggregation(aggregation, parsedChunk, input);
      }
    }

    const trailing = buffer.trim();
    if (trailing.startsWith("data:")) {
      const data = trailing.slice(5).trim();
      if (data && data !== "[DONE]") {
        const parsedChunk = JSON.parse(data) as OpenAICompatibleChatCompletionChunk;
        if (parsedChunk.error?.message) {
          throw new Error(parsedChunk.error.message);
        }
        this.applyChunkToAggregation(aggregation, parsedChunk, input);
      }
    }

    this.emitStreamEvent(input, {
      type: "completed",
      finishReason: aggregation.finishReason
    });
    return aggregation;
  }

  private async createAggregationFromNonStream(
    payload: ChatCompletionRequestPayload
  ): Promise<StreamAggregation> {
    const completion = await this.createChatCompletion({
      ...payload,
      stream: false
    });
    const aggregation = this.createEmptyAggregation();
    const firstChoice = completion.choices?.[0];

    aggregation.assistantText = firstChoice?.message?.content ?? "";
    aggregation.finishReason = firstChoice?.finish_reason ?? null;

    for (const toolCall of firstChoice?.message?.tool_calls ?? []) {
      aggregation.toolCalls.push({
        id: toolCall.id ?? null,
        type: toolCall.type ?? null,
        function: {
          name: toolCall.function?.name ?? "",
          arguments: toolCall.function?.arguments ?? ""
        }
      });
    }

    return aggregation;
  }

  async runTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision> {
    const requestTraceBase = {
      provider: "openai-compatible",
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
      compacted: input.prompt.compacted
    } as const;

    const payload: ChatCompletionRequestPayload = {
      model: this.config.model,
      temperature: 0,
      parallel_tool_calls: false,
      tool_choice: "auto",
      messages: input.prompt.queryMessages,
      tools: input.prompt.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.input_schema
        }
      }))
    };

    const streamed = await this.createStreamingChatCompletion(payload, input);
    const firstToolCall = streamed.toolCalls[0];
    const trace: QueryTurnTrace = {
      request: { ...requestTraceBase },
      response: {
        finishReason: streamed.finishReason,
        assistantText: streamed.assistantText || null,
        selectedToolName: firstToolCall?.function.name || null,
        selectedArgumentsJson: firstToolCall?.function.arguments || null,
        streamed: true
      }
    };

    if (!firstToolCall?.function.name) {
      return {
        plan: null,
        turnLabel: this.label,
        finishReason: streamed.finishReason,
        assistantText: streamed.assistantText || null,
        toolCallId: null,
        trace
      };
    }

    const toolName = firstToolCall.function.name as ToolName;
    getToolByName(toolName);

    let parsedArguments: Record<string, unknown> = {};
    if (firstToolCall.function.arguments.trim()) {
      try {
        parsedArguments = JSON.parse(firstToolCall.function.arguments) as Record<string, unknown>;
      } catch (error) {
        throw new Error(
          `Assistant turn returned invalid JSON arguments for ${toolName}: ${
            error instanceof Error ? error.message : "unknown error"
          }`
        );
      }
    }

    return {
      plan: createToolPlanFromInput(toolName, parsedArguments, {
        workspaceRoot: input.workspaceRoot
      }),
      turnLabel: this.label,
      finishReason: streamed.finishReason,
      assistantText: streamed.assistantText || null,
      toolCallId: firstToolCall.id,
      trace
    };
  }
}
