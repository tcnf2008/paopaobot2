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
import { executeToolPlan, getToolByName, isDynamicTool, shouldPersistToolResult } from "../tooling/registry.ts";
import {
  ToolExecutionError,
  type SessionWorkingDirectories
} from "../tooling/types.ts";
import type { QueryLoopToolExecution } from "./types.ts";
import { repairTranscriptForRuntime } from "./transcriptProtocol.ts";
import type { ToolCallRecovery, QueryTurnTrace } from "../model/types.ts";
import { truncatePreview } from "../tooling/common.ts";
import { estimateTextTokens } from "./tokenBudget.ts";
import { LifecycleHookRegistry } from "../hooks/LifecycleHookRegistry.ts";
import { evaluateToolPermissionPolicy } from "../security/PermissionPolicyEngine.ts";

export const DEFAULT_TOOL_RESULT_BUDGET_MAX_TOKENS = 3_000;
export const DEFAULT_TOOL_RESULT_BUDGET_MAX_CHARS = 12_000;
export const DEFAULT_TOOL_RESULT_BUDGET_HEAD_CHARS = 1_500;
export const DEFAULT_TOOL_RESULT_BUDGET_TAIL_CHARS = 500;

// 针对代码阅读 Read / BrowserInspect 工具的分级放宽预算：20,000 tokens 或 55,000 字符（包容 ReadTool 内部 50,000 字符加告警后缀）
export const READ_TOOL_BUDGET_MAX_TOKENS = 20_000;
export const READ_TOOL_BUDGET_MAX_CHARS = 55_000;
export const READ_TOOL_BUDGET_HEAD_CHARS = 25_000;
export const READ_TOOL_BUDGET_TAIL_CHARS = 5_000;

// 针对知识密集型工具（Subagent/SkillLoad/WebFetch/WebSearch/Grep）的放宽预算，
// 避免中文场景（0.75 tokens/char）下 4,000 字即触发默认 3,000 tokens 截断导致核心信息被腰斩
export const RICH_CONTENT_TOOL_BUDGET_MAX_TOKENS = 10_000;
export const RICH_CONTENT_TOOL_BUDGET_MAX_CHARS = 32_000;
export const RICH_CONTENT_TOOL_BUDGET_HEAD_CHARS = 12_000;
export const RICH_CONTENT_TOOL_BUDGET_TAIL_CHARS = 3_000;

const RICH_CONTENT_TOOL_NAMES = new Set([
  "Subagent",
  "SkillLoad",
  "WebFetch",
  "WebSearch",
  "Grep"
]);

// 针对命令行 Bash 输出的专用预算配置：在编译报错、单元测试场景中，错误堆栈与断言失败几乎全部集中在末尾，因此给予尾部更大的保留配比（Tail 4,000 字符）
export const BASH_TOOL_RESULT_BUDGET_MAX_TOKENS = 4_000;
export const BASH_TOOL_RESULT_BUDGET_MAX_CHARS = 16_000;
export const BASH_TOOL_RESULT_BUDGET_HEAD_CHARS = 2_000;
export const BASH_TOOL_RESULT_BUDGET_TAIL_CHARS = 4_000;

// 保持兼容别名
export const TOOL_RESULT_BUDGET_MAX_TOKENS = DEFAULT_TOOL_RESULT_BUDGET_MAX_TOKENS;
export const TOOL_RESULT_BUDGET_HEAD_CHARS = DEFAULT_TOOL_RESULT_BUDGET_HEAD_CHARS;
export const TOOL_RESULT_BUDGET_TAIL_CHARS = DEFAULT_TOOL_RESULT_BUDGET_TAIL_CHARS;

// 单轮并行工具结果聚合预算上限，防止同轮并发多个高容量工具瞬间打爆上下文窗口
export const DEFAULT_TURN_AGGREGATE_TOOL_BUDGET_TOKENS = 32_000;

// 管线级统一工具超时兜底（长耗时工具默认 5 分钟，其余默认 2 分钟）
export const DEFAULT_TOOL_EXECUTION_TIMEOUT_MS = 120_000;
export const LONG_RUNNING_TOOL_EXECUTION_TIMEOUT_MS = 300_000;

const LONG_RUNNING_TOOL_NAMES = new Set([
  "Bash",
  "Subagent",
  "SkillRun",
  "BrowserOpen",
  "BrowserInspect",
  "BrowserAction",
  "BrowserScreenshot",
  "WebFetch",
  "WebSearch"
]);

export function getDefaultToolTimeoutMs(toolName: string): number {
  const envOverride = process.env.PAOPAO_TOOL_TIMEOUT_MS
    ? Number.parseInt(process.env.PAOPAO_TOOL_TIMEOUT_MS, 10)
    : Number.NaN;
  if (Number.isFinite(envOverride) && envOverride > 0) {
    return envOverride;
  }
  return LONG_RUNNING_TOOL_NAMES.has(toolName)
    ? LONG_RUNNING_TOOL_EXECUTION_TIMEOUT_MS
    : DEFAULT_TOOL_EXECUTION_TIMEOUT_MS;
}

export type ToolResultBudgetOutcome = {
  outputText: string;
  isBudgetTruncated: boolean;
  persistedArtifact: ReturnType<ArtifactStore["persistArtifact"]> | null;
  estimatedTokens: number;
  originalChars: number;
};

export type PreparedToolExecutionResult =
  | {
      status: "success" | "requires_action";
      execution: QueryLoopToolExecution;
      result: Awaited<ReturnType<typeof executeToolPlan>>;
      budget: ToolResultBudgetOutcome;
      persisted: ReturnType<ArtifactStore["persistArtifact"]> | null;
      durationMs: number;
    }
  | {
      status: "error";
      execution: QueryLoopToolExecution;
      error: unknown;
      durationMs: number;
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
  const isRichContentTool = RICH_CONTENT_TOOL_NAMES.has(input.toolName);
  const isBashTool = input.toolName === "Bash";
  const maxTokens =
    input.maxTokens ??
    (isHighCapacityTool
      ? READ_TOOL_BUDGET_MAX_TOKENS
      : isRichContentTool
        ? RICH_CONTENT_TOOL_BUDGET_MAX_TOKENS
        : isBashTool
          ? BASH_TOOL_RESULT_BUDGET_MAX_TOKENS
          : DEFAULT_TOOL_RESULT_BUDGET_MAX_TOKENS);
  const maxChars =
    input.maxChars ??
    (isHighCapacityTool
      ? READ_TOOL_BUDGET_MAX_CHARS
      : isRichContentTool
        ? RICH_CONTENT_TOOL_BUDGET_MAX_CHARS
        : isBashTool
          ? BASH_TOOL_RESULT_BUDGET_MAX_CHARS
          : DEFAULT_TOOL_RESULT_BUDGET_MAX_CHARS);
  const headChars =
    input.headChars ??
    (isHighCapacityTool
      ? READ_TOOL_BUDGET_HEAD_CHARS
      : isRichContentTool
        ? RICH_CONTENT_TOOL_BUDGET_HEAD_CHARS
        : isBashTool
          ? BASH_TOOL_RESULT_BUDGET_HEAD_CHARS
          : DEFAULT_TOOL_RESULT_BUDGET_HEAD_CHARS);
  const tailChars =
    input.tailChars ??
    (isHighCapacityTool
      ? READ_TOOL_BUDGET_TAIL_CHARS
      : isRichContentTool
        ? RICH_CONTENT_TOOL_BUDGET_TAIL_CHARS
        : isBashTool
          ? BASH_TOOL_RESULT_BUDGET_TAIL_CHARS
          : DEFAULT_TOOL_RESULT_BUDGET_TAIL_CHARS);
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
  const notice = `\n\n... [工具输出超出即时预算（共 ${totalLines} 行 / 约 ${estimatedTokens} tokens / ${originalChars} 字符），已自动截断。完整输出已保存至：${persisted.storageUri}。若需查阅中间具体日志，优先用 Grep 定位关键行，或使用 Read 工具指定 offset（0-based 起始行号，如 0）和 limit（读取行数）分段读取] ...\n\n`;
  const outputText = `${head}${notice}${tail}`;

  return {
    outputText,
    isBudgetTruncated: true,
    persistedArtifact: persisted,
    estimatedTokens,
    originalChars
  };
}

/**
 * 单轮聚合预算门控：当同轮并行执行多个工具返回结果合计超过 maxAggregateTokens 时，
 * 采用两阶段 Water-Filling 分配将小结果未消耗的配额让渡给大结果，并按文本实际字符密度
 * （兼容中英文/CJK）收紧大结果并落盘 Artifact，避免并行大输出瞬间打爆上下文窗口。
 */
export function applyTurnAggregateBudget(input: {
  results: PreparedToolExecutionResult[];
  artifactStore: ArtifactStore;
  workspaceRoot: string;
  sessionId: string;
  maxAggregateTokens?: number;
}): PreparedToolExecutionResult[] {
  const maxAggregateTokens = Math.max(
    4_000,
    Math.floor(input.maxAggregateTokens ?? DEFAULT_TURN_AGGREGATE_TOOL_BUDGET_TOKENS)
  );
  const itemTokens: Array<number | null> = input.results.map((item) =>
    item && item.status !== "error" ? estimateTextTokens(item.budget.outputText) : null
  );
  const successIndexes: number[] = [];
  let totalTokens = 0;
  for (let i = 0; i < itemTokens.length; i += 1) {
    const tokens = itemTokens[i];
    if (tokens !== null) {
      successIndexes.push(i);
      totalTokens += tokens;
    }
  }

  if (successIndexes.length <= 1 || totalTokens <= maxAggregateTokens) {
    return input.results;
  }

  // 两阶段 Water-Filling：先锁定不超过均分线的小结果，将剩余预算均分给超标的大结果
  const equalShare = Math.floor(maxAggregateTokens / successIndexes.length);
  let smallResultsTokens = 0;
  let largeCount = 0;
  for (const idx of successIndexes) {
    const tokens = itemTokens[idx]!;
    if (tokens <= equalShare) {
      smallResultsTokens += tokens;
    } else {
      largeCount += 1;
    }
  }
  const remainingBudget = Math.max(equalShare, maxAggregateTokens - smallResultsTokens);
  const perItemFloorTokens = Math.min(1_500, Math.max(400, equalShare));
  const perItemTargetTokens = Math.max(
    perItemFloorTokens,
    Math.floor(remainingBudget / Math.max(1, largeCount))
  );

  return input.results.map((item, idx) => {
    if (item.status === "error") {
      return item;
    }
    const currentTokens = itemTokens[idx] ?? 0;
    if (currentTokens <= perItemTargetTokens) {
      return item;
    }

    // 按当前文本实测字符密度换算字符预算，避免 CJK 场景下用英文密度换算导致严重超标
    const rawTokens = Math.max(1, estimateTextTokens(item.result.rawOutputText));
    const charsPerToken = Math.max(1.2, item.result.rawOutputText.length / rawTokens);
    const targetChars = Math.max(600, Math.floor(perItemTargetTokens * charsPerToken));
    // 为截断提示语预留约 15% 空间（head 65% + tail 20%）
    const headChars = Math.floor(targetChars * 0.65);
    const tailChars = Math.floor(targetChars * 0.2);
    const tightenedBudget = applyToolResultBudget({
      rawOutputText: item.result.rawOutputText,
      toolName: item.execution.plan.toolName,
      artifactStore: input.artifactStore,
      workspaceRoot: input.workspaceRoot,
      sessionId: input.sessionId,
      existingPersisted: item.persisted ?? item.budget.persistedArtifact,
      mimeType: item.result.mimeType,
      maxTokens: perItemTargetTokens,
      maxChars: targetChars,
      headChars,
      tailChars
    });

    return {
      ...item,
      budget: tightenedBudget,
      persisted: tightenedBudget.persistedArtifact ?? item.persisted
    };
  });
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
  hookRegistry?: LifecycleHookRegistry;
  requestToolApproval?: (input: {
    workspaceId: string;
    sessionId: string;
    toolCallId: string;
    toolName: string;
    reason: string;
    riskLevel: "medium" | "high";
    category: string;
    inputSummary: string;
    signal?: AbortSignal;
  }) => Promise<"approve_once" | "approve_session" | "deny">;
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
    timeoutMs?: number;
    signal?: AbortSignal;
  }) => Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
    command: string;
    cwd: string;
  }>;
  searchDynamicTools?: (
    workspaceRoot: string,
    query: string,
    maxResults?: number
  ) => Promise<import("../mcp/types.ts").McpToolDescriptor[]>;
  activateDynamicTools?: (sessionId: string, toolNames: string[]) => void;
  isDynamicToolActivated?: (sessionId: string, toolName: string) => boolean;
  isDynamicToolAutoApproved?: (toolName: string) => boolean;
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
    resumeSessionId?: string;
    signal?: AbortSignal;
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
  private readonly hookRegistry: LifecycleHookRegistry;
  private readonly sessionApprovedCategories = new Map<string, Set<string>>();

  constructor(options: ToolExecutionPipelineOptions) {
    this.options = options;
    this.hookRegistry = options.hookRegistry ?? new LifecycleHookRegistry();
    this.hookRegistry.registerPreToolUse(({ toolName, input }) =>
      evaluateToolPermissionPolicy({ toolName, toolInput: input })
    );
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

  appendRecoveredToolUse(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    input: {
      recovery: ToolCallRecovery;
      thinkingBlocks?: import("@paopao/shared").TranscriptThinkingContentBlock[];
      trace: QueryTurnTrace | null;
      promptId: string | null;
    }
  ): { recoveredToolCallId: string; message: TranscriptMessageSnapshot } {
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

    return { recoveredToolCallId, message: toolUseMessage };
  }

  recordRecoveredToolCallError(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    input: {
      recovery: ToolCallRecovery;
      recoveredToolCallId: string;
      promptId: string | null;
    }
  ): TranscriptMessageSnapshot {
    const errorMessage = this.appendMessage(workspace, session.id, {
      role: "user",
      kind: "error",
      content: [
        {
          type: "tool_result",
          tool_use_id: input.recoveredToolCallId,
          tool_name: input.recovery.toolName,
          content: input.recovery.errorText,
          is_error: true
        }
      ],
      contentText: input.recovery.errorText,
      metadata: {
        toolCallId: input.recoveredToolCallId,
        toolName: input.recovery.toolName,
        code: input.recovery.errorCode,
        llmContent: {
          retryable: input.recovery.retryable,
          finish_reason: input.recovery.finishReason,
          partial_arguments_json: truncatePreview(input.recovery.argumentsJson, 600)
        }
      },
      contentJson: {
        toolCallId: input.recoveredToolCallId,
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
    const { recoveredToolCallId } = this.appendRecoveredToolUse(workspace, session, input);
    return this.recordRecoveredToolCallError(workspace, session, {
      recovery: input.recovery,
      recoveredToolCallId,
      promptId: input.promptId
    });
  }

  private getToolUseNarration(execution: QueryLoopToolExecution): string {
    const assistantText = execution.assistantText?.trim() ?? "";
    if (!assistantText) {
      return "";
    }

    const boundedText =
      assistantText.length > 1_000 ? `${assistantText.slice(0, 997).trimEnd()}...` : assistantText;
    return sanitizeAssistantTextForDisplay(boundedText, true) ?? "";
  }

  repairTranscript(
    workspace: WorkspaceSnapshot,
    sessionId: string,
    existingMessages?: TranscriptMessageSnapshot[]
  ) {
    const messages =
      existingMessages ?? this.options.transcriptStore.listMessages(workspace.id, sessionId);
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
    signal?: AbortSignal,
    options?: { timeoutMs?: number }
  ): Promise<"success" | "requires_action" | "error"> {
    const prepared = await this.runPreparedExecution(
      workspace,
      session,
      execution,
      promptId,
      signal,
      options
    );
    return this.commitPreparedExecutionResult(workspace, session, promptId, prepared);
  }

  /**
   * 仅执行工具与计算单工具预算，不落盘 Transcript / 不修改 Session 状态。
   * 便于并发批次先全部执行并统一经过 Turn 聚合预算后再按原始顺序原子提交。
   */
  async runPreparedExecution(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution,
    promptId: string | null,
    signal?: AbortSignal,
    options?: { timeoutMs?: number }
  ): Promise<PreparedToolExecutionResult> {
    const startedAt = Date.now();
    const timeoutMs =
      options?.timeoutMs && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : getDefaultToolTimeoutMs(execution.plan.toolName);
    const timeoutController = new AbortController();
    let timedOut = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const effectiveSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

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

      // transcriptMessages is consumed by context history tools and Edit/Write (to check "must read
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
        promptId,
        signal: effectiveSignal,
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
        searchDynamicTools: this.options.searchDynamicTools,
        activateDynamicTools: this.options.activateDynamicTools,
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
        workspace,
        session,
        onTaskUpdated: this.options.onTaskUpdated,
        spawnSubagent: this.options.spawnSubagent,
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
      if (
        isDynamicTool(execution.plan.toolName) &&
        this.options.isDynamicToolActivated &&
        !this.options.isDynamicToolActivated(session.id, execution.plan.toolName)
      ) {
        throw new ToolExecutionError(
          `Dynamic MCP tool "${execution.plan.toolName}" is not activated in this session. Call ToolSearch first to activate it.`,
          { code: "dynamic_tool_not_activated" }
        );
      }

      const validation = await tool.validateInput?.(execution.plan.input, executionContext);
      if (validation && validation.result === false) {
        throw new ToolExecutionError(validation.message, {
          code: validation.code ?? "tool_validation_failed",
          llmContent: validation.llmContent
        });
      }

      let preHookDecision = await this.hookRegistry.runPreToolUse({
        toolName: execution.plan.toolName,
        input: execution.plan.input,
        workspace,
        session,
        accessPermission: executionContext.accessPermission,
        executionContext
      });
      if (
        preHookDecision.decision === "allow" &&
        isDynamicTool(execution.plan.toolName) &&
        (!tool.isReadOnly || tool.isDestructive) &&
        !this.options.isDynamicToolAutoApproved?.(execution.plan.toolName)
      ) {
        preHookDecision = {
          decision: "require_approval",
          reason: `External MCP tool "${execution.plan.toolName}" may modify external state and is not marked autoApprove.`,
          riskLevel: tool.isDestructive ? "high" : "medium",
          category: "external_access"
        };
      }
      if (preHookDecision.decision === "deny") {
        throw new ToolExecutionError(preHookDecision.reason, {
          code: preHookDecision.code ?? "tool_blocked_by_policy"
        });
      }
      if (preHookDecision.decision === "allow" && preHookDecision.updatedInput) {
        execution.plan.input = preHookDecision.updatedInput;
      }
      if (preHookDecision.decision === "require_approval") {
        const sessionApproved = this.sessionApprovedCategories.get(session.id);
        const alreadyApprovedForSession = sessionApproved?.has(preHookDecision.category) ?? false;
        if (!alreadyApprovedForSession) {
          if (!this.options.requestToolApproval) {
            throw new ToolExecutionError(
              `Operation requires explicit user approval (${preHookDecision.reason}), but no interactive approval handler is attached.`,
              { code: "tool_approval_required" }
            );
          }
          const approval = await this.options.requestToolApproval({
            workspaceId: workspace.id,
            sessionId: session.id,
            toolCallId: execution.toolCallId,
            toolName: execution.plan.toolName,
            reason: preHookDecision.reason,
            riskLevel: preHookDecision.riskLevel,
            category: preHookDecision.category,
            inputSummary: execution.plan.inputSummary,
            signal
          });
          signal?.throwIfAborted();
          if (approval === "deny") {
            throw new ToolExecutionError(
              `User denied tool execution: ${preHookDecision.reason}`,
              { code: "tool_denied_by_user" }
            );
          }
          if (approval === "approve_session") {
            const set = sessionApproved ?? new Set<string>();
            set.add(preHookDecision.category);
            this.sessionApprovedCategories.set(session.id, set);
          }
        }
      }

      // 将工具执行超时计时器延后到审批完成之后再启动，避免等待用户确认消耗工具超时预算
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort(
          new ToolExecutionError(
            `Tool ${execution.plan.toolName} timed out after ${timeoutMs}ms.`,
            {
              code: "tool_timeout",
              llmContent: {
                timeout_ms: timeoutMs,
                tool_name: execution.plan.toolName
              }
            }
          )
        );
      }, timeoutMs);
      timeoutTimer.unref?.();

      this.options.logger.info(
        {
          sessionId: session.id,
          workspaceId: workspace.id,
          promptId,
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          inputSummary: execution.plan.inputSummary,
          agentType,
          timeoutMs
        },
        "Tool execution started"
      );

      // 同时监听用户取消 signal 与管线超时 timeoutController.signal，
      // 即使底层工具未监听 executionContext.signal，取消与超时也能立即解除阻塞，并在 finally 清理监听器防泄漏。
      let onEffectiveAbort: (() => void) | null = null;
      const abortOrTimeoutPromise = new Promise<never>((_, reject) => {
        onEffectiveAbort = () => {
          reject(
            effectiveSignal.reason ??
              (timedOut
                ? new ToolExecutionError(
                    `Tool ${execution.plan.toolName} timed out after ${timeoutMs}ms.`,
                    { code: "tool_timeout" }
                  )
                : new Error("Operation cancelled."))
          );
        };
        if (effectiveSignal.aborted) {
          onEffectiveAbort();
          return;
        }
        effectiveSignal.addEventListener("abort", onEffectiveAbort, { once: true });
      });

      let result: Awaited<ReturnType<typeof executeToolPlan>>;
      try {
        const toolPromise = executeToolPlan(execution.plan, executionContext);
        // 防止超时或取消先返回后，后台仍在运行的工具延迟 reject 触发 unhandledRejection
        toolPromise.catch(() => {});
        result = await Promise.race([
          toolPromise,
          abortOrTimeoutPromise
        ]);
      } finally {
        if (onEffectiveAbort) {
          effectiveSignal.removeEventListener("abort", onEffectiveAbort);
        }
      }
      signal?.throwIfAborted();
      const durationMs = Date.now() - startedAt;
      await this.hookRegistry.runPostToolUse({
        toolName: execution.plan.toolName,
        input: execution.plan.input,
        workspace,
        session,
        result,
        durationMs
      });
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

      return {
        status: result.contextModifier?.requiresAction ? "requires_action" : "success",
        execution,
        result,
        budget,
        persisted,
        durationMs: Date.now() - startedAt
      };
    } catch (error) {
      // 用户主动取消向上抛出，由外层统一闭合所有未完成工具调用
      if (signal?.aborted) {
        throw error;
      }
      const normalizedError =
        timedOut && !(error instanceof ToolExecutionError)
          ? new ToolExecutionError(
              `Tool ${execution.plan.toolName} timed out after ${timeoutMs}ms.`,
              {
                code: "tool_timeout",
                llmContent: {
                  timeout_ms: timeoutMs,
                  tool_name: execution.plan.toolName
                }
              }
            )
          : error;
      return {
        status: "error",
        execution,
        error: normalizedError,
        durationMs: Date.now() - startedAt
      };
    } finally {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
    }
  }

  applyTurnAggregateBudget(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    results: PreparedToolExecutionResult[],
    maxAggregateTokens?: number
  ): PreparedToolExecutionResult[] {
    return applyTurnAggregateBudget({
      results,
      artifactStore: this.options.artifactStore,
      workspaceRoot: workspace.id,
      sessionId: session.id,
      maxAggregateTokens
    });
  }

  /**
   * 按确定顺序提交单个工具的执行结果到 Transcript 与 SessionStore。
   */
  commitPreparedExecutionResult(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    promptId: string | null,
    prepared: PreparedToolExecutionResult
  ): "success" | "requires_action" | "error" {
    const { execution, durationMs } = prepared;
    if (prepared.status === "error") {
      const error = prepared.error;
      this.options.logger.warn(
        {
          err: error,
          sessionId: session.id,
          workspaceId: workspace.id,
          promptId,
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          durationMs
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

    const { result, budget, persisted } = prepared;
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
        requiresAction: Boolean(result.contextModifier?.requiresAction),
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
        requiresAction: Boolean(result.contextModifier?.requiresAction),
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
        durationMs,
        requiresAction: Boolean(result.contextModifier?.requiresAction),
        persistedArtifactId: persisted?.artifactId ?? null,
        resultMessageId: toolResultMessage.id
      },
      "Tool execution completed"
    );
    return prepared.status;
  }

  /**
   * 当会话被用户取消时，为已写入 tool_use 但尚未落盘 tool_result 的调用立即补写 cancelled 结果，
   * 确保 Transcript 实时闭合，避免 UI 悬空或后续恢复时才被动修补。
   */
  recordCancelledExecution(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution,
    promptId: string | null,
    reason = "Tool execution was cancelled by user."
  ): TranscriptMessageSnapshot {
    const cancelledMessage = this.appendMessage(workspace, session.id, {
      role: "user",
      kind: "error",
      content: [
        {
          type: "tool_result",
          tool_use_id: execution.toolCallId,
          tool_name: execution.plan.toolName,
          content: reason,
          is_error: true
        }
      ],
      contentText: reason,
      metadata: {
        toolCallId: execution.toolCallId,
        toolName: execution.plan.toolName,
        code: "tool_cancelled",
        cancelled: true
      },
      contentJson: {
        toolCallId: execution.toolCallId,
        toolName: execution.plan.toolName,
        code: "tool_cancelled",
        cancelled: true
      },
      isSidechain: session.kind === "sidechain",
      taskId: session.taskId,
      promptId
    });

    this.updateSession(workspace, session.id, {
      lastMessageAt: cancelledMessage.createdAt,
      messageCount: cancelledMessage.sequenceNo
    });

    return cancelledMessage;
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
