import {
  getTranscriptMessageText,
  getTranscriptToolInput,
  getTranscriptToolName
} from "@paopao/shared";
import type { ToolName, TranscriptMessageSnapshot } from "@paopao/shared";
import type { SubagentHandoff, SubagentRiskLevel } from "./SubagentTypes.ts";

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function getToolName(message: TranscriptMessageSnapshot): ToolName | null {
  const toolName = getTranscriptToolName(message);
  return typeof toolName === "string" ? (toolName as ToolName) : null;
}

function getToolInput(message: TranscriptMessageSnapshot): Record<string, unknown> {
  return getTranscriptToolInput(message) ?? {};
}

function getStringInput(message: TranscriptMessageSnapshot, key: string): string | null {
  const value = getToolInput(message)[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function deriveRiskLevel(input: {
  status: SubagentHandoff["status"];
  changedFiles: string[];
  errors: string[];
  verification: string[];
  toolsUsed: ToolName[];
}): SubagentRiskLevel {
  if (input.status === "failed" || input.errors.length > 0) {
    return "high";
  }
  if (input.toolsUsed.includes("Bash") && input.changedFiles.length > 3) {
    return "high";
  }
  if (input.changedFiles.length > 0 && input.verification.length === 0) {
    return "medium";
  }
  return "low";
}

export function buildSubagentHandoff(input: {
  summary: string;
  agentType: string;
  childSessionId: string;
  taskId: string;
  messages: TranscriptMessageSnapshot[];
  failed: boolean;
  requiresAction: boolean;
  cancelled?: boolean;
}): SubagentHandoff {
  const toolUseMessages = input.messages.filter(
    (message) => message.role === "assistant" && message.kind === "tool_use"
  );
  const toolResultErrors = input.messages.filter(
    (message) => message.kind === "error"
  );
  const toolsUsed = unique(toolUseMessages.map(getToolName).filter((tool): tool is ToolName => Boolean(tool)));
  const changedFiles = unique(
    toolUseMessages
      .filter((message) => ["Write", "Edit"].includes(getToolName(message) ?? ""))
      .map((message) => getStringInput(message, "file_path"))
      .filter((value): value is string => Boolean(value))
  );
  const readFiles = unique(
    toolUseMessages
      .filter((message) => getToolName(message) === "Read")
      .map((message) => getStringInput(message, "file_path"))
      .filter((value): value is string => Boolean(value))
  );
  const memoryWrites = unique(
    toolUseMessages
      .filter((message) => getToolName(message) === "MemoryWrite")
      .map((message) => getStringInput(message, "slug"))
      .filter((value): value is string => Boolean(value))
  );
  const toolResultByCallId = new Map<string, TranscriptMessageSnapshot>();
  for (const message of input.messages) {
    if (message.kind === "tool_result" || message.kind === "error") {
      const meta = message.metadata ?? message.contentJson ?? {};
      const callId = typeof meta.toolCallId === "string" ? meta.toolCallId : null;
      if (callId) {
        toolResultByCallId.set(callId, message);
      }
    }
  }

  const verificationCommands: string[] = [];
  const failedVerificationErrors: string[] = [];
  for (const message of toolUseMessages) {
    if (getToolName(message) !== "Bash") {
      continue;
    }
    const command = getStringInput(message, "command");
    if (!command || !/test|typecheck|lint|check|verify|tsc|vitest|tsx --test/i.test(command)) {
      continue;
    }
    const meta = message.metadata ?? message.contentJson ?? {};
    const callId = typeof meta.toolCallId === "string" ? meta.toolCallId : null;
    const resultMsg = callId ? toolResultByCallId.get(callId) : undefined;
    const resultMeta = resultMsg ? (resultMsg.metadata ?? resultMsg.contentJson ?? {}) : null;
    const isError =
      resultMsg?.kind === "error" ||
      Boolean(resultMeta?.is_error);
    if (isError) {
      failedVerificationErrors.push(`Verification command failed: ${command}`);
    } else {
      verificationCommands.push(command);
    }
  }
  const verification = unique(verificationCommands);
  const errors = unique([
    ...failedVerificationErrors,
    ...toolResultErrors.map((message) => getTranscriptMessageText(message).trim()).filter(Boolean)
  ]);
  const status: SubagentHandoff["status"] = input.failed
    ? "failed"
    : input.cancelled
      ? "cancelled"
    : input.requiresAction
      ? "requires_action"
      : "completed";

  return {
    summary: input.summary,
    status,
    agentType: input.agentType,
    childSessionId: input.childSessionId,
    taskId: input.taskId,
    toolsUsed,
    changedFiles,
    readFiles,
    errors,
    verification,
    riskLevel: deriveRiskLevel({
      status,
      changedFiles,
      errors,
      verification,
      toolsUsed
    }),
    memoryWrites
  };
}
