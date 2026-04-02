import type {
  PlannerDecision,
  PlannerProvider,
  PlannerProviderRequest,
  SummaryDecision,
  SummaryProvider,
  SummaryProviderRequest
} from "./types.ts";
import {
  OpenAICompatiblePlannerProvider,
  readOpenAICompatiblePlannerConfig,
  type OpenAICompatiblePlannerConfig
} from "./providers/openaiCompatibleProvider.ts";

export type ModelGatewayOptions = {
  llm?: Partial<OpenAICompatiblePlannerConfig>;
};

export class ModelGateway {
  private readonly plannerProvider: PlannerProvider | null;
  private readonly summaryProvider: SummaryProvider | null;

  constructor(options: ModelGatewayOptions = {}) {
    const llmConfig = readOpenAICompatiblePlannerConfig(options.llm);
    const provider = llmConfig ? new OpenAICompatiblePlannerProvider(llmConfig) : null;
    this.plannerProvider = provider;
    this.summaryProvider = provider;
  }

  get hasPlanner(): boolean {
    return this.plannerProvider !== null;
  }

  async planWithTools(input: PlannerProviderRequest): Promise<PlannerDecision | null> {
    if (!this.plannerProvider) {
      return null;
    }

    return this.plannerProvider.plan(input);
  }

  async summarizeToolResult(input: SummaryProviderRequest): Promise<SummaryDecision | null> {
    if (!this.summaryProvider) {
      return null;
    }

    return this.summaryProvider.summarize(input);
  }
}
