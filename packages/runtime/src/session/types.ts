import type { SessionCompactionSnapshot, SessionSnapshot, TranscriptMessageSnapshot } from "@paopao/shared";
import type { QueryTurnDecision, QueryTurnTrace } from "../model/types.ts";
import type { ToolCallPlan } from "../tooling/types.ts";

export type QueryLoopTransition =
  | "continue_with_tool"
  | "respond_to_user"
  | "await_user"
  | "error"
  | "max_iterations";

export type QueryLoopState = {
  session: SessionSnapshot;
  messages: TranscriptMessageSnapshot[];
  compaction: SessionCompactionSnapshot | null;
  iterationNo: number;
  lastUserPrompt: string;
};

export type QueryLoopToolExecution = {
  plan: ToolCallPlan;
  toolCallId: string;
  assistantText: string | null;
  trace: QueryTurnTrace | null;
};

export type QueryLoopTurnEvaluation =
  | {
      transition: "continue_with_tool";
      execution: QueryLoopToolExecution;
    }
  | {
      transition: "respond_to_user";
      assistantText: string;
      trace: QueryTurnTrace | null;
    }
  | {
      transition: "await_user";
      assistantText: string;
      trace: QueryTurnTrace | null;
    }
  | {
      transition: "error";
      errorText: string;
      trace: QueryTurnTrace | null;
    };

export type EvaluateTurnInput = {
  decision: QueryTurnDecision | null;
  fallbackPlan: ToolCallPlan | null;
  lastUserPrompt: string;
};
