import { sanitizeAssistantTextForDisplay } from "@paopao/shared";
import type {
  ActiveSkillSnapshot,
  AppSettings,
  BrowserSessionSnapshot,
  SessionSnapshot,
  TaskSnapshot,
  TranscriptMessageSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import type { Logger } from "pino";
import { TaskStore } from "../persistence/TaskStore.ts";
import { SessionStore } from "../persistence/SessionStore.ts";
import { TranscriptStore } from "../persistence/TranscriptStore.ts";
import { ArtifactStore } from "../persistence/ArtifactStore.ts";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import { SubagentStore } from "../persistence/SubagentStore.ts";
import type { MemoryConsolidationPipeline } from "../memory/MemoryConsolidationPipeline.ts";
import type { WebFetchServiceLike } from "../capabilities/webFetch/types.ts";
import { getAgentDefinition, getAllowedToolsForAgent } from "../agents/AgentRegistry.ts";
import type {
  SubagentContextMode,
  SubagentExecutionMode,
  SubagentHandoff
} from "../agents/SubagentTypes.ts";
import { executeToolPlan, getToolByName, shouldPersistToolResult } from "../tooling/registry.ts";
import {
  ToolExecutionError,
  type SessionWorkingDirectories,
  type ToolExecutionOutput
} from "../tooling/types.ts";
import type { QueryLoopToolExecution } from "./types.ts";
import { repairTranscriptForRuntime } from "./transcriptProtocol.ts";
import type { ToolCallRecovery, QueryTurnTrace } from "../model/types.ts";
import { truncatePreview } from "../tooling/common.ts";
import { estimateTextTokens } from "./tokenBudget.ts";

export const DEFAULT_TOOL_RESULT_BUDGET_MAX_TOKENS = 3_000;
export const DEFAULT_TOOL_RESULT_BUDGET_MAX_CHARS = 12_000;
export const DEFAULT_TOOL_RESULT_BUDGET_HEAD_CHARS = 1_500;
export const DEFAULT_TOOL_RESULT_BUDGET_TAIL_CHARS = 500;

// 针对代码阅读 Read 工具的分级放宽预算：20,000 tokens 或 55,000 字符（包容 ReadTool 内部 50,000 字符加告警后缀）
export const READ_TOOL_BUDGET_MAX_TOKENS = 20_000;
export const READ_TOOL_BUDGET_MAX_CHARS = 55_000;
export const READ_TOOL_BUDGET_HEAD_CHARS = 25_000;
export const READ_TOOL_BUDGET_TAIL_CHARS = 5_000;

// 针对命令行 Bash 输出的专用预算配置：在编译报错、单元测试场景中，错误堆栈与断言失败几乎全部集中在末尾，因此给予尾部更大的保留配比（Tail 4,000 字符）
export const BASH_TOOL_RESULT_BUDGET_MAX_TOKENS = 4_000;
export const BASH_TOOL_RESULT_BUDGET_MAX_CHARS = 16_000;
export const BASH_TOOL_RESULT_BUDGET_HEAD_CHARS = 2_000;
export const BASH_TOOL_RESULT_BUDGET_TAIL_CHARS = 4_000;

// 保持兼容别名
export const TOOL_RESULT_BUDGET_MAX_TOKENS = DEFAULT_TOOL_RESULT_BUDGET_MAX_TOKENS;
export const TOOL_RESULT_BUDGET_HEAD_CHARS = DEFAULT_TOOL_RESULT_BUDGET_HEAD_CHARS;
export const TOOL_RESULT_BUDGET_TAIL_CHARS = DEFAULT_TOOL_RESULT_BUDGET_TAIL_CHARS;

export type ToolResultBudgetOutcome = {
  outputText: string;
  isBudgetTruncated: boolean;
  persistedArtifact: ReturnType<ArtifactStore["persistArtifact"]> | null;
  estimatedTokens: number;
  originalChars: number;
};

/**
 * 在 maxHeadChars 范围内寻找最后一个换行符，实现整行截断（Line-boundary-aware），避免把一行代码或中文字符拦腰截断
 */
function sliceLineBoundaryHead(text: string, maxHeadChars: number): string {
  if (text.length <= maxHeadChars) {
    return text;
  }
  const lastNewline = text.lastIndexOf("\n", maxHeadChars);
  if (lastNewline > maxHeadChars * 0.5) {
    return text.slice(0, lastNewline).replace(/\r$/, "");
  }
  return text.slice(0, maxHeadChars);
}

/**
 * 在 maxTailChars 范围内寻找第一个换行符，保证尾部从新的一行完整开始
 */
function sliceLineBoundaryTail(text: string, maxTailChars: number): string {
  if (text.length <= maxTailChars) {
    return text;
  }
  const startPos = text.length - maxTailChars;
  const firstNewline = text.indexOf("\n", startPos);
  if (firstNewline !== -1 && firstNewline < text.length - maxTailChars * 0.3) {
    return text.slice(firstNewline + 1);
  }
  return text.slice(startPos);
}

export function applyToolResultBudget(input: {
  rawOutputText: string;
  toolName: string;
  artifactStore: ArtifactStore;
  workspaceRoot: string;
  sessionId: string;
  existingPersisted?: ReturnType<ArtifactStore["persistArtifact"]> | null;
  mimeType?: string;
  maxTokens?: number;
  maxChars?: number;
  headChars?: number;
  tailChars?: number;
}): ToolResultBudgetOutcome {
  const isHighCapacityTool = input.toolName === "Read" || input.toolName === "BrowserInspect";
  const isBashTool = input.toolName === "Bash";
  const maxTokens =
    input.maxTokens ?? (isHighCapacityTool ? READ_TOOL_BUDGET_MAX_TOKENS : isBashTool ? BASH_TOOL_RESULT_BUDGET_MAX_TOKENS : DEFAULT_TOOL_RESULT_BUDGET_MAX_TOKENS);
  const maxChars =
    input.maxChars ?? (isHighCapacityTool ? READ_TOOL_BUDGET_MAX_CHARS : isBashTool ? BASH_TOOL_RESULT_BUDGET_MAX_CHARS : DEFAULT_TOOL_RESULT_BUDGET_MAX_CHARS);
  const headChars =
    input.headChars ?? (isHighCapacityTool ? READ_TOOL_BUDGET_HEAD_CHARS : isBashTool ? BASH_TOOL_RESULT_BUDGET_HEAD_CHARS : DEFAULT_TOOL_RESULT_BUDGET_HEAD_CHARS);
  const tailChars =
    input.tailChars ?? (isHighCapacityTool ? READ_TOOL_BUDGET_TAIL_CHARS : isBashTool ? BASH_TOOL_RESULT_BUDGET_TAIL_CHARS : DEFAULT_TOOL_RESULT_BUDGET_TAIL_CHARS);
  const originalChars = input.rawOutputText.length;
  const estimatedTokens = estimateTextTokens(input.rawOutputText);

  if ((estimatedTokens <= maxTokens && originalChars <= maxChars) || originalChars <= headChars + tailChars) {
    return {
      outputText: input.rawOutputText,
      isBudgetTruncated: false,
      persistedArtifact: input.existingPersisted ?? null,
      estimatedTokens,
      originalChars
    };
  }

  const persisted =
    input.existingPersisted ??
    input.artifactStore.persistArtifact({
      rootPath: input.workspaceRoot,
      sessionId: input.sessionId,
      mimeType: input.mimeType || "text/plain",
      artifactKind: "tool_result",
      rawOutputText: input.rawOutputText,
      preview: truncatePreview(input.rawOutputText, 800)
    });

  const totalLines = input.rawOutputText.split("\n").length;
  const head = headChars > 0 ? sliceLineBoundaryHead(input.rawOutputText, headChars) : "";
  const tail = tailChars > 0 ? sliceLineBoundaryTail(input.rawOutputText, tailChars) : "";
  const notice = `\n\n... [工具输出超出即时预算（共 ${totalLines} 行 / 约 ${estimatedTokens} tokens / ${originalChars} 字符），已自动截断。完整输出已保存至：${persisted.storageUri}。若需查阅中间具体日志，可使用 Read 工具指定 offset（起始行号，从 1 开始）和 limit（读取行数）读取该文件] ...\n\n`;
  const outputText = `${head}${notice}${tail}`;

  return {
    outputText,
    isBudgetTruncated: true,
    persistedArtifact: persisted,
    estimatedTokens,
    originalChars
  };
}

function getOptionalInputString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function getOptionalInputStringArray(input: Record<string, unknown>, key: string): string[] | undefined {
  const value = input[key];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return undefined;
  }
  const normalized = value.map((item) => item.trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : undefined;
}

function buildDelegatedTaskPrompt(input: Record<string, unknown>): string {
  const prompt = getOptionalInputString(input, "prompt") ?? "";
  const reason = getOptionalInputString(input, "reason");
  const expectedOutput = getOptionalInputString(input, "expected_output");
  const acceptanceCriteria = getOptionalInputStringArray(input, "acceptance_criteria");
  const sections = [
    prompt,
    reason ? ["委派原因", reason].join("\n") : null,
    expectedOutput ? ["期望交付", expectedOutput].join("\n") : null,
    acceptanceCriteria?.length
      ? ["验收标准", ...acceptanceCriteria.map((item) => `- ${item}`)].join("\n")
      : null
  ].filter(Boolean);

  return sections.join("\n\n");
}

type ErrorCauseDetails = {
  message: string | null;
  code: string | null;
};

function getErrorCauseDetails(error: Error): ErrorCauseDetails {
  const cause = (error as { cause?: unknown }).cause;
  if (!cause) {
    return { message: null, code: null };
  }

  if (cause instanceof Error) {
    const causeCode =
      typeof (cause as unknown as { code?: unknown }).code === "string"
        ? (cause as unknown as { code: string }).code.trim() || null
        : null;
    return {
      message: cause.message.trim() || null,
      code: causeCode
    };
  }

  if (typeof cause === "string") {
    return {
      message: cause.trim() || null,
      code: null
    };
  }

  if (typeof cause === "object" && cause !== null) {
    const message =
      typeof (cause as { message?: unknown }).message === "string"
        ? (cause as { message: string }).message.trim() || null
        : null;
    const code =
      typeof (cause as { code?: unknown }).code === "string"
        ? (cause as { code: string }).code.trim() || null
        : null;
    return { message, code };
  }

  return { message: null, code: null };
}

export function formatToolExecutionErrorForUser(error: unknown, toolName: string): string {
  if (!(error instanceof Error)) {
    return `Tool ${toolName} failed.`;
  }

  const cause = getErrorCauseDetails(error);
  if (!cause.message || cause.message === error.message) {
    return error.message;
  }

  const causeText =
    cause.code && !cause.message.includes(cause.code)
      ? `${cause.code}: ${cause.message}`
      : cause.message;
  return `${error.message}: ${causeText}`;
}

function buildToolErrorLlmContent(error: unknown): Record<string, unknown> | null {
  const base =
    error instanceof ToolExecutionError && error.llmContent
      ? { ...error.llmContent }
      : null;

  if (!(error instanceof Error)) {
    return base;
  }

  const cause = getErrorCauseDetails(error);
  if (!cause.message && !cause.code) {
    return base;
  }

  return {
    ...(base ?? {}),
    cause_message: cause.message,
    cause_code: cause.code
  };
}

type ToolExecutionPipelineOptions = {
  logger: Logger;
  getAppSettings: () => AppSettings;
  sessionStore: SessionStore;
  transcriptStore: TranscriptStore;
  taskStore: TaskStore;
  artifactStore: ArtifactStore;
  memoryStore: MemoryStore;
  memoryConsolidationPipeline: MemoryConsolidationPipeline;
  webFetchService?: WebFetchServiceLike;
  subagentStore: SubagentStore;
  onSessionUpdated: (workspaceId: string, session: SessionSnapshot) => void;
  onMessageCreated: (
    workspaceId: string,
    sessionId: string,
    message: TranscriptMessageSnapshot
  ) => void;
  onTaskUpdated: (workspaceId: string, task: TaskSnapshot) => void;
  listSkills: (workspaceRoot: string, input?: import("@paopao/shared").SkillListFilterInput) => import("@paopao/shared").SkillSnapshot[];
  loadSkill: (workspaceRoot: string, input: import("@paopao/shared").SkillContentLoadRequest) => import("@paopao/shared").SkillContentSnapshot | null;
  activateSkill: (input: {
    rootPath: string;
    workspaceId: string;
    sessionId: string;
    skillId: string;
    triggerMode: "explicit" | "suggested" | "auto" | "manual";
    selectionReasons: string[];
  }) => ActiveSkillSnapshot;
  recordSkillLoad: (input: {
    rootPath: string;
    sessionId: string;
    skillId: string;
    loadLevel: import("@paopao/shared").SkillLoadLevel;
    loadedSections?: import("@paopao/shared").SkillSectionName[];
    loadedResourcePaths?: string[];
  }) => ActiveSkillSnapshot | null;
  runSkillScript: (input: {
    workspaceRoot: string;
    sessionId: string;
    skillId: string;
    scriptPath: string;
    args?: string[];
  }) => Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
    command: string;
    cwd: string;
  }>;
  getSessionWorkingDirectories: (input: {
    workspaceRoot: string;
    sessionId: string;
    toolWorkspaceRoot?: string;
  }) => SessionWorkingDirectories;
  getBrowserSession: (workspaceRoot: string, workspaceId: string, sessionId: string) => BrowserSessionSnapshot | null;
  openBrowserPage: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    url: string;
  }) => Promise<BrowserSessionSnapshot>;
  inspectBrowserPage: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    selector?: string;
    maxChars?: number;
  }) => Promise<BrowserSessionSnapshot>;
  actOnBrowserPage: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    action: "click" | "type" | "press" | "scroll" | "select" | "wait_for";
    selector?: string;
    value?: string;
    key?: string;
    direction?: "up" | "down";
    amount?: number;
  }) => Promise<BrowserSessionSnapshot>;
  screenshotBrowserPage: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
  }) => Promise<BrowserSessionSnapshot>;
  cancelTask: (input: {
    workspaceRoot: string;
    taskId: string;
    reason?: string;
  }) => TaskSnapshot;
  createTask: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    parentTaskId?: string | null;
    title: string;
    input: string;
  }) => TaskSnapshot;
  listTasks: (input: {
    workspaceRoot: string;
    visibleOnly?: boolean;
  }) => TaskSnapshot[];
  updateTask: (input: {
    workspaceRoot: string;
    taskId: string;
    title?: string;
    status?: TaskSnapshot["status"];
    plan?: import("@paopao/shared").TaskPlanStepSnapshot[];
    latestSummary?: string | null;
    errorText?: string | null;
    resolution?: import("@paopao/shared").TaskResolutionSnapshot | null;
  }) => TaskSnapshot;
  attachFile: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    filePath: string;
    source: import("@paopao/shared").AttachmentSource;
  }) => import("@paopao/shared").AttachmentAssetSnapshot;
  spawnSubagent: (input: {
    workspace: WorkspaceSnapshot;
    parentSession: SessionSnapshot;
    delegationPrompt: string;
    taskPrompt: string;
    title?: string;
    agentType: string;
    contextMode: SubagentContextMode;
    executionMode: SubagentExecutionMode;
    reason?: string;
    expectedOutput?: string;
    acceptanceCriteria?: string[];
    metadata?: {
      memoryExtraction?: {
        sourceSessionId: string;
        location: import("../memory/types.ts").MemoryLocation;
        latestSequenceNo: number;
        memoryRoot: string;
      };
    };
  }) => Promise<{
    childSessionId: string;
    taskId: string;
    summary: string;
    status: "running" | "completed" | "failed" | "cancelled";
    handoff?: SubagentHandoff;
  }>;
};

export class ToolExecutionPipeline {
  private readonly options: ToolExecutionPipelineOptions;

  constructor(options: ToolExecutionPipelineOptions) {
    this.options = options;
  }

  private buildRecoveryInputSummary(recovery: ToolCallRecovery): string {
    switch (recovery.errorCode) {
      case "incomplete_tool_arguments":
        return `${recovery.toolName} arguments were truncated before execution`;
      case "invalid_tool_arguments":
        return `${recovery.toolName} arguments were invalid before execution`;
      case "tool_argument_normalization_failed":
        return `${recovery.toolName} arguments failed runtime validation before execution`;
      case "unsupported_tool":
        return `${recovery.toolName} is not available in this runtime`;
      default:
        return `${recovery.toolName} could not be prepared for execution`;
    }
  }

  recordRecoveredToolCallFailure(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    input: {
      recovery: ToolCallRecovery;
      thinkingBlocks?: import("@paopao/shared").TranscriptThinkingContentBlock[];
      trace: QueryTurnTrace | null;
      promptId: string | null;
    }
  ): TranscriptMessageSnapshot {
    const recoveredToolCallId = input.recovery.toolCallId ?? `recovery_${Date.now()}`;
    const modelId = input.trace?.request.modelId ?? session.modelId ?? null;
    const model = input.trace?.request.model ?? null;
    const thinkingEffort =
      input.trace?.request.thinkingEffort ?? session.thinkingEffort ?? null;
    const toolUseMessage = this.appendMessage(workspace, session.id, {
      role: "assistant",
      kind: "tool_use",
      content: [
        ...(input.thinkingBlocks ?? []),
        {
          type: "tool_use",
          id: recoveredToolCallId,
          name: input.recovery.toolName,
          input: {
            _recovered_tool_call_failure: input.recovery.errorCode
          }
        }
      ],
      contentText: "",
      metadata: {
        toolCallId: recoveredToolCallId,
        toolName: input.recovery.toolName,
        input: {
          _recovered_tool_call_failure: input.recovery.errorCode
        },
        inputSummary: this.buildRecoveryInputSummary(input.recovery),
        modelId,
        model,
        thinkingEffort,
        trace: input.trace
      },
      contentJson: {
        toolCallId: recoveredToolCallId,
        toolName: input.recovery.toolName,
        input: {
          _recovered_tool_call_failure: input.recovery.errorCode
        },
        inputSummary: this.buildRecoveryInputSummary(input.recovery),
        modelId,
        model,
        thinkingEffort,
        trace: input.trace
      },
      isSidechain: session.kind === "sidechain",
      taskId: session.taskId,
      promptId: input.promptId
    });

    this.updateSession(workspace, session.id, {
      lastMessageAt: toolUseMessage.createdAt,
      status: "executing_tool",
      latestToolCallId: recoveredToolCallId,
      latestToolName: input.recovery.toolName as SessionSnapshot["latestToolName"],
      messageCount: toolUseMessage.sequenceNo
    });

    const errorMessage = this.appendMessage(workspace, session.id, {
      role: "user",
      kind: "error",
      content: [
        {
          type: "tool_result",
          tool_use_id: recoveredToolCallId,
          tool_name: input.recovery.toolName,
          content: input.recovery.errorText,
          is_error: true
        }
      ],
      contentText: input.recovery.errorText,
      metadata: {
        toolCallId: recoveredToolCallId,
        toolName: input.recovery.toolName,
        code: input.recovery.errorCode,
        llmContent: {
          retryable: input.recovery.retryable,
          finish_reason: input.recovery.finishReason,
          partial_arguments_json: truncatePreview(input.recovery.argumentsJson, 600)
        }
      },
      contentJson: {
        toolCallId: recoveredToolCallId,
        toolName: input.recovery.toolName,
        code: input.recovery.errorCode,
        llmContent: {
          retryable: input.recovery.retryable,
          finish_reason: input.recovery.finishReason,
          partial_arguments_json: truncatePreview(input.recovery.argumentsJson, 600)
        }
      },
      isSidechain: session.kind === "sidechain",
      taskId: session.taskId,
      promptId: input.promptId
    });

    this.updateSession(workspace, session.id, {
      lastMessageAt: errorMessage.createdAt,
      status: "retrying",
      messageCount: errorMessage.sequenceNo
    });

    return errorMessage;
  }

  private getToolUseNarration(execution: QueryLoopToolExecution): string {
    const assistantText = execution.assistantText?.trim() ?? "";
    if (!assistantText || assistantText.length > 400) {
      return "";
    }

    return sanitizeAssistantTextForDisplay(assistantText, true) ?? "";
  }

  repairTranscript(workspace: WorkspaceSnapshot, sessionId: string) {
    const messages = this.options.transcriptStore.listMessages(workspace.id, sessionId);
    const repaired = repairTranscriptForRuntime({
      transcriptStore: this.options.transcriptStore,
      workspace,
      sessionId,
      messages
    });

    for (const message of repaired.appendedMessages) {
      this.options.onMessageCreated(workspace.id, sessionId, message);
    }

    return repaired;
  }

  appendToolUse(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution,
    promptId: string | null
  ): TranscriptMessageSnapshot {
    const narration = this.getToolUseNarration(execution);
    const contentBlocks: NonNullable<TranscriptMessageSnapshot["content"]> = [
      ...(execution.thinkingBlocks ?? []),
      ...(narration
        ? [
            {
              type: "text" as const,
              text: narration
            }
          ]
        : []),
      {
        type: "tool_use" as const,
        id: execution.toolCallId,
        name: execution.plan.toolName,
        input: execution.plan.input
      }
    ];
    const modelId = execution.trace?.request.modelId ?? session.modelId ?? null;
    const model = execution.trace?.request.model ?? null;
    const thinkingEffort =
      execution.trace?.request.thinkingEffort ?? session.thinkingEffort ?? null;
    const toolUseMessage = this.appendMessage(workspace, session.id, {
      role: "assistant",
      kind: "tool_use",
      thought: execution.thought ?? null,
      content: contentBlocks,
      contentText: narration,
      metadata: {
        toolCallId: execution.toolCallId,
        toolName: execution.plan.toolName,
        input: execution.plan.input,
        inputSummary: execution.plan.inputSummary,
        modelId,
        model,
        thinkingEffort,
        trace: execution.trace ?? null
      },
      contentJson: {
        toolCallId: execution.toolCallId,
        toolName: execution.plan.toolName,
        input: execution.plan.input,
        inputSummary: execution.plan.inputSummary,
        modelId,
        model,
        thinkingEffort,
        trace: execution.trace ?? null
      },
      isSidechain: session.kind === "sidechain",
      taskId: session.taskId,
      promptId
    });

    this.updateSession(workspace, session.id, {
      lastMessageAt: toolUseMessage.createdAt,
      status: execution.plan.toolName === "Subagent" ? "retrying" : "executing_tool",
      latestToolCallId: execution.toolCallId,
      latestToolName: execution.plan.toolName,
      messageCount: toolUseMessage.sequenceNo
    });

    return toolUseMessage;
  }

  async executePrepared(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution,
    promptId: string | null,
    signal?: AbortSignal
  ): Promise<"success" | "requires_action" | "error"> {
    const startedAt = Date.now();
    try {
      signal?.throwIfAborted();
      const { agentType, toolWorkspaceRoot } = this.resolveSidechainContext(workspace, session);
      const sessionWorkingDirectories = this.options.getSessionWorkingDirectories({
        workspaceRoot: workspace.id,
        sessionId: session.id,
        toolWorkspaceRoot
      });
      if (session.kind === "sidechain") {
        const allowedTools = getAllowedToolsForAgent(agentType);
        if (!allowedTools.has(execution.plan.toolName)) {
          throw new ToolExecutionError(
            `Tool ${execution.plan.toolName} is not available to ${agentType} agents.`,
            {
              code: "tool_not_allowed",
              llmContent: {
                agent_type: agentType,
                allowed_tools: [...allowedTools]
              }
            }
          );
        }
      }

      // transcriptMessages is only consumed by Edit/Write (to check "must read
      // before edit"). Loading the full transcript for every tool execution is
      // wasteful -- load it lazily on first access instead.
      const transcriptStore = this.options.transcriptStore;
      let transcriptMessagesCache: TranscriptMessageSnapshot[] | undefined;
      const executionContext = {
        workspaceRoot: toolWorkspaceRoot,
        workspaceRoots: workspace.folders.map((f) => f.path),
        defaultCwd: workspace.folders.find((f) => f.id === workspace.defaultFolderId)?.path ?? toolWorkspaceRoot,
        workspaceId: workspace.id,
        accessPermission: this.options.getAppSettings().accessPermission,
        allowedRoots: [
          ...new Set([
            ...sessionWorkingDirectories.allowedRoots,
            ...workspace.folders.map((f) => f.path)
          ])
        ],
        sessionDataDir: sessionWorkingDirectories.sessionDataDir,
        sessionOutputDir: sessionWorkingDirectories.sessionOutputDir,
        sessionScratchDir: sessionWorkingDirectories.sessionScratchDir,
        appSettings: this.options.getAppSettings(),
        sessionId: session.id,
        signal,
        agentType,
        memoryStore: this.options.memoryStore,
        memoryConsolidationPipeline: this.options.memoryConsolidationPipeline,
        webFetchService: this.options.webFetchService,
        taskStore: this.options.taskStore,
        subagentStore: this.options.subagentStore,
        listSkills: (workspaceRoot: string, input?: import("@paopao/shared").SkillListFilterInput) =>
          this.options.listSkills(workspaceRoot, input),
        loadSkill: (workspaceRoot: string, input: import("@paopao/shared").SkillContentLoadRequest) =>
          this.options.loadSkill(workspaceRoot, input),
        activateSkill: this.options.activateSkill,
        recordSkillLoad: this.options.recordSkillLoad,
        runSkillScript: this.options.runSkillScript,
        getBrowserSession: (workspaceRoot: string, workspaceId: string, sessionId: string) =>
          this.options.getBrowserSession(workspaceRoot, workspaceId, sessionId),
        openBrowserPage: this.options.openBrowserPage,
        inspectBrowserPage: this.options.inspectBrowserPage,
        actOnBrowserPage: this.options.actOnBrowserPage,
        screenshotBrowserPage: this.options.screenshotBrowserPage,
        cancelTask: this.options.cancelTask,
        createTask: this.options.createTask,
        listTasks: this.options.listTasks,
        updateTask: this.options.updateTask,
        attachFile: this.options.attachFile,
        get transcriptMessages(): TranscriptMessageSnapshot[] | undefined {
          if (!transcriptMessagesCache) {
            transcriptMessagesCache = transcriptStore.listMessages(
              workspace.id,
              session.id
            );
          }
          return transcriptMessagesCache;
        }
      };
      const tool = getToolByName(execution.plan.toolName);
      const validation = await tool.validateInput?.(execution.plan.input, executionContext);
      if (validation && validation.result === false) {
        throw new ToolExecutionError(validation.message, {
          code: validation.code ?? "tool_validation_failed",
          llmContent: validation.llmContent
        });
      }

      this.options.logger.info(
        {
          sessionId: session.id,
          workspaceId: workspace.id,
          promptId,
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          inputSummary: execution.plan.inputSummary,
          agentType
        },
        "Tool execution started"
      );
      const result =
        execution.plan.toolName === "Subagent"
          ? await this.executeSubagentPlan(workspace, session, execution)
          : await executeToolPlan(execution.plan, executionContext);
      signal?.throwIfAborted();
      let persisted = this.persistToolResultIfNeeded(
        workspace,
        session,
        execution,
        result
      );

      const budget = applyToolResultBudget({
        rawOutputText: result.rawOutputText,
        toolName: execution.plan.toolName,
        artifactStore: this.options.artifactStore,
        workspaceRoot: workspace.id,
        sessionId: session.id,
        existingPersisted: persisted,
        mimeType: result.mimeType
      });

      if (budget.persistedArtifact) {
        persisted = budget.persistedArtifact;
      }

      const finalOutputText = budget.outputText;
      const previewText = budget.isBudgetTruncated
        ? truncatePreview(budget.outputText, 800)
        : result.preview;

      const toolResultMessage = this.appendMessage(workspace, session.id, {
        role: "user",
        kind: "tool_result",
        content: [
          {
            type: "tool_result",
            tool_use_id: execution.toolCallId,
            tool_name: execution.plan.toolName,
            content: finalOutputText
          }
        ],
        contentText: previewText,
        metadata: {
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          display: result.display ?? null,
          budgetTruncated: budget.isBudgetTruncated,
          originalChars: budget.originalChars,
          estimatedTokens: budget.estimatedTokens,
          llmContent: persisted
            ? ("buildPersistedLlmContent" in result &&
              typeof result.buildPersistedLlmContent === "function"
                ? result.buildPersistedLlmContent(persisted)
                : result.llmContent)
            : result.llmContent,
          artifact:
            persisted
              ? {
                  artifactId: persisted.artifactId,
                  path: persisted.storageUri,
                  sizeBytes: persisted.sizeBytes,
                  artifactKind: persisted.artifactKind
                }
              : null
        },
        contentJson: {
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          display: result.display ?? null,
          budgetTruncated: budget.isBudgetTruncated,
          originalChars: budget.originalChars,
          estimatedTokens: budget.estimatedTokens,
          llmContent: persisted
            ? ("buildPersistedLlmContent" in result &&
              typeof result.buildPersistedLlmContent === "function"
                ? result.buildPersistedLlmContent(persisted)
                : result.llmContent)
            : result.llmContent,
          artifact:
            persisted
              ? {
                  artifactId: persisted.artifactId,
                  path: persisted.storageUri,
                  sizeBytes: persisted.sizeBytes,
                  artifactKind: persisted.artifactKind
                }
              : null
        },
        isSidechain: session.kind === "sidechain",
        taskId: session.taskId,
        promptId
      });

      this.updateSession(workspace, session.id, {
        lastMessageAt: toolResultMessage.createdAt,
        status: result.contextModifier?.requiresAction ? "requires_action" : "retrying",
        messageCount: toolResultMessage.sequenceNo
      });

      let lastAppendedMessage = toolResultMessage;
      for (const extraMessage of result.newMessages ?? []) {
        lastAppendedMessage = this.appendMessage(workspace, session.id, {
          ...extraMessage,
          isSidechain: session.kind === "sidechain",
          taskId: session.taskId,
          promptId
        });
      }

      if (lastAppendedMessage.id !== toolResultMessage.id) {
        this.updateSession(workspace, session.id, {
          lastMessageAt: lastAppendedMessage.createdAt,
          messageCount: lastAppendedMessage.sequenceNo
        });
      }

      this.options.logger.info(
        {
          sessionId: session.id,
          workspaceId: workspace.id,
          promptId,
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          durationMs: Date.now() - startedAt,
          requiresAction: Boolean(result.contextModifier?.requiresAction),
          persistedArtifactId: persisted?.artifactId ?? null,
          resultMessageId: toolResultMessage.id
        },
        "Tool execution completed"
      );
      return result.contextModifier?.requiresAction ? "requires_action" : "success";
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      this.options.logger.warn(
        {
          err: error,
          sessionId: session.id,
          workspaceId: workspace.id,
          promptId,
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          durationMs: Date.now() - startedAt
        },
        "Tool execution failed"
      );
      const errorMessage = this.appendMessage(workspace, session.id, {
        role: "user",
        kind: "error",
        content: [
          {
            type: "tool_result",
            tool_use_id: execution.toolCallId,
            tool_name: execution.plan.toolName,
            content: formatToolExecutionErrorForUser(error, execution.plan.toolName),
            is_error: true
          }
        ],
        contentText: formatToolExecutionErrorForUser(error, execution.plan.toolName),
        metadata: {
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          code: error instanceof ToolExecutionError ? error.code : "tool_failed",
          llmContent: buildToolErrorLlmContent(error)
        },
        contentJson: {
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          code: error instanceof ToolExecutionError ? error.code : "tool_failed",
          llmContent: buildToolErrorLlmContent(error)
        },
        isSidechain: session.kind === "sidechain",
        taskId: session.taskId,
        promptId
      });

      this.updateSession(workspace, session.id, {
        lastMessageAt: errorMessage.createdAt,
        status: "retrying",
        messageCount: errorMessage.sequenceNo
      });

      return "error";
    }
  }

  skipPreparedExecution(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution,
    promptId: string | null,
    reason: "requires_action" | "error",
    options?: {
      appendToolUse?: boolean;
    }
  ): TranscriptMessageSnapshot {
    if (options?.appendToolUse !== false) {
      const modelId = execution.trace?.request.modelId ?? session.modelId ?? null;
      const model = execution.trace?.request.model ?? null;
      const thinkingEffort =
        execution.trace?.request.thinkingEffort ?? session.thinkingEffort ?? null;
      const toolUseMessage = this.appendMessage(workspace, session.id, {
        role: "assistant",
        kind: "tool_use",
        content: [
          ...(execution.thinkingBlocks ?? []),
          {
            type: "tool_use",
            id: execution.toolCallId,
            name: execution.plan.toolName,
            input: execution.plan.input
          }
        ],
        contentText: "",
        metadata: {
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          input: execution.plan.input,
          inputSummary: execution.plan.inputSummary,
          modelId,
          model,
          thinkingEffort,
          trace: execution.trace ?? null
        },
        contentJson: {
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          input: execution.plan.input,
          inputSummary: execution.plan.inputSummary,
          modelId,
          model,
          thinkingEffort,
          trace: execution.trace ?? null
        },
        isSidechain: session.kind === "sidechain",
        taskId: session.taskId,
        promptId
      });

      this.updateSession(workspace, session.id, {
        lastMessageAt: toolUseMessage.createdAt,
        status: reason === "requires_action" ? "requires_action" : "retrying",
        latestToolCallId: execution.toolCallId,
        latestToolName: execution.plan.toolName,
        messageCount: toolUseMessage.sequenceNo
      });
    }

    const skippedMessage = this.appendMessage(workspace, session.id, {
      role: "user",
      kind: "tool_result",
      content: [
        {
          type: "tool_result",
          tool_use_id: execution.toolCallId,
          tool_name: execution.plan.toolName,
          content:
            reason === "requires_action"
              ? `Skipped ${execution.plan.toolName} because a previous tool call requires user action.`
              : `Skipped ${execution.plan.toolName} because a previous tool call in the same turn failed.`
        }
      ],
      contentText:
        reason === "requires_action"
          ? `Skipped ${execution.plan.toolName} because a previous tool call requires user action.`
          : `Skipped ${execution.plan.toolName} because a previous tool call in the same turn failed.`,
      metadata: {
        toolCallId: execution.toolCallId,
        toolName: execution.plan.toolName,
        skipped: true,
        reason
      },
      contentJson: {
        toolCallId: execution.toolCallId,
        toolName: execution.plan.toolName,
        skipped: true,
        reason
      },
      isSidechain: session.kind === "sidechain",
      taskId: session.taskId,
      promptId
    });

    this.updateSession(workspace, session.id, {
      lastMessageAt: skippedMessage.createdAt,
      status: reason === "requires_action" ? "requires_action" : "retrying",
      messageCount: skippedMessage.sequenceNo
    });

    return skippedMessage;
  }

  private async executeSubagentPlan(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution
  ): Promise<ToolExecutionOutput> {
    const prompt = buildDelegatedTaskPrompt(execution.plan.input);
    const delegationPrompt = getOptionalInputString(execution.plan.input, "prompt") ?? "";
    const title =
      typeof execution.plan.input.title === "string" ? execution.plan.input.title : undefined;
    const agentType = getAgentDefinition(
      typeof execution.plan.input.agent_type === "string"
        ? execution.plan.input.agent_type
        : null
    ).agentType;
    const contextMode = typeof execution.plan.input.context_mode === "string"
      ? execution.plan.input.context_mode as SubagentContextMode
      : "summary";
    const executionMode = typeof execution.plan.input.execution_mode === "string"
      ? execution.plan.input.execution_mode as SubagentExecutionMode
      : "sync";
    const reason = getOptionalInputString(execution.plan.input, "reason");
    const expectedOutput = getOptionalInputString(execution.plan.input, "expected_output");
    const acceptanceCriteria = getOptionalInputStringArray(
      execution.plan.input,
      "acceptance_criteria"
    );
    const sidechain = await this.options.spawnSubagent({
      workspace,
      parentSession: session,
      delegationPrompt,
      taskPrompt: prompt,
      title,
      agentType,
      contextMode,
      executionMode,
      reason,
      expectedOutput,
      acceptanceCriteria
    });
    const task = this.options.taskStore.getTask(workspace.id, sidechain.taskId);
    if (task) {
      this.options.onTaskUpdated(workspace.id, task);
    }

    if (sidechain.status === "running") {
      const preview = `Started ${agentType} background task ${sidechain.taskId}. Use TaskRead to check status.`;
      return {
        rawOutputText: preview,
        preview,
        mimeType: "application/json",
        artifactKind: "task" as const,
        contextModifier: {
          latestSummary: preview
        },
        llmContent: {
          status: sidechain.status,
          child_session_id: sidechain.childSessionId,
          agent_type: agentType,
          task_id: sidechain.taskId,
          summary: sidechain.summary
        }
      };
    }

    return {
      rawOutputText: sidechain.summary,
      preview: sidechain.summary,
      mimeType: "text/plain",
      artifactKind: "task" as const,
      contextModifier: {
        latestSummary: sidechain.summary
      },
      llmContent: {
        child_session_id: sidechain.childSessionId,
        agent_type: agentType,
        task_id: sidechain.taskId,
        summary: sidechain.summary,
        handoff: sidechain.handoff ?? null
      }
    };
  }

  private resolveSidechainContext(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot
  ): { agentType: string; toolWorkspaceRoot: string } {
    if (session.kind !== "sidechain") {
      return { agentType: "primary", toolWorkspaceRoot: workspace.rootPath };
    }

    // Read the sidechain metadata once and derive both the agent type and the
    // tool workspace root from it (previously these were two separate methods
    // that each called readMetadata).
    const metadata = session.parentSessionId
      ? this.options.subagentStore.readMetadata(workspace.id, session.parentSessionId, session.id)
      : null;
    const agentType = getAgentDefinition(metadata?.agentType).agentType;
    const toolWorkspaceRoot =
      agentType === "memory-extractor"
        ? (metadata?.memoryExtraction?.memoryRoot ?? workspace.rootPath)
        : workspace.rootPath;
    return { agentType, toolWorkspaceRoot };
  }

  private appendMessage(
    workspace: WorkspaceSnapshot,
    sessionId: string,
    input: {
      role: TranscriptMessageSnapshot["role"];
      kind: TranscriptMessageSnapshot["kind"];
      thought?: string | null;
      content?: TranscriptMessageSnapshot["content"];
      metadata?: Record<string, unknown>;
      contentText?: string;
      contentJson?: Record<string, unknown>;
      attachments?: TranscriptMessageSnapshot["attachments"];
      isSidechain?: boolean;
      taskId?: string | null;
      promptId?: string | null;
    }
  ): TranscriptMessageSnapshot {
    const message = this.options.transcriptStore.appendMessage(workspace.id, sessionId, {
      ...input,
      content: input.content ?? undefined
    });
    this.options.onMessageCreated(workspace.id, sessionId, message);
    return message;
  }

  private persistToolResultIfNeeded(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution,
    result: Awaited<ReturnType<typeof executeToolPlan>>
  ) {
    if (
      !result.artifactKind ||
      !("buildPersistedLlmContent" in result) ||
      typeof result.buildPersistedLlmContent !== "function" ||
      !shouldPersistToolResult(execution.plan.toolName, result.rawOutputText)
    ) {
      return null;
    }

    return this.options.artifactStore.persistArtifact({
      rootPath: workspace.id,
      sessionId: session.id,
      mimeType: result.mimeType,
      artifactKind: result.artifactKind,
      rawOutputText: result.rawOutputText,
      preview: result.preview
    });
  }

  private updateSession(
    workspace: WorkspaceSnapshot,
    sessionId: string,
    update: {
      status?: SessionSnapshot["status"];
      lastMessageAt?: string | null;
      messageCount?: number;
      latestToolCallId?: string | null;
      latestToolName?: SessionSnapshot["latestToolName"];
    }
  ): SessionSnapshot {
    const nextSession = this.options.sessionStore.updateSession(workspace.id, sessionId, update);
    this.options.onSessionUpdated(workspace.id, nextSession);
    return nextSession;
  }
}
