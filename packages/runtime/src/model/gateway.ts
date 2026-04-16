import type {
  QueryTurnDecision,
  QueryTurnProviderEvent,
  QueryTurnProvider,
  QueryTurnProviderRequest
} from "./types.ts";
import type { AppSettings } from "@paopao/shared";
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

export type ModelTextGenerationPurpose =
  | "session_memory"
  | "memory_extract"
  | "memory_consolidation"
  | "memory_manifest"
  | "memory_recall"
  | "memory_dream";

export class ModelGateway {
  constructor(options: ModelGatewayOptions = {}) {
    this.config = options;
  }

  get hasQueryTurn(): boolean {
    return this.getQueryTurnProvider() !== null;
  }

  async *streamQueryTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    if (!this.hasQueryTurn) {
      return;
    }

    const provider = this.getQueryTurnProvider();
    if (provider?.streamTurn) {
      yield* provider.streamTurn(input);
      return;
    }

    const decision = await this.runQueryTurn(input);
    if (decision) {
      yield {
        type: "decision",
        decision
      };
    }
  }

  async runQueryTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision | null> {
    if (!this.hasQueryTurn) {
      return null;
    }

    const provider = this.getQueryTurnProvider();
    if (provider?.runTurn) {
      return provider.runTurn(input);
    }

    let finalDecision: QueryTurnDecision | null = null;
    if (provider?.streamTurn) {
      for await (const event of provider.streamTurn(input)) {
        if (event.type === "decision") {
          finalDecision = event.decision;
        }
      }
    }

    return finalDecision;
  }

  getContextBudget(): ContextBudgetSettings {
    return this.resolveContextBudget();
  }

  async generateText(input: {
    workspaceRoot: string;
    messages: QueryProtocolMessage[];
    maxOutputTokens?: number;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const provider = this.getTextProvider();
    if (!provider) {
      return null;
    }

    return provider.generateText(input);
  }

  private resolveAppSettings(): AppSettings | null {
    return this.config.getAppSettings?.() ?? null;
  }

  private resolveContextBudget(): ContextBudgetSettings {
    const appSettings = this.resolveAppSettings();
    return readContextBudgetSettings({
      ...this.config.contextBudget,
      contextWindowTokens: appSettings?.llmContextWindowTokens ?? this.config.contextBudget?.contextWindowTokens,
      reservedOutputTokens: appSettings?.llmMaxOutputTokens ?? this.config.contextBudget?.reservedOutputTokens
    });
  }

  private resolveOpenAICompatibleAgentTurnConfig(): OpenAICompatibleAgentTurnConfig | null {
    const appSettings = this.resolveAppSettings();
    return readOpenAICompatibleAgentTurnConfig(
      {
        ...this.config.llm,
        baseUrl: appSettings?.llmBaseUrl ?? this.config.llm?.baseUrl,
        apiKey: appSettings?.llmApiKey ?? this.config.llm?.apiKey,
        model: appSettings?.llmModel ?? this.config.llm?.model,
        maxOutputTokens: appSettings?.llmMaxOutputTokens ?? this.config.llm?.maxOutputTokens
      },
      undefined
    );
  }

  private resolveAnthropicAgentTurnConfig(): AnthropicAgentTurnConfig | null {
    const appSettings = this.resolveAppSettings();
    return readAnthropicAgentTurnConfig({
      ...this.config.llm,
      baseUrl: appSettings?.llmBaseUrl ?? this.config.llm?.baseUrl,
      apiKey: appSettings?.llmApiKey ?? this.config.llm?.apiKey,
      model: appSettings?.llmModel ?? this.config.llm?.model,
      maxOutputTokens: appSettings?.llmMaxOutputTokens ?? this.config.llm?.maxOutputTokens
    });
  }

  private shouldUseAnthropicProvider(): boolean {
    const appSettings = this.resolveAppSettings();
    const baseUrl = appSettings?.llmBaseUrl ?? this.config.llm?.baseUrl ?? "";
    const model = appSettings?.llmModel ?? this.config.llm?.model ?? "";
    return /anthropic/i.test(baseUrl) || /\/v1\/messages\/?$/.test(baseUrl) || /^claude/i.test(model);
  }

  private getQueryTurnProvider(): QueryTurnProvider | null {
    if (this.shouldUseAnthropicProvider()) {
      const anthropicConfig = this.resolveAnthropicAgentTurnConfig();
      return anthropicConfig
        ? new AnthropicAgentTurnProvider(anthropicConfig, this.config.logger?.child({ component: "llm-provider" }))
        : null;
    }

    const openAiConfig = this.resolveOpenAICompatibleAgentTurnConfig();
    return openAiConfig
      ? new OpenAICompatibleAgentTurnProvider(openAiConfig, this.config.logger?.child({ component: "llm-provider" }))
      : null;
  }

  private getTextProvider():
    | OpenAICompatibleAgentTurnProvider
    | AnthropicAgentTurnProvider
    | null {
    const provider = this.getQueryTurnProvider();
    return provider instanceof OpenAICompatibleAgentTurnProvider ||
      provider instanceof AnthropicAgentTurnProvider
      ? provider
      : null;
  }

  private readonly config: ModelGatewayOptions;
}
