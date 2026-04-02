import type { PlannerDecision, PlannerProvider, PlannerProviderRequest } from "./types.ts";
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

  constructor(options: ModelGatewayOptions = {}) {
    const llmConfig = readOpenAICompatiblePlannerConfig(options.llm);
    this.plannerProvider = llmConfig ? new OpenAICompatiblePlannerProvider(llmConfig) : null;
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
}
