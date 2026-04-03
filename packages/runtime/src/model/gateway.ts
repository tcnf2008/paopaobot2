import type {
  QueryTurnDecision,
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

  async runQueryTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision | null> {
    if (!this.queryTurnProvider) {
      return null;
    }

    return this.queryTurnProvider.runTurn(input);
  }
}
