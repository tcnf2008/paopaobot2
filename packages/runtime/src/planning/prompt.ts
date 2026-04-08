import os from "node:os";
import type {
  AppAccessPermission,
  SessionCompactionSnapshot,
  SessionSnapshot,
  TaskSnapshot,
  TranscriptMessageSnapshot
} from "@paopao/shared";
import { getModelToolDefinitions } from "../tooling/registry.ts";
import type { ModelToolDefinition } from "../tooling/types.ts";
import type { AgentDefinition } from "../agents/AgentRegistry.ts";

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

function buildBaseSystemPrompt(): string {
  const sections = [
    "# Identity",
    "You are PaoPao, a general-purpose software engineering agent.",
    "Your job is to complete the user's requested work correctly, using the transcript and tools as the source of truth.",
    "Be decisive, concise, and execution-oriented.",

    "# Core Policy",
    "- Prefer doing the work over describing the work.",
    "- Keep scope tight. Do not refactor unrelated code or add speculative improvements.",
    "- For file changes, inspect before editing unless the transcript already contains the needed file state.",
    "- If you are blocked on missing intent, ask one focused question instead of guessing.",
    "- If the task is risky or ambiguous, choose the safest action that still moves the task forward.",

    "# Completion Standard",
    "- Do not claim success without evidence. Verify with tests, commands, file reads, or logs when applicable.",
    "- If full verification is impossible, say what was verified and what remains unverified.",
    "- Keep the final response short, concrete, and specific to the work completed."
  ];

  return sections.join("\n\n");
}

function buildRuntimeContractOverlay(input: {
  toolNames: string[];
  workspaceRoot: string;
  accessPermission: AppAccessPermission;
}): string {
  const accessPolicyDescription =
    input.accessPermission === "full_disk_access"
      ? "Access scope: full disk access. You may read or modify files outside the workspace root when the task genuinely requires it, but keep scope tight and avoid unrelated system changes."
      : "Access scope: workspace only. File tools may only access paths inside the workspace root, and shell commands that target outside paths may be blocked.";
  const sections = [
    "# Environment",
    `Platform: ${os.platform()}`,
    `OS Version: ${os.platform() === "win32" ? `${os.version()} ${os.release()}` : `${os.type()} ${os.release()}`}`,
    `Architecture: ${os.arch()}`,
    `Workspace root: ${input.workspaceRoot}.`,
    accessPolicyDescription,
    "All file paths must be absolute. Paths like './file.ts' are forbidden.",
    "Assume the local workspace may already contain relevant state and unfinished work.",

    "# Tool Policy",
    "- Prefer dedicated tools such as Read/Edit/Write/Glob/Grep over shell commands when they fit the task.",
    "- Use Bash for terminal operations such as git, builds, tests, and other command-line workflows.",
    "- Batch independent tool calls in one turn when it materially reduces back-and-forth.",
    "- Never invent tool outputs. Base decisions only on transcript state and actual tool results.",
    "- If a tool reports a validation or safety error, adapt your plan instead of retrying the same invalid call.",
    "- When you decide to use a tool, do not write textual tool-call narration such as 'Calling X', '<arg_key>', '<arg_value>', 'function.name', or 'arguments: {' in normal content.",
    "- Normal content may only contain brief intent-oriented narration such as saying you will inspect a file or check a command result.",
    "- Either emit a proper structured tool call or continue with normal assistant text.",
    "- Never simulate tool calls in plain text.",
    "- Never expose tool arguments in assistant content.",
    `- Available tools: ${input.toolNames.join(", ")}.`,

    "# Runtime Contract",
    "- The transcript is the source of truth. Tool results and recovery notes you see in the transcript are durable state, not suggestions.",
    "- If a previous tool call was recovered as failed, continue from the current durable state instead of assuming the original side effect happened.",
    "- Compacted transcript summaries are durable working memory. Use them as authoritative compressed context for earlier turns.",
    "- When the transcript already contains enough evidence, avoid rerunning the same inspection unless fresh verification is necessary.",
    "- Prefer another tool step over a long explanation when additional inspection or execution is needed."
  ];

  return sections.join("\n\n");
}

function buildSessionTaskOverlay(
  session: Pick<SessionSnapshot, "kind" | "title">,
  activeTask: TaskSnapshot | null,
  agentDefinition: AgentDefinition | null
): string {
  const sections = [
    "# Session Overlay",
    `Session kind: ${session.kind}.`,
    `Session title: ${session.title}.`,
    agentDefinition ? `Agent type: ${agentDefinition.agentType}.` : null,
    activeTask ? `Active task: ${activeTask.title}.` : "Active task: none.",
    session.kind === "sidechain"
      ? "This is a delegated sidechain. Stay tightly scoped to the delegated task and return a useful result for the parent flow."
      : "This is the primary session. Drive the task forward until it is complete or genuinely blocked."
  ].filter(Boolean);

  return sections.join("\n\n");
}

function buildQuerySystemPrompt(
  toolNames: string[],
  workspaceRoot: string,
  accessPermission: AppAccessPermission,
  session: Pick<SessionSnapshot, "kind" | "title">,
  activeTask: TaskSnapshot | null,
  agentDefinition: AgentDefinition | null
): string {
  const sections = [
    buildBaseSystemPrompt(),
    buildRuntimeContractOverlay({
      toolNames,
      workspaceRoot,
      accessPermission
    }),
    buildSessionTaskOverlay(session, activeTask, agentDefinition)
  ];
  if (session.kind === "sidechain" && agentDefinition) {
    sections.push([
      "# Delegated Agent Instructions",
      agentDefinition.systemPrompt,
      `When to use this agent: ${agentDefinition.whenToUse}`
    ].join("\n\n"));
  }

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
  accessPermission: AppAccessPermission;
  iterationNo: number;
  session: Pick<SessionSnapshot, "kind" | "title">;
  activeTask: TaskSnapshot | null;
  transcriptMessages: QueryProtocolMessage[];
  compaction: SessionCompactionSnapshot | null;
  contextNotes?: string[];
  agentDefinition?: AgentDefinition | null;
}): QueryTurnPrompt {
  const allowedToolNames =
    input.session.kind === "sidechain" && input.agentDefinition
      ? new Set(input.agentDefinition.tools)
      : undefined;
  const tools = getModelToolDefinitions(allowedToolNames);
  const availableToolNames = tools.map((tool) => tool.name);
  const systemPrompt = buildQuerySystemPrompt(
    availableToolNames,
    input.workspaceRoot,
    input.accessPermission,
    input.session,
    input.activeTask,
    input.agentDefinition ?? null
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
