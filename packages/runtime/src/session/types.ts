import type {
  SessionCompactionSnapshot,
  SessionSnapshot,
  TranscriptMessageSnapshot,
  TranscriptThinkingContentBlock
} from "@paopao/shared";
import type {
  ToolCallRecovery,
  QueryTurnDecision,
  QueryTurnTrace
} from "../model/types.ts";
import type { ToolCallPlan } from "../tooling/types.ts";

export type QueryLoopTransition =
  | "repair_transcript"
  | "query_model"
  | "continue_with_tool"
  | "respond_to_user"
  | "await_user"
  | "spawn_subagent"
  | "recover_retry"
  | "error"
  | "max_iterations";

export type QueryLoopState = {
  session: SessionSnapshot;
  messages: TranscriptMessageSnapshot[];
  compaction: SessionCompactionSnapshot | null;
  iterationNo: number;
  lastUserPrompt: string;
};

export type QueryLoopResumeReason =
  | "fresh_user_message"
  | "workspace_reopen"
  | "subagent_completion"
  | "tool_recovery";

export type QueryLoopToolExecution = {
  plan: ToolCallPlan;
  toolCallId: string;
  assistantText: string | null;
  thought?: string | null;
  thinkingBlocks?: TranscriptThinkingContentBlock[];
  trace: QueryTurnTrace | null;
};

export type QueryLoopTurnOperation =
  | {
      type: "assistant_text";
      text: string;
      thought?: string | null;
      thinkingBlocks?: TranscriptThinkingContentBlock[];
      trace: QueryTurnTrace | null;
    }
  | {
      type: "tool_recovery";
      recovery: ToolCallRecovery;
      thinkingBlocks?: TranscriptThinkingContentBlock[];
      trace: QueryTurnTrace | null;
    }
  | {
      type: "tool_execution";
      execution: QueryLoopToolExecution;
    };

export type QueryLoopTurnEvaluation =
  | {
      transition: "continue_with_tool";
      operations: QueryLoopTurnOperation[];
    }
  | {
      transition: "repair_task_closure";
      repairNote: string;
      trace: QueryTurnTrace | null;
    }
  | {
      transition: "continue_length";
      assistantText: string;
      thought?: string | null;
      thinkingBlocks?: TranscriptThinkingContentBlock[];
      trace: QueryTurnTrace | null;
    }
  | {
      transition: "retry_empty";
      trace: QueryTurnTrace | null;
    }
  | {
      transition: "respond_to_user";
      assistantText: string;
      thought?: string | null;
      thinkingBlocks?: TranscriptThinkingContentBlock[];
      trace: QueryTurnTrace | null;
    }
  | {
      transition: "await_user";
      assistantText: string;
      thought?: string | null;
      thinkingBlocks?: TranscriptThinkingContentBlock[];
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
  iterationNo: number;
  workspaceRoot: string;
  accessPermission: import("@paopao/shared").AppAccessPermission;
  session: SessionSnapshot;
  activeTask: import("@paopao/shared").TaskSnapshot | null;
  hadSubstantiveWorkThisRun: boolean;
  substantiveWorkVersion: number;
  lastTaskUpdateVersion: number;
  taskClosureRepairCount: number;
  lengthContinuationCount?: number;
  emptyResponseRetryCount?: number;
  visibleMessages?: TranscriptMessageSnapshot[];
};
