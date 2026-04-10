import type {
  QueryTurnDecision,
  QueryTurnProviderEvent,
  QueryTurnProvider,
  QueryTurnProviderRequest
} from "./types.ts";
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
  llm?: Partial<OpenAICompatibleAgentTurnConfig>;
  contextBudget?: Partial<ContextBudgetSettings>;
  logger?: Logger;
};

export type ModelTextGenerationPurpose =
  | "session_memory"
  | "project_memory"
  | "user_memory"
  | "project_manifest"
  | "core_memory";

export class ModelGateway {
  private readonly queryTurnProvider: QueryTurnProvider | null;

  private readonly textProvider: OpenAICompatibleAgentTurnProvider | null;

  private readonly contextBudget: ContextBudgetSettings;

  constructor(options: ModelGatewayOptions = {}) {
    const llmConfig = readOpenAICompatibleAgentTurnConfig(options.llm);
    const provider = llmConfig
      ? new OpenAICompatibleAgentTurnProvider(llmConfig, options.logger?.child({ component: "llm-provider" }))
      : null;
    this.queryTurnProvider = provider;
    this.textProvider = provider;
    this.contextBudget = readContextBudgetSettings(options.contextBudget);
  }

  get hasQueryTurn(): boolean {
    return this.queryTurnProvider !== null;
  }

  async *streamQueryTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    if (!this.hasQueryTurn) {
      return;
    }

    if (this.queryTurnProvider?.streamTurn) {
      yield* this.queryTurnProvider.streamTurn(input);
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

    if (this.queryTurnProvider?.runTurn) {
      return this.queryTurnProvider.runTurn(input);
    }

    let finalDecision: QueryTurnDecision | null = null;
    if (this.queryTurnProvider?.streamTurn) {
      for await (const event of this.queryTurnProvider.streamTurn(input)) {
        if (event.type === "decision") {
          finalDecision = event.decision;
        }
      }
    }

    return finalDecision;
  }

  getContextBudget(): ContextBudgetSettings {
    return this.contextBudget;
  }

  async generateText(input: {
    workspaceRoot: string;
    messages: QueryProtocolMessage[];
    maxOutputTokens?: number;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
    signal?: AbortSignal;
  }): Promise<string | null> {
    if (!this.textProvider) {
      return null;
    }

    return this.textProvider.generateText(input);
  }
}
