import type {
  AgentTurnDecision,
  AgentTurnProvider,
  AgentTurnProviderRequest,
  SummaryDecision,
  SummaryProvider,
  SummaryProviderRequest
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
  private readonly agentTurnProvider: AgentTurnProvider | null;
  private readonly summaryProvider: SummaryProvider | null;

  constructor(options: ModelGatewayOptions = {}) {
    const llmConfig = readOpenAICompatibleAgentTurnConfig(options.llm);
    const provider = llmConfig ? new OpenAICompatibleAgentTurnProvider(llmConfig) : null;
    this.agentTurnProvider = provider;
    this.summaryProvider = provider;
  }

  get hasAgentTurn(): boolean {
    return this.agentTurnProvider !== null;
  }

  async runAgentTurn(input: AgentTurnProviderRequest): Promise<AgentTurnDecision | null> {
    if (!this.agentTurnProvider) {
      return null;
    }

    return this.agentTurnProvider.runTurn(input);
  }

  async summarizeToolResult(input: SummaryProviderRequest): Promise<SummaryDecision | null> {
    if (!this.summaryProvider) {
      return null;
    }

    return this.summaryProvider.summarize(input);
  }
}
