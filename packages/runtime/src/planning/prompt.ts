import type { SessionCompactionSnapshot, TranscriptMessageSnapshot } from "@paopao/shared";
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

function buildQuerySystemPrompt(toolNames: string[], workspaceRoot: string): string {
  return [
    "You are the assistant execution engine for paopaobot.",
    "Operate as a transcript-driven coding agent.",
    "Continue the existing transcript faithfully.",
    "Prefer tool_use when more information or action is required.",
    "If the transcript already contains enough information to answer, respond directly with assistant text.",
    "Use absolute paths for file-oriented tools.",
    "Use Read for exact file contents.",
    "Use Grep to search before reading multiple files.",
    "Use Bash for terminal-native work such as build, test, git, and inspection.",
    "Return at most one tool call in a turn.",
    "Do not invent tool results.",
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
      compaction.summaryText
    ].join("\n")
  };
}

export function buildQueryTurnPrompt(input: {
  workspaceRoot: string;
  iterationNo: number;
  transcriptMessages: QueryProtocolMessage[];
  compaction: SessionCompactionSnapshot | null;
}): QueryTurnPrompt {
  const tools = getModelToolDefinitions();
  const availableToolNames = tools.map((tool) => tool.name);
  const systemPrompt = buildQuerySystemPrompt(availableToolNames, input.workspaceRoot);
  const queryMessages: QueryProtocolMessage[] = [
    {
      role: "system",
      content: systemPrompt
    }
  ];

  if (input.compaction) {
    queryMessages.push(buildCompactionPrelude(input.compaction));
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
