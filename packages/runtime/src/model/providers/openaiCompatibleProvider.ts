import type { ToolName } from "@paopao/shared";
import type { PlannerProvider, PlannerDecision, PlannerProviderRequest, PlannerTrace } from "../types.ts";
import { createToolPlanFromInput, getToolByName } from "../../tooling/registry.ts";

export type OpenAICompatiblePlannerConfig = {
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

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export function readOpenAICompatiblePlannerConfig(
  overrides: Partial<OpenAICompatiblePlannerConfig> = {}
): OpenAICompatiblePlannerConfig | null {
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

export class OpenAICompatiblePlannerProvider implements PlannerProvider {
  private readonly config: OpenAICompatiblePlannerConfig;

  constructor(config: OpenAICompatiblePlannerConfig) {
    this.config = config;
  }

  get label(): string {
    return `LLM planner (${this.config.model})`;
  }

  async plan(input: PlannerProviderRequest): Promise<PlannerDecision> {
    const requestTraceBase = {
      provider: "openai-compatible",
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      workspaceRoot: input.workspaceRoot,
      systemPrompt: input.promptPackage.systemPrompt,
      userPrompt: input.promptPackage.userPrompt,
      availableToolNames: input.promptPackage.availableToolNames,
      toolDefinitionsJson: input.promptPackage.toolDefinitionsJson
    } as const;

    const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.apiKey}`
      },
      body: JSON.stringify({
        model: this.config.model,
        temperature: 0,
        parallel_tool_calls: false,
        tool_choice: "auto",
        messages: [
          {
            role: "system",
            content: input.promptPackage.systemPrompt
          },
          {
            role: "user",
            content: [`Workspace root: ${input.workspaceRoot}`, "", input.promptPackage.userPrompt].join("\n")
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
      }),
      signal: AbortSignal.timeout(this.config.timeoutMs)
    });

    const bodyText = await response.text();
    let payload: OpenAICompatibleChatCompletionResponse;

    try {
      payload = JSON.parse(bodyText) as OpenAICompatibleChatCompletionResponse;
    } catch {
      throw new Error(`Planner returned non-JSON response: ${bodyText.slice(0, 500)}`);
    }

    if (!response.ok) {
      throw new Error(payload.error?.message || `Planner request failed with status ${response.status}.`);
    }

    const firstChoice = payload.choices?.[0];
    const firstToolCall = firstChoice?.message?.tool_calls?.[0];
    const trace: PlannerTrace = {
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
        plannerLabel: this.label,
        finishReason: firstChoice?.finish_reason ?? null,
        assistantText: firstChoice?.message?.content ?? null,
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
          `Planner returned invalid JSON arguments for ${toolName}: ${
            error instanceof Error ? error.message : "unknown error"
          }`
        );
      }
    }

    return {
      plan: createToolPlanFromInput(toolName, parsedArguments, {
        workspaceRoot: input.workspaceRoot
      }),
      plannerLabel: this.label,
      finishReason: firstChoice?.finish_reason ?? null,
      assistantText: firstChoice?.message?.content ?? null,
      trace
    };
  }
}
