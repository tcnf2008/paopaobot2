import type {
  AppAccessPermission,
  SessionSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import type { ToolExecutionContext, ToolExecutionOutput } from "../tooling/types.ts";

export type PreToolUseHookDecision =
  | { decision: "allow"; updatedInput?: Record<string, unknown> }
  | { decision: "deny"; reason: string; code?: string }
  | {
      decision: "require_approval";
      reason: string;
      riskLevel: "medium" | "high";
      category: "sensitive_file" | "dangerous_command" | "external_access" | "other";
    };

export type PreToolUseHookContext = {
  toolName: string;
  input: Record<string, unknown>;
  workspace: WorkspaceSnapshot;
  session: SessionSnapshot;
  accessPermission: AppAccessPermission;
  executionContext: ToolExecutionContext;
};

export type PostToolUseHookContext = {
  toolName: string;
  input: Record<string, unknown>;
  workspace: WorkspaceSnapshot;
  session: SessionSnapshot;
  result: ToolExecutionOutput;
  durationMs: number;
};

export type PreCompactHookContext = {
  workspace: WorkspaceSnapshot;
  session: SessionSnapshot;
  upToSequenceNo: number;
};

export type SessionEndHookContext = {
  workspace: WorkspaceSnapshot;
  session: SessionSnapshot;
  status: SessionSnapshot["status"];
};

export type PreToolUseHook = (
  ctx: PreToolUseHookContext
) => Promise<PreToolUseHookDecision | void> | PreToolUseHookDecision | void;

export type PostToolUseHook = (ctx: PostToolUseHookContext) => Promise<void> | void;
export type PreCompactHook = (ctx: PreCompactHookContext) => Promise<void> | void;
export type SessionEndHook = (ctx: SessionEndHookContext) => Promise<void> | void;
