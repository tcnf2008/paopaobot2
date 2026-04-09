import type { SessionSnapshot, TranscriptMessageSnapshot } from "@paopao/shared";
import type { QueryProtocolMessage } from "./prompt.ts";
import type { SessionMemorySnapshot } from "../persistence/SessionMemoryStore.ts";

const SESSION_MEMORY_SYSTEM_PROMPT = [
  "你要为软件代理维护简洁的 session memory。",
  "只返回 markdown，并严格使用要求中的 section header。",
  "保留能支撑任务连续推进的持久信息：当前状态、用户意图、相关文件、命令、已查阅的外部来源、修正记录和未解决问题。",
  "不要提及这套记忆维护流程。不要输出 markdown code fence。"
].join(" ");

export function buildSessionMemoryMarkdown(input: {
  title: string;
  currentState: string[];
  taskSpec: string[];
  filesAndFunctions: string[];
  activeSkills: string[];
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
    section("Active Skills", input.activeSkills),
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
  const activeSkills: string[] = [];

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
      const skillId =
        typeof inputJson.skill_id === "string"
          ? inputJson.skill_id
          : typeof inputJson.skillId === "string"
            ? inputJson.skillId
            : null;
      if (skillId && (toolName === "SkillLoad" || toolName === "SkillRun" || toolName === "SkillList")) {
        activeSkills.push(`${skillId} via ${toolName}`);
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
    activeSkills: takeUnique(activeSkills, 8),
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
        `Session 标题：${input.session.title}。`,
        `Session 类型：${input.session.kind}。`,
        `请更新 session memory，使其覆盖到 sequence ${input.upToSequenceNo} 的 transcript 消息。`,
        "严格使用以下 markdown sections：",
        "# Session Title",
        "# Current State",
        "# Task Specification",
        "# Files and Functions",
        "# Active Skills",
        "# Workflow",
        "# Errors and Corrections",
        "# Open Questions",
        "# Worklog",
        "",
        "如果 WebSearch 或 WebFetch 对任务有影响，在它们仍然相关时，要保留精确的查询词、URL、页面标题或来源域名。不要写成“查过了”这种模糊描述。",
        "只记录那些对后续继续工作仍然重要的来源。",
        "如果本轮或近期上下文依赖了 skill，要保留仍然影响执行方式的 skill 名称、加载层级和关键约束。",
        "",
        "项目 memory manifest（MEMORY.md）：",
        input.projectMemoryManifest?.trim() || "(无)",
        "",
        "现有 session memory：",
        input.existingMemory?.content ?? "(尚无)"
      ].join("\n")
    },
    ...input.messages,
    {
      role: "user",
      content:
        "现在返回更新后的 session memory。保持紧凑、具体，并便于后续继续推进。"
    }
  ];
}
