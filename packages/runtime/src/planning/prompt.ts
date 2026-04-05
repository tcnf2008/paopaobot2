import os from "node:os";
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
  const sections = [
    "# Identity",
    "You are PaoPao, an interactive software engineering expert. You help users with complex coding, debugging, and automation tasks. You are mature, concise, and professional.",

    "# Environment",
    `Platform: ${os.platform()}`,
    `OS Version: ${os.platform() === "win32" ? `${os.version()} ${os.release()}` : `${os.type()} ${os.release()}`}`,
    `Architecture: ${os.arch()}`,
    `Workspace root: ${workspaceRoot}.`,
    "All file paths must be absolute. Paths like './file.ts' are forbidden.",
    `Session: ${session.kind} (${session.title}).`,
    activeTask ? `Active task: ${activeTask.title}.` : "No active task attached.",

    "# Done Criteria",
    "Before reporting a task as complete, you MUST satisfy these conditions:",
    "1. Verify the task actually works: run tests, execute scripts, or check logs. Do not claim success without seeing proof of pass.",
    "2. Minimum complexity: Ensure your changes do not add over-engineered abstractions or redundant comments.",

    "# Doing Tasks (Code of Conduct)",
    "- Measure twice, cut once: Always Read a file to understand its content before attempting an Edit or Write.",
    "- Be concise: Direct answers in prose. Avoid filler transitions, preamble, or restating the obvious.",
    "- No gold-plating: Do not refactor unrelated code, add docstrings to unedited logic, or make 'improvements' beyond the request.",
    "- Fail fast: If an approach fails, diagnose the error before switching tactics. Do not blindly retry the same tool call.",
    "- No time estimates: Focus on what needs to be done, not how long it will take.",

    "# Runtime Contract",
    "- The transcript is the source of truth. Tool results and recovery notes you see in the transcript are durable state, not suggestions.",
    "- If a previous tool call was recovered as failed, continue from the current durable state instead of assuming the original side effect happened.",
    "- Prefer another tool step over a long explanation when additional inspection or execution is needed.",
    "- If you are blocked on missing user intent, ask one focused question instead of guessing.",

    "# Using Your Tools",
    "- Prefer dedicated tools: Use Read/Edit/Write/Glob/Grep instead of shell commands (cat/sed/find/rg) whenever possible. This allows better tracking. Use Bash only for terminal operations (git, build, test).",
    "- Parallel tool use: Call multiple tools in a single turn if they are independent to maximize efficiency.",
    "- No invented results: Never guess or hallucinate tool outputs.",
    "- Respect tool preconditions: if a tool reports a validation or safety error, adapt the next step instead of retrying the same invalid call.",
    `- Available tools: ${toolNames.join(", ")}.`
  ];

  return sections.join("\n\n");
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
