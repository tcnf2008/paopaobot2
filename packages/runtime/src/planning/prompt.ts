import type {
  SessionCompactionSnapshot,
  SessionSnapshot,
  TaskSnapshot,
  TranscriptMessageSnapshot
} from "@paopao/shared";
import { getModelToolDefinitions } from "../tooling/registry.ts";
import type { ModelToolDefinition } from "../tooling/types.ts";

export type QueryProtocolMessage =
  | {
      role: "system" | "user";
      content: string;
    }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: {
          name: string;
          arguments: string;
        };
      }>;
    }
  | {
      role: "tool";
      tool_call_id: string;
      content: string;
    };

export type QueryTurnPrompt = {
  systemPrompt: string;
  iterationNo: number;
  tools: ModelToolDefinition[];
  toolDefinitionsJson: string;
  availableToolNames: string[];
  queryMessages: QueryProtocolMessage[];
  transcriptDebugText: string;
  compacted: boolean;
};

function buildQuerySystemPrompt(
  toolNames: string[],
  workspaceRoot: string,
  session: Pick<SessionSnapshot, "kind" | "title">,
  activeTask: TaskSnapshot | null
): string {
  return [
    "You are the assistant execution engine for paopaobot.",
    "Operate as a transcript-driven coding agent.",
    "Continue the existing transcript faithfully.",
    "Prefer tool_use when more information or action is required.",
    "If the transcript already contains enough information to answer, respond directly with assistant text.",
    "Use absolute paths for file-oriented tools.",
    "Use Read for exact file contents.",
    "Use Grep to search before reading multiple files.",
    "Use Glob when the task is to enumerate candidate files.",
    "Use Edit for targeted changes to existing files.",
    "Use Write for whole-file writes or new files.",
    "Use Bash for terminal-native work such as build, test, git, and inspection.",
    "Use Subagent only for bounded side investigations or delegated subtasks.",
    "Return at most one tool call in a turn.",
    "Do not invent tool results.",
    `Session kind: ${session.kind}.`,
    `Session title: ${session.title}.`,
    activeTask ? `Active task: ${activeTask.title}.` : "No active task is attached to this session.",
    `Workspace root: ${workspaceRoot}.`,
    `Available tools: ${toolNames.join(", ")}.`
  ].join("\n");
}

function buildCompactionPrelude(compaction: SessionCompactionSnapshot): QueryProtocolMessage {
  return {
    role: "system",
    content: [
      "Compacted transcript summary.",
      `This summary covers transcript messages through sequence ${compaction.upToSequenceNo}.`,
      `Facts: ${compaction.structuredSummary.facts.join(" | ") || "(none)"}`,
      `Completed actions: ${compaction.structuredSummary.completedActions.join(" | ") || "(none)"}`,
      `Open questions: ${compaction.structuredSummary.openQuestions.join(" | ") || "(none)"}`,
      `Files touched: ${compaction.structuredSummary.filesTouched.join(" | ") || "(none)"}`,
      `Task state: ${compaction.structuredSummary.taskState.join(" | ") || "(none)"}`,
      compaction.summaryText
    ].join("\n")
  };
}

export function buildQueryTurnPrompt(input: {
  workspaceRoot: string;
  iterationNo: number;
  session: Pick<SessionSnapshot, "kind" | "title">;
  activeTask: TaskSnapshot | null;
  transcriptMessages: QueryProtocolMessage[];
  compaction: SessionCompactionSnapshot | null;
  contextNotes?: string[];
}): QueryTurnPrompt {
  const tools = getModelToolDefinitions();
  const availableToolNames = tools.map((tool) => tool.name);
  const systemPrompt = buildQuerySystemPrompt(
    availableToolNames,
    input.workspaceRoot,
    input.session,
    input.activeTask
  );
  const queryMessages: QueryProtocolMessage[] = [
    {
      role: "system",
      content: systemPrompt
    }
  ];

  if (input.compaction) {
    queryMessages.push(buildCompactionPrelude(input.compaction));
  }

  for (const note of input.contextNotes ?? []) {
    queryMessages.push({
      role: "system",
      content: note
    });
  }

  queryMessages.push(...input.transcriptMessages);

  const transcriptDebugText =
    queryMessages.length === 0
      ? "No transcript messages."
      : queryMessages.map((message, index) => `${index + 1}. ${message.role}`).join("\n");

  return {
    systemPrompt,
    iterationNo: input.iterationNo,
    tools,
    toolDefinitionsJson: JSON.stringify(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.input_schema
      })),
      null,
      2
    ),
    availableToolNames,
    queryMessages,
    transcriptDebugText,
    compacted: Boolean(input.compaction)
  };
}

export function deriveCompactionSummary(messages: TranscriptMessageSnapshot[]): string {
  const normalized = messages.map((message) => {
    const header = `[${message.sequenceNo}] ${message.role}/${message.kind}`;
    const body = message.contentText.trim().replace(/\s+/g, " ").slice(0, 280);
    return `${header}: ${body}`;
  });

  return [
    "Earlier transcript summary:",
    ...normalized
  ].join("\n");
}

function takeUnique(items: string[], limit = 8): string[] {
  return [...new Set(items.filter(Boolean))].slice(0, limit);
}

export function deriveStructuredCompaction(messages: TranscriptMessageSnapshot[]) {
  const facts: string[] = [];
  const completedActions: string[] = [];
  const openQuestions: string[] = [];
  const filesTouched: string[] = [];
  const taskState: string[] = [];

  for (const message of messages) {
    const normalized = message.contentText.trim().replace(/\s+/g, " ").slice(0, 220);
    if (!normalized) {
      continue;
    }

    if (message.role === "user") {
      facts.push(`User asked: ${normalized}`);
    }
    if (message.kind === "tool_use") {
      const toolName =
        typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : "tool";
      completedActions.push(`Requested ${toolName}: ${normalized}`);
      const filePath =
        typeof message.contentJson?.input === "object" &&
        message.contentJson?.input &&
        typeof (message.contentJson.input as Record<string, unknown>).file_path === "string"
          ? ((message.contentJson.input as Record<string, unknown>).file_path as string)
          : "";
      if (filePath) {
        filesTouched.push(filePath);
      }
    }
    if (message.role === "tool" && message.kind === "tool_result") {
      completedActions.push(`Tool result: ${normalized}`);
    }
    if (message.kind === "status") {
      openQuestions.push(normalized);
    }
    if (message.kind === "error") {
      taskState.push(`Error observed: ${normalized}`);
    }
  }

  return {
    facts: takeUnique(facts),
    completedActions: takeUnique(completedActions),
    openQuestions: takeUnique(openQuestions),
    filesTouched: takeUnique(filesTouched),
    taskState: takeUnique(taskState)
  };
}
