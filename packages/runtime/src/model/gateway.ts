import type {
  QueryTurnDecision,
  QueryTurnProviderEvent,
  QueryTurnProvider,
  QueryTurnProviderRequest
} from "./types.ts";
import {
  resolveEffectiveModelForSession,
  type AppSettings,
  type LlmApiProtocol,
  type LlmModelConfig,
  type ThinkingEffort
} from "@paopao/shared";
import {
  AnthropicAgentTurnProvider,
  readAnthropicAgentTurnConfig,
  type AnthropicAgentTurnConfig
} from "./providers/anthropicProvider.ts";
import {
  OpenAICompatibleAgentTurnProvider,
  readOpenAICompatibleAgentTurnConfig,
  type OpenAICompatibleAgentTurnConfig
} from "./providers/openaiCompatibleProvider.ts";
import type { QueryProtocolMessage } from "../planning/prompt.ts";
import {
  readContextBudgetSettings,
  type ContextBudgetSettings
} from "../session/tokenBudget.ts";
import type { Logger } from "pino";

export type ModelGatewayOptions = {
  llm?: Partial<OpenAICompatibleAgentTurnConfig & AnthropicAgentTurnConfig>;
  contextBudget?: Partial<ContextBudgetSettings>;
  getAppSettings?: () => AppSettings;
  logger?: Logger;
};

export type ModelInvocationTarget = {
  modelId?: string | null;
  thinkingEffort?: ThinkingEffort | null;
  disableThinking?: boolean;
};

export type ModelTextGenerationPurpose =
  | "session_memory"
  | "memory_extract"
  | "memory_consolidation"
  | "memory_manifest"
  | "memory_recall"
  | "memory_dream";

type ResolvedInvocation = {
  modelId: string | null;
  apiProtocol: LlmApiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  thinkingConfig?: LlmModelConfig["thinking"];
  thinkingEffort: ThinkingEffort | null;
};

export class ModelGateway {
  constructor(options: ModelGatewayOptions = {}) {
    this.config = options;
  }

  get hasQueryTurn(): boolean {
    return this.hasQueryTurnFor();
  }

  hasQueryTurnFor(target?: ModelInvocationTarget): boolean {
    return this.getQueryTurnProvider(target) !== null;
  }

  async *streamQueryTurn(
    input: QueryTurnProviderRequest,
    target?: ModelInvocationTarget
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    const provider = this.getQueryTurnProvider(target);
    if (!provider) {
      return;
    }

    if (provider.streamTurn) {
      yield* provider.streamTurn(input);
      return;
    }

    const decision = await this.runQueryTurn(input, target);
    if (decision) {
      yield {
        type: "decision",
        decision
      };
    }
  }

  async runQueryTurn(
    input: QueryTurnProviderRequest,
    target?: ModelInvocationTarget
  ): Promise<QueryTurnDecision | null> {
    const provider = this.getQueryTurnProvider(target);
    if (!provider) {
      return null;
    }

    if (provider.runTurn) {
      return provider.runTurn(input);
    }

    let finalDecision: QueryTurnDecision | null = null;
    if (provider.streamTurn) {
      for await (const event of provider.streamTurn(input)) {
        if (event.type === "decision") {
          finalDecision = event.decision;
        }
      }
    }

    return finalDecision;
  }

  getContextBudget(target?: ModelInvocationTarget): ContextBudgetSettings {
    return this.resolveContextBudget(target);
  }

  async generateText(input: {
    workspaceRoot: string;
    messages: QueryProtocolMessage[];
    maxOutputTokens?: number;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
    signal?: AbortSignal;
    modelTarget?: ModelInvocationTarget;
  }): Promise<string | null> {
    const target: ModelInvocationTarget = {
      disableThinking: true,
      ...input.modelTarget
    };
    const provider = this.getTextProvider(target);
    if (!provider) {
      return null;
    }

    return provider.generateText(input);
  }

  private resolveAppSettings(): AppSettings | null {
    return this.config.getAppSettings?.() ?? null;
  }

  private resolveInvocation(target?: ModelInvocationTarget): ResolvedInvocation {
    const appSettings = this.resolveAppSettings();
    if (appSettings) {
      const resolved = resolveEffectiveModelForSession(appSettings, {
        modelId: target?.modelId ?? null,
        thinkingEffort: target?.thinkingEffort ?? null
      });
      if (resolved) {
        return {
          modelId: resolved.model.id,
          apiProtocol: resolved.model.apiProtocol,
          baseUrl: resolved.model.baseUrl,
          apiKey: resolved.model.apiKey,
          model: resolved.model.model,
          contextWindowTokens: resolved.model.contextWindowTokens,
          maxOutputTokens: resolved.model.maxOutputTokens,
          thinkingConfig: resolved.model.thinking,
          thinkingEffort: target?.disableThinking ? null : resolved.thinkingEffort
        };
      }

      return {
        modelId: null,
        apiProtocol: "auto",
        baseUrl: appSettings.llmBaseUrl || this.config.llm?.baseUrl || "",
        apiKey: appSettings.llmApiKey || this.config.llm?.apiKey || "",
        model: appSettings.llmModel || this.config.llm?.model || "",
        contextWindowTokens: appSettings.llmContextWindowTokens,
        maxOutputTokens: appSettings.llmMaxOutputTokens,
        thinkingConfig: this.config.llm?.thinkingConfig,
        thinkingEffort: target?.disableThinking ? null : this.config.llm?.thinkingEffort ?? null
      };
    }

    return {
      modelId: this.config.llm?.modelId ?? null,
      apiProtocol: "auto",
      baseUrl: this.config.llm?.baseUrl ?? "",
      apiKey: this.config.llm?.apiKey ?? "",
      model: this.config.llm?.model ?? "",
      contextWindowTokens: this.config.contextBudget?.contextWindowTokens,
      maxOutputTokens: this.config.llm?.maxOutputTokens ?? this.config.contextBudget?.reservedOutputTokens,
      thinkingConfig: this.config.llm?.thinkingConfig,
      thinkingEffort: target?.disableThinking ? null : this.config.llm?.thinkingEffort ?? null
    };
  }

  private resolveContextBudget(target?: ModelInvocationTarget): ContextBudgetSettings {
    const invocation = this.resolveInvocation(target);
    return readContextBudgetSettings({
      ...this.config.contextBudget,
      contextWindowTokens: invocation.contextWindowTokens ?? this.config.contextBudget?.contextWindowTokens,
      reservedOutputTokens: invocation.maxOutputTokens ?? this.config.contextBudget?.reservedOutputTokens
    });
  }

  private resolveOpenAICompatibleAgentTurnConfig(
    invocation: ResolvedInvocation
  ): OpenAICompatibleAgentTurnConfig | null {
    return readOpenAICompatibleAgentTurnConfig(
      {
        ...this.config.llm,
        modelId: invocation.modelId,
        baseUrl: invocation.baseUrl || this.config.llm?.baseUrl,
        apiKey: invocation.apiKey || this.config.llm?.apiKey,
        model: invocation.model || this.config.llm?.model,
        maxOutputTokens: invocation.maxOutputTokens ?? this.config.llm?.maxOutputTokens,
        thinkingConfig: invocation.thinkingConfig,
        thinkingEffort: invocation.thinkingEffort
      },
      undefined
    );
  }

  private resolveAnthropicAgentTurnConfig(
    invocation: ResolvedInvocation
  ): AnthropicAgentTurnConfig | null {
    return readAnthropicAgentTurnConfig({
      ...this.config.llm,
      modelId: invocation.modelId,
      baseUrl: invocation.baseUrl || this.config.llm?.baseUrl,
      apiKey: invocation.apiKey || this.config.llm?.apiKey,
      model: invocation.model || this.config.llm?.model,
      maxOutputTokens: invocation.maxOutputTokens ?? this.config.llm?.maxOutputTokens,
      thinkingConfig: invocation.thinkingConfig,
      thinkingEffort: invocation.thinkingEffort
    });
  }

  private shouldUseAnthropicProvider(invocation: ResolvedInvocation): boolean {
    if (invocation.apiProtocol === "anthropic") {
      return true;
    }
    if (invocation.apiProtocol === "openai_compatible") {
      return false;
    }

    const baseUrl = invocation.baseUrl || this.config.llm?.baseUrl || "";
    const model = invocation.model || this.config.llm?.model || "";
    return /anthropic/i.test(baseUrl) || /\/v1\/messages\/?$/.test(baseUrl) || /^claude/i.test(model);
  }

  private getQueryTurnProvider(target?: ModelInvocationTarget): QueryTurnProvider | null {
    const invocation = this.resolveInvocation(target);
    if (this.shouldUseAnthropicProvider(invocation)) {
      const anthropicConfig = this.resolveAnthropicAgentTurnConfig(invocation);
      return anthropicConfig
        ? new AnthropicAgentTurnProvider(anthropicConfig, this.config.logger?.child({ component: "llm-provider" }))
        : null;
    }

    const openAiConfig = this.resolveOpenAICompatibleAgentTurnConfig(invocation);
    return openAiConfig
      ? new OpenAICompatibleAgentTurnProvider(openAiConfig, this.config.logger?.child({ component: "llm-provider" }))
      : null;
  }

  private getTextProvider(
    target?: ModelInvocationTarget
  ): OpenAICompatibleAgentTurnProvider | AnthropicAgentTurnProvider | null {
    const provider = this.getQueryTurnProvider(target);
    return provider instanceof OpenAICompatibleAgentTurnProvider ||
      provider instanceof AnthropicAgentTurnProvider
      ? provider
      : null;
  }

  private readonly config: ModelGatewayOptions;
}
