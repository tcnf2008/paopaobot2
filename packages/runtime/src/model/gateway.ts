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

export type ModelGatewayOptions = {
  llm?: Partial<OpenAICompatibleAgentTurnConfig>;
};

export class ModelGateway {
  private readonly queryTurnProvider: QueryTurnProvider | null;

  constructor(options: ModelGatewayOptions = {}) {
    const llmConfig = readOpenAICompatibleAgentTurnConfig(options.llm);
    const provider = llmConfig ? new OpenAICompatibleAgentTurnProvider(llmConfig) : null;
    this.queryTurnProvider = provider;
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
}
