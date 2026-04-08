import type { SessionSnapshot, TranscriptMessageSnapshot } from "@paopao/shared";
import type { QueryProtocolMessage } from "./prompt.ts";
import type { SessionMemorySnapshot } from "../persistence/SessionMemoryStore.ts";

const SESSION_MEMORY_SYSTEM_PROMPT = [
  "You maintain concise session memory for a software agent.",
  "Return markdown only, with the exact section headers requested.",
  "Preserve durable task continuity: current state, user intent, relevant files, commands, corrections, and open issues.",
  "Do not mention this note-taking process. Do not include markdown fences."
].join(" ");

export function buildSessionMemoryMarkdown(input: {
  title: string;
  currentState: string[];
  taskSpec: string[];
  filesAndFunctions: string[];
  workflow: string[];
  errorsAndCorrections: string[];
  openQuestions: string[];
  worklog: string[];
}): string {
  function section(title: string, items: string[]): string {
    const body = items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- None yet.";
    return [`# ${title}`, body].join("\n");
  }

  return [
    "# Session Title",
    input.title.trim() || "Untitled session",
    section("Current State", input.currentState),
    section("Task Specification", input.taskSpec),
    section("Files and Functions", input.filesAndFunctions),
    section("Workflow", input.workflow),
    section("Errors and Corrections", input.errorsAndCorrections),
    section("Open Questions", input.openQuestions),
    section("Worklog", input.worklog)
  ].join("\n\n");
}

function normalize(value: string, maxChars = 220): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 3).trim()}...` : normalized;
}

function takeUnique(items: string[], limit = 10): string[] {
  return [...new Set(items.filter(Boolean))].slice(-1 * limit);
}

export function deriveFallbackSessionMemory(input: {
  session: Pick<SessionSnapshot, "title">;
  messages: TranscriptMessageSnapshot[];
  existingMemory: SessionMemorySnapshot | null;
}): string {
  const userRequests: string[] = [];
  const assistantUpdates: string[] = [];
  const toolActions: string[] = [];
  const files: string[] = [];
  const errors: string[] = [];

  for (const message of input.messages) {
    const text = normalize(message.contentText);
    if (!text) {
      continue;
    }

    if (message.role === "user" && message.kind === "text") {
      userRequests.push(text);
    }
    if (message.role === "assistant" && ["text", "status"].includes(message.kind)) {
      assistantUpdates.push(text);
    }
    if (message.kind === "tool_use") {
      const toolName =
        typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : "tool";
      toolActions.push(`${toolName}: ${text}`);
      const inputJson =
        message.contentJson?.input && typeof message.contentJson.input === "object"
          ? (message.contentJson.input as Record<string, unknown>)
          : {};
      const filePath = typeof inputJson.file_path === "string" ? inputJson.file_path : null;
      if (filePath) {
        files.push(filePath);
      }
    }
    if (message.kind === "error") {
      errors.push(text);
    }
  }

  const latestAssistant = assistantUpdates.at(-1);
  return buildSessionMemoryMarkdown({
    title: input.session.title,
    currentState: takeUnique([
      latestAssistant ?? input.existingMemory?.content.split("\n").find((line) => line.trim()) ?? ""
    ], 3),
    taskSpec: takeUnique(userRequests, 8),
    filesAndFunctions: takeUnique(files, 10),
    workflow: takeUnique(toolActions, 10),
    errorsAndCorrections: takeUnique(errors, 8),
    openQuestions: [],
    worklog: takeUnique([...assistantUpdates, ...toolActions], 12)
  });
}

export function buildSessionMemoryUpdatePrompt(input: {
  session: Pick<SessionSnapshot, "title" | "kind">;
  existingMemory: SessionMemorySnapshot | null;
  projectMemoryManifest: string | null;
  messages: QueryProtocolMessage[];
  upToSequenceNo: number;
}): QueryProtocolMessage[] {
  return [
    {
      role: "system",
      content: SESSION_MEMORY_SYSTEM_PROMPT
    },
    {
      role: "user",
      content: [
        `Session title: ${input.session.title}.`,
        `Session kind: ${input.session.kind}.`,
        `Update the session memory so it covers transcript messages through sequence ${input.upToSequenceNo}.`,
        "Use exactly these markdown sections:",
        "# Session Title",
        "# Current State",
        "# Task Specification",
        "# Files and Functions",
        "# Workflow",
        "# Errors and Corrections",
        "# Open Questions",
        "# Worklog",
        "",
        "Project memory manifest (MEMORY.md):",
        input.projectMemoryManifest?.trim() || "(none)",
        "",
        "Existing session memory:",
        input.existingMemory?.content ?? "(none yet)"
      ].join("\n")
    },
    ...input.messages,
    {
      role: "user",
      content:
        "Return the updated session memory now. Keep it compact, specific, and continuation-oriented."
    }
  ];
}
