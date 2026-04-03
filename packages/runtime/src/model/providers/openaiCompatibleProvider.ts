import type { ToolName } from "@paopao/shared";
import type {
  AgentTurnProvider,
  AgentTurnDecision,
  AgentTurnProviderRequest,
  AgentTurnTrace,
  SummaryDecision,
  SummaryProvider,
  SummaryProviderRequest,
  SummaryTrace
} from "../types.ts";
import { createToolPlanFromInput, getToolByName } from "../../tooling/registry.ts";
import type { HarnessTranscriptMessage } from "../../planning/prompt.ts";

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

type ChatCompletionRequestPayload = {
  model: string;
  temperature: number;
  messages: HarnessTranscriptMessage[];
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

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export function readOpenAICompatibleAgentTurnConfig(
  overrides: Partial<OpenAICompatibleAgentTurnConfig> = {}
): OpenAICompatibleAgentTurnConfig | null {
  const baseUrl = overrides.baseUrl ?? process.env.PAOPAO_LLM_BASE_URL ?? "";
  const apiKey = overrides.apiKey ?? process.env.PAOPAO_LLM_API_KEY ?? "";
  const model = overrides.model ?? process.env.PAOPAO_LLM_MODEL ?? "";
  const timeoutValue = overrides.timeoutMs ?? Number.parseInt(process.env.PAOPAO_LLM_TIMEOUT_MS ?? "30000", 10);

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

export class OpenAICompatibleAgentTurnProvider implements AgentTurnProvider, SummaryProvider {
  private readonly config: OpenAICompatibleAgentTurnConfig;

  constructor(config: OpenAICompatibleAgentTurnConfig) {
    this.config = config;
  }

  get label(): string {
    return `LLM assistant turn (${this.config.model})`;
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

  async runTurn(input: AgentTurnProviderRequest): Promise<AgentTurnDecision> {
    const requestTraceBase = {
      provider: "openai-compatible",
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      workspaceRoot: input.workspaceRoot,
      iterationNo: input.promptPackage.iterationNo,
      systemPrompt: input.promptPackage.systemPrompt,
      userPrompt: input.promptPackage.userPrompt,
      availableToolNames: input.promptPackage.availableToolNames,
      toolDefinitionsJson: input.promptPackage.toolDefinitionsJson,
      transcriptDebugText: input.promptPackage.transcriptDebugText,
      transcriptMessageCount: input.promptPackage.transcriptMessages.length,
      transcriptMessages: input.promptPackage.transcriptMessages
    } as const;

    const payload = await this.createChatCompletion({
      model: this.config.model,
      temperature: 0,
      parallel_tool_calls: false,
      tool_choice: "auto",
      messages: [
        ...input.promptPackage.transcriptMessages,
        {
          role: "user",
          content: [
            `Assistant turn iteration: ${input.promptPackage.iterationNo}`,
            "Decide the next best action. If the current information is already sufficient to answer the user, return no tool call and answer directly."
          ].join("\n")
        }
      ],
      tools: input.promptPackage.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.input_schema
        }
      }))
    });

    const firstChoice = payload.choices?.[0];
    const firstToolCall = firstChoice?.message?.tool_calls?.[0];
    const trace: AgentTurnTrace = {
      request: { ...requestTraceBase },
      response: {
        finishReason: firstChoice?.finish_reason ?? null,
        assistantText: firstChoice?.message?.content ?? null,
        selectedToolName: firstToolCall?.function?.name ?? null,
        selectedArgumentsJson: firstToolCall?.function?.arguments ?? null
      }
    };

    if (!firstToolCall?.function?.name) {
      return {
        plan: null,
        turnLabel: this.label,
        finishReason: firstChoice?.finish_reason ?? null,
        assistantText: firstChoice?.message?.content ?? null,
        toolCallId: null,
        trace
      };
    }

    const toolName = firstToolCall.function.name as ToolName;
    getToolByName(toolName);

    let parsedArguments: Record<string, unknown> = {};
    if (firstToolCall.function.arguments?.trim()) {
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
      finishReason: firstChoice?.finish_reason ?? null,
      assistantText: firstChoice?.message?.content ?? null,
      toolCallId: firstToolCall.id ?? null,
      trace
    };
  }

  async summarize(input: SummaryProviderRequest): Promise<SummaryDecision> {
    const traceRequest = {
      provider: "openai-compatible",
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      systemPrompt: input.promptPackage.systemPrompt,
      userPrompt: input.promptPackage.userPrompt,
      toolRunsText: input.promptPackage.toolRunsText
    } as const;

    const payload = await this.createChatCompletion({
      model: this.config.model,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content: input.promptPackage.systemPrompt
        },
        {
          role: "user",
          content: [
            `User request: ${input.promptPackage.userPrompt}`,
            "Completed tool runs:",
            input.promptPackage.toolRunsText,
            "Structured tool result JSON:",
            input.promptPackage.toolRunsJson
          ]
            .filter(Boolean)
            .join("\n\n")
        }
      ]
    });

    const firstChoice = payload.choices?.[0];
    const summaryText = firstChoice?.message?.content?.trim();

    if (!summaryText) {
      throw new Error("Summary model returned empty content.");
    }

    const trace: SummaryTrace = {
      request: { ...traceRequest },
      response: {
        finishReason: firstChoice?.finish_reason ?? null,
        assistantText: summaryText
      }
    };

    return {
      summaryText,
      summarizerLabel: `LLM summary (${this.config.model})`,
      finishReason: firstChoice?.finish_reason ?? null,
      trace
    };
  }
}
