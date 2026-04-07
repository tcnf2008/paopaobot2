import type { ToolName } from "@paopao/shared";

export type SubagentContextMode = "none" | "summary" | "recent" | "fork";

export type SubagentExecutionMode = "sync" | "background";

export type SubagentRiskLevel = "low" | "medium" | "high";

export type SubagentHandoff = {
  summary: string;
  status: "completed" | "failed" | "requires_action" | "cancelled";
  agentType: string;
  childSessionId: string;
  taskId: string;
  toolsUsed: ToolName[];
  changedFiles: string[];
  readFiles: string[];
  errors: string[];
  verification: string[];
  riskLevel: SubagentRiskLevel;
  memoryWrites: string[];
};
