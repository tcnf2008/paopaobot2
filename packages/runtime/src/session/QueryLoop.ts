import { describeAction, readOpenQuestions } from "./structuredCompaction.ts";
import { buildAnchors, parseSummary } from "./contextAnchors.ts";
import {
  getTranscriptMessageText,
  getTranscriptToolInput,
  getTranscriptToolName
} from "@paopao/shared";
import type {
  ActiveSkillSnapshot,
  AppSettings,
  BrowserSessionSnapshot,
  SessionCompactionSnapshot,
  SessionSnapshot,
  SkillContentLoadRequest,
  SkillListFilterInput,
  SkillSelectionCandidateSnapshot,
  SkillSnapshot,
  TaskSnapshot,
  TranscriptMessageSnapshot,
  TranscriptThinkingContentBlock,
  WorkspaceSnapshot
} from "@paopao/shared";
import type { Logger } from "pino";
import { ModelGateway, type ModelInvocationTarget } from "../model/gateway.ts";
import {
  deriveStructuredCompaction,
  type QueryProtocolMessage
} from "../planning/prompt.ts";
import {
  buildCompactSummaryPrompt,
  deriveFallbackCompactionSummary
} from "../planning/compactPrompt.ts";
import {
  buildSessionMemoryUpdatePrompt,
  deriveFallbackSessionMemory
} from "../planning/sessionMemoryPrompt.ts";
import { CustomInstructionsManager } from "../planning/CustomInstructionsManager.ts";
import { SessionStore } from "../persistence/SessionStore.ts";
import { TaskStore } from "../persistence/TaskStore.ts";
import { TranscriptStore } from "../persistence/TranscriptStore.ts";
import {
  SessionMemoryStore,
  type SessionMemorySnapshot
} from "../persistence/SessionMemoryStore.ts";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import type { MemoryConsolidationPipeline } from "../memory/MemoryConsolidationPipeline.ts";
import type { AutoDreamPipeline } from "../memory/AutoDreamPipeline.ts";
import { ArtifactStore } from "../persistence/ArtifactStore.ts";
import { SubagentStore } from "../persistence/SubagentStore.ts";
import type { WebFetchServiceLike } from "../capabilities/webFetch/types.ts";
import { getAgentDefinition, type AgentDefinition } from "../agents/AgentRegistry.ts";
import type {
  SubagentContextMode,
  SubagentExecutionMode,
  SubagentHandoff
} from "../agents/SubagentTypes.ts";
import {
  createToolPlanFromInput,
  isConcurrentReadOnlyTool,
  planToolPrompt
} from "../tooling/registry.ts";
import type { SessionWorkingDirectories, ToolCallPlan } from "../tooling/types.ts";
import { ToolExecutionPipeline } from "./ToolExecutionPipeline.ts";
import { TurnContextAssembler, type TurnRunContextCache } from "./TurnContextAssembler.ts";
import type { LifecycleHookRegistry } from "../hooks/LifecycleHookRegistry.ts";
import type { QueryTurnStreamEvent } from "../model/types.ts";
import { classifyModelError } from "../model/errors.ts";
import { normalizeTranscriptForModel } from "./messageProtocol.ts";
import { findSafeCompactionBoundary, repairTranscriptForRuntime } from "./transcriptProtocol.ts";
import {
  estimateQueryProtocolMessagesTokens,
  estimateQueryTurnContextUsage,
  estimateTextTokens
} from "./tokenBudget.ts";
import type {
  EvaluateTurnInput,
  QueryLoopTurnOperation,
  QueryLoopToolExecution,
  QueryLoopResumeReason,
  QueryLoopTurnEvaluation
} from "./types.ts";

type QueryLoopOptions = {
  modelGateway: ModelGateway;
  sessionStore: SessionStore;
  transcriptStore: TranscriptStore;
  sessionMemoryStore: SessionMemoryStore;
  memoryStore: MemoryStore;
  memoryConsolidationPipeline: MemoryConsolidationPipeline;
  autoDreamPipeline: AutoDreamPipeline;
  webFetchService?: WebFetchServiceLike;
  taskStore: TaskStore;
  artifactStore: ArtifactStore;
  subagentStore: SubagentStore;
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
  customInstructionsManager?: CustomInstructionsManager;
  onSessionUpdated: (workspaceId: string, session: SessionSnapshot) => void;
  onMessageCreated: (
    workspaceId: string,
    sessionId: string,
    message: TranscriptMessageSnapshot
  ) => void;
  onStreamEvent: (
    workspaceId: string,
    sessionId: string,
    event: QueryTurnStreamEvent
  ) => void;
  onTaskUpdated: (workspaceId: string, task: TaskSnapshot) => void;
  attachFile: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    filePath: string;
    source: import("@paopao/shared").AttachmentSource;
  }) => import("@paopao/shared").AttachmentAssetSnapshot;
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
    plan?: import("@paopao/shared").TaskPlanStepSnapshot[];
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
  consumeCancellationRequest: (sessionId: string) => string | null;
  listSkills: (workspaceRoot: string, input?: SkillListFilterInput) => SkillSnapshot[];
  listDiscoverableSkills: (
    workspaceRoot: string,
    activeSkillIds: string[],
    input?: SkillListFilterInput
  ) => SkillSnapshot[];
  findSkillsMatchingFilePaths: (
    workspaceRoot: string,
    filePaths: string[],
    input?: SkillListFilterInput
  ) => SkillSnapshot[];
  selectSkills: (input: {
    workspace: WorkspaceSnapshot;
    session: SessionSnapshot;
    latestUserPrompt: string;
    activeTaskText: string | null;
    activeFilePaths: string[];
    matchedFilePatternSkillIds: string[];
    activeSkillIds: string[];
    maxCandidates: number;
  }) => {
    candidates: SkillSelectionCandidateSnapshot[];
    autoActivatedSkillIds: string[];
  };
  loadSkill: (workspaceRoot: string, input: SkillContentLoadRequest) => import("@paopao/shared").SkillContentSnapshot | null;
  listActiveSkills: (workspaceRoot: string, sessionId: string) => ActiveSkillSnapshot[];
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
  searchDynamicTools?: (
    workspaceRoot: string,
    query: string,
    maxResults?: number
  ) => Promise<import("../mcp/types.ts").McpToolDescriptor[]>;
  activateDynamicTools?: (sessionId: string, toolNames: string[]) => void;
  getActivatedDynamicTools?: (sessionId: string) => ReadonlySet<string>;
  isDynamicToolActivated?: (sessionId: string, toolName: string) => boolean;
  isDynamicToolAutoApproved?: (toolName: string) => boolean;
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

type RunInput = {
  workspace: WorkspaceSnapshot;
  sessionId: string;
  initialUserPrompt: string;
  promptId: string;
  resumeReason?: QueryLoopResumeReason;
  signal?: AbortSignal;
};

type TranscriptView = {
  visibleMessages: TranscriptMessageSnapshot[];
  visibleRepair: ReturnType<typeof repairTranscriptForRuntime>;
  normalizedTranscript: ReturnType<typeof normalizeTranscriptForModel>;
  microcompacted: boolean;
  collapsed: boolean;
};

const CONTENT_FETCH_VERB_RE = /拉取|抓取|获取|读取|提取|总结|概括|整理|查看/u;
const CONTENT_FETCH_TARGET_RE = /网页|网站|页面|首页|主页|内容|正文|文章|文档/u;
const BROWSER_INTERACTION_INTENT_RE =
  /打开|点击|登录|输入|填写|提交|滚动|截图|浏览器|操作|交互|表单|按键|选择|browser|open|click|scroll|screenshot|inspect|navigate|interactive/iu;
const HOMEPAGE_HINT_RE = /首页|主页|官网/u;

export function inferWebFetchExtractionMode(
  url: string,
  prompt: string
): "article" | "portal" {
  if (HOMEPAGE_HINT_RE.test(prompt)) {
    return "portal";
  }

  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.trim();
    if (!pathname || pathname === "/") {
      return "portal";
    }
  } catch {
    // Ignore malformed URLs here and let tool normalization surface the real error.
  }

  return "article";
}

export function shouldRewriteBrowserOpenToWebFetch(
  plan: ToolCallPlan,
  prompt: string,
  context?: {
    iterationNo?: number;
    hasAttemptedWebFetch?: boolean;
    assistantText?: string;
    hasOtherBrowserToolsPlanned?: boolean;
  }
): boolean {
  if (plan.toolName !== "BrowserOpen") {
    return false;
  }

  // 1. 如果已进入后续多轮迭代（模型在根据上一步执行反馈自主调整策略），不要强行改写
  if (typeof context?.iterationNo === "number" && context.iterationNo > 1) {
    return false;
  }

  // 2. 如果历史记录中已经尝试过 WebFetch，绝不再次改写回 WebFetch，避免死循环
  if (context?.hasAttemptedWebFetch) {
    return false;
  }

  // 3. 如果本轮决策中还规划了其他浏览器交互工具（如 BrowserInspect/BrowserAction），说明是一组连贯交互，不予改写
  if (context?.hasOtherBrowserToolsPlanned) {
    return false;
  }

  // 4. 如果模型在本次思考/说明中明确表达了使用浏览器的意图，尊重模型的决策
  if (context?.assistantText && BROWSER_INTERACTION_INTENT_RE.test(context.assistantText)) {
    return false;
  }

  const url = typeof plan.input.url === "string" ? plan.input.url : null;
  if (!url || !/^https?:\/\//i.test(url)) {
    return false;
  }

  const normalizedPrompt = prompt.replace(/\s+/g, "");
  if (BROWSER_INTERACTION_INTENT_RE.test(normalizedPrompt)) {
    return false;
  }

  return (
    CONTENT_FETCH_VERB_RE.test(normalizedPrompt) &&
    CONTENT_FETCH_TARGET_RE.test(normalizedPrompt)
  );
}

export class QueryLoop {
  private static readonly COMPACTION_RETAIN_RECENT = 12;
  static readonly COLLAPSE_THRESHOLD_TOOL_CALLS = 12;
  static readonly COLLAPSE_STEP_SIZE = 6;
  static readonly MICROCOMPACT_TRIGGER_RATIO = 0.65;
  static readonly COLLAPSE_TRIGGER_RATIO = 0.8;
  static readonly MAX_CONCURRENT_READ_ONLY_TOOLS = 6;

  static readonly MAX_COMPACTED_SUMMARY_TOKENS = 4_096;

  private static dedupeTail(items: string[], limit = 12): string[] {
    const seen = new Set<string>();
    const dedupedReversed: string[] = [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const value = items[i]?.trim();
      if (!value || seen.has(value)) {
        continue;
      }
      seen.add(value);
      dedupedReversed.push(value);
      if (dedupedReversed.length >= limit) {
        break;
      }
    }
    return dedupedReversed.reverse();
  }

  /**
   * 保留头部核心早期条目 + 尾部最新条目（去重），避免超长任务中早期确立的目标、约束或未解决问题被挤出。
   */
  private static dedupeHeadTail(items: string[], headLimit = 4, tailLimit = 12): string[] {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of items) {
      const value = raw?.trim();
      if (!value || seen.has(value)) {
        continue;
      }
      seen.add(value);
      unique.push(value);
    }
    if (unique.length <= headLimit + tailLimit) {
      return unique;
    }
    return [...unique.slice(0, headLimit), ...unique.slice(-tailLimit)];
  }

  private static async runWithConcurrencyLimit<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>
  ): Promise<R[]> {
    const results = new Array<R>(items.length);
    const limit = Math.max(1, Math.min(concurrency, items.length));
    let cursor = 0;

    const runWorker = async () => {
      while (true) {
        const currentIndex = cursor;
        cursor += 1;
        if (currentIndex >= items.length) {
          return;
        }
        results[currentIndex] = await worker(items[currentIndex]!, currentIndex);
      }
    };

    await Promise.all(Array.from({ length: limit }, () => runWorker()));
    return results;
  }

  private static buildNormalizedToolFailureTarget(execution: QueryLoopToolExecution): string {
    const input = execution.plan.input ?? {};
    const targetCandidate =
      typeof input.file_path === "string"
        ? input.file_path
        : typeof input.path === "string"
          ? input.path
          : typeof input.url === "string"
            ? input.url
            : typeof input.command === "string"
              ? input.command.trim().slice(0, 120)
              : typeof input.pattern === "string"
                ? input.pattern.trim().slice(0, 120)
                : execution.plan.inputSummary.trim().slice(0, 120);
    return `${execution.plan.toolName}::${targetCandidate}`;
  }

  private static readonly HIGH_PRIORITY_SUMMARY_SECTION_RE =
    /(?:未解决|待办|风险|阻塞|约束|决策|目标|当前状态|文件|错误|open|todo|pending|risk|block|constraint|decision|goal|current state|files|errors|task)/iu;

  static enforceCompactionSummaryTokenLimit(
    summaryText: string,
    maxTokens: number = QueryLoop.MAX_COMPACTED_SUMMARY_TOKENS
  ): string {
    const trimmed = summaryText.trim();
    const tokens = estimateTextTokens(trimmed);
    if (tokens <= maxTokens) {
      return trimmed;
    }

    // 优先按 Markdown 标题（#/##/###）分节权重裁剪，避免无差别腰斩中间的关键决策/未解决问题章节
    const sectionParts = trimmed.split(/(?=^#{1,3}\s+)/m).map((part) => part.trim()).filter(Boolean);
    if (sectionParts.length >= 3) {
      const scored = sectionParts.map((text, index) => {
        const headingLine = text.split("\n", 1)[0] ?? "";
        const isHighPriority =
          index === 0 ||
          index === sectionParts.length - 1 ||
          QueryLoop.HIGH_PRIORITY_SUMMARY_SECTION_RE.test(headingLine);
        const sectionTokens = estimateTextTokens(text);
        return { index, text, isHighPriority, sectionTokens };
      });
      const selected = new Set<number>();
      let usedTokens = 0;
      const marker = `... [部分低优先级章节已按 ${maxTokens} tokens 预算精简] ...`;
      const markerTokens = estimateTextTokens(marker);
      const budgetWithMarker = Math.max(1, maxTokens - markerTokens - 4);

      // 第一轮：优先纳入首节、末节与高权重章节
      for (const item of scored) {
        if (!item.isHighPriority) continue;
        const sepTokens = selected.size > 0 ? 2 : 0;
        if (usedTokens + sepTokens + item.sectionTokens <= budgetWithMarker) {
          selected.add(item.index);
          usedTokens += sepTokens + item.sectionTokens;
        }
      }
      // 第二轮：按原顺序补充剩余章节
      for (const item of scored) {
        if (selected.has(item.index)) continue;
        const sepTokens = selected.size > 0 ? 2 : 0;
        if (usedTokens + sepTokens + item.sectionTokens <= budgetWithMarker) {
          selected.add(item.index);
          usedTokens += sepTokens + item.sectionTokens;
        }
      }
      if (selected.size > 0 && selected.size < scored.length) {
        const keptParts = scored.filter((item) => selected.has(item.index)).map((item) => item.text);
        return `${keptParts.join("\n\n")}\n\n${marker}`;
      }
    }

    const charsPerToken = Math.max(1.2, trimmed.length / Math.max(1, tokens));
    const maxChars = Math.floor(maxTokens * charsPerToken);
    const targetHead = Math.floor(maxChars * 0.7);
    const targetTail = Math.floor(maxChars * 0.25);

    // 语义边界保护：优先在段落（\n\n）或换行（\n）处对齐，避免截断在词句或 Markdown 结构中间
    let headCut = targetHead;
    const doubleNewlineHead = trimmed.lastIndexOf("\n\n", targetHead);
    if (doubleNewlineHead > targetHead * 0.5) {
      headCut = doubleNewlineHead;
    } else {
      const singleNewlineHead = trimmed.lastIndexOf("\n", targetHead);
      if (singleNewlineHead > targetHead * 0.6) {
        headCut = singleNewlineHead;
      }
    }
    const head = trimmed.slice(0, headCut).trimEnd();

    let tailStart = trimmed.length - targetTail;
    const doubleNewlineTail = trimmed.indexOf("\n\n", tailStart);
    if (doubleNewlineTail !== -1 && doubleNewlineTail < trimmed.length - targetTail * 0.3) {
      tailStart = doubleNewlineTail + 2;
    } else {
      const singleNewlineTail = trimmed.indexOf("\n", tailStart);
      if (singleNewlineTail !== -1 && singleNewlineTail < trimmed.length - targetTail * 0.3) {
        tailStart = singleNewlineTail + 1;
      }
    }
    const tail = trimmed.slice(tailStart).trimStart();

    return `${head}\n\n... [摘要长度超出 ${maxTokens} tokens 预算，已自动精炼修剪] ...\n\n${tail}`;
  }

  static resolveCompactedSummaryText(
    newSummary: string,
    existingCompaction: SessionCompactionSnapshot | null,
    maxTokens: number = QueryLoop.MAX_COMPACTED_SUMMARY_TOKENS
  ): string {
    let finalSummary = newSummary.trim();
    if (existingCompaction) {
      const prevSummary = existingCompaction.summaryText.trim();
      const isFallbackSummary = finalSummary.startsWith("更早的 transcript 摘要：");

      // 如果属于 fallback 摘要且当前摘要并未包含旧摘要内容，才进行前置拼接，防止多轮降级重复累赘堆叠
      if (isFallbackSummary) {
        if (!finalSummary.includes(prevSummary)) {
          finalSummary = `${prevSummary}\n\n${finalSummary}`;
        }
      }
    }
    return QueryLoop.enforceCompactionSummaryTokenLimit(finalSummary, maxTokens);
  }

  /**
   * 对送往摘要/SessionMemory 模型的消息进行预算保护，防止 Reactive Compaction 时再次因超长报错。
   */
  static trimMessagesForSummaryBudget(
    messages: QueryProtocolMessage[],
    maxInputTokens: number
  ): QueryProtocolMessage[] {
    if (estimateQueryProtocolMessagesTokens(messages) <= maxInputTokens) {
      return messages;
    }

    // 优先压缩历史 tool 结果（保留首尾各 240 字符）
    const compactedTools = messages.map((message) => {
      if (message.role !== "tool" || message.content.length <= 600) {
        return message;
      }
      return {
        ...message,
        content: `${message.content.slice(0, 240)}\n... [摘要阶段裁剪] ...\n${message.content.slice(-240)}`
      };
    });

    if (estimateQueryProtocolMessagesTokens(compactedTools) <= maxInputTokens) {
      return compactedTools;
    }

    // 若仍超标，从头部逐步丢弃最早的消息（同时跳过孤立的 tool 消息），保留最近上下文
    const kept = [...compactedTools];
    while (kept.length > 2 && estimateQueryProtocolMessagesTokens(kept) > maxInputTokens) {
      kept.shift();
      while (kept.length > 1 && kept[0]?.role === "tool") {
        kept.shift();
      }
    }
    return kept;
  }

  private static readonly MODEL_RETRY_DELAYS_MS = [3_000, 4_000, 5_000, 6_000, 10_000] as const;

  private static readonly SESSION_MEMORY_UPDATE_MIN_MESSAGES = 8;

  private static readonly SESSION_MEMORY_UPDATE_MAX_MESSAGES = 16;

  private static readonly SESSION_MEMORY_MIN_TOKEN_DELTA = 3_000;

  private static readonly SESSION_MEMORY_MIN_TOOL_CALLS = 3;

  private readonly sessionMemoryUpdateInFlight = new Map<string, Promise<SessionMemorySnapshot | null>>();

  private static readonly TASK_CLOSURE_REPAIR_MAX_ATTEMPTS = 2;

  private static readonly REACTIVE_COMPACTION_MAX_ATTEMPTS = 3;

  private static readonly REACTIVE_COMPACTION_RETAIN_CANDIDATES = [6, 4, 2] as const;

  private static readonly FULL_BUDGET_COMPACT_MIN_NEW_MESSAGES = 6;

  private static readonly DOOM_LOOP_WARN_THRESHOLD = 3;

  private static readonly DOOM_LOOP_ABORT_THRESHOLD = 5;

  private static readonly DOOM_LOOP_WINDOW_SIZE = 10;

  private readonly toolPipeline: ToolExecutionPipeline;

  private readonly customInstructionsManager: CustomInstructionsManager;

  private readonly turnContextAssembler: TurnContextAssembler;

  constructor(private readonly options: QueryLoopOptions) {
    this.customInstructionsManager =
      options.customInstructionsManager ?? new CustomInstructionsManager();
    this.turnContextAssembler = new TurnContextAssembler({
      memoryStore: options.memoryStore,
      customInstructionsManager: this.customInstructionsManager,
      getBrowserSession: options.getBrowserSession,
      listDiscoverableSkills: options.listDiscoverableSkills,
      findSkillsMatchingFilePaths: options.findSkillsMatchingFilePaths,
      selectSkills: options.selectSkills,
      loadSkill: options.loadSkill,
      listActiveSkills: options.listActiveSkills,
      activateSkill: options.activateSkill,
      recordSkillLoad: options.recordSkillLoad,
      getActivatedDynamicTools: options.getActivatedDynamicTools
    });
    this.toolPipeline = new ToolExecutionPipeline({
      logger: options.logger.child({ component: "tool-pipeline" }),
      getAppSettings: options.getAppSettings,
      hookRegistry: options.hookRegistry,
      requestToolApproval: options.requestToolApproval,
      sessionStore: options.sessionStore,
      transcriptStore: options.transcriptStore,
      taskStore: options.taskStore,
      artifactStore: options.artifactStore,
      memoryStore: options.memoryStore,
      memoryConsolidationPipeline: options.memoryConsolidationPipeline,
      webFetchService: options.webFetchService,
      subagentStore: options.subagentStore,
      onSessionUpdated: options.onSessionUpdated,
      onMessageCreated: options.onMessageCreated,
      onTaskUpdated: options.onTaskUpdated,
      attachFile: options.attachFile,
      listSkills: options.listSkills,
      loadSkill: options.loadSkill,
      activateSkill: options.activateSkill,
      recordSkillLoad: options.recordSkillLoad,
      runSkillScript: options.runSkillScript,
      searchDynamicTools: options.searchDynamicTools,
      activateDynamicTools: options.activateDynamicTools,
      isDynamicToolActivated: options.isDynamicToolActivated,
      isDynamicToolAutoApproved: options.isDynamicToolAutoApproved,
      getSessionWorkingDirectories: options.getSessionWorkingDirectories,
      getBrowserSession: options.getBrowserSession,
      openBrowserPage: options.openBrowserPage,
      inspectBrowserPage: options.inspectBrowserPage,
      actOnBrowserPage: options.actOnBrowserPage,
      screenshotBrowserPage: options.screenshotBrowserPage,
      cancelTask: options.cancelTask,
      createTask: options.createTask,
      listTasks: options.listTasks,
      updateTask: options.updateTask,
      spawnSubagent: options.spawnSubagent
    });
  }

  async run(input: RunInput): Promise<void> {
    let modelRetryCount = 0;
    let reactiveCompactionCount = 0;
    let didFullBudgetCompactThisTurn = false;
    let lastFullCompactMessageCount: number | null = null;
    let lastObservedInputTokens: number | null = null;
    let lastPromptOverheadTokens: number | null = null;
    let lastFailedToolSignature: string | null = null;
    let consecutiveSameToolFailureCount = 0;
    const recentFailureTargetWindow: Array<string | null> = [];
    let doomLoopGuardNotes: string[] = [];
    let substantiveWorkVersion = 0;
    let lastTaskUpdateVersion = 0;
    let taskClosureRepairCount = 0;
    let taskClosureRepairNotes: string[] = [];
    let lengthContinuationCount = 0;
    let emptyResponseRetryCount = 0;
    let forceDisableThinkingForNextTurn = false;
    let microcompactLatched = false;
    let collapseContextLatched = false;
    let emergencyCompactLevel: 0 | 1 | 2 = 0;
    let hasExecutedToolInRun = false;
    const runContextCache: TurnRunContextCache = {};
    const recentReadCallSignatures: string[] = [];
    const runUsageMetrics = {
      modelCalls: 0,
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0
    };

    try {
      const initialSession = this.getRequiredSession(input.workspace.id, input.sessionId);
      const initialAgentDefinition = this.getSessionAgentDefinition(
        input.workspace.id,
        initialSession
      );
      const maxIterations = this.getMaxToolIterations(initialAgentDefinition);

      for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
        const session = this.getRequiredSession(input.workspace.id, input.sessionId);
        if (this.finishSessionIfCancelled(input.workspace, session, input.promptId)) {
          return;
        }
        const initialMessages = this.options.transcriptStore.listMessages(
          input.workspace.id,
          input.sessionId
        );
        const repairedMessages = this.toolPipeline.repairTranscript(
          input.workspace,
          input.sessionId,
          initialMessages
        );
        const messages =
          repairedMessages.appendedMessages.length > 0
            ? [...initialMessages, ...repairedMessages.appendedMessages]
            : initialMessages;
        if (repairedMessages.appendedMessages.length > 0) {
          this.updateSession(input.workspace, session.id, {
            status: "retrying",
            lastMessageAt: repairedMessages.appendedMessages.at(-1)?.createdAt ?? session.lastMessageAt,
            messageCount: repairedMessages.appendedMessages.at(-1)?.sequenceNo ?? messages.length
          });
        }

        const compaction = this.options.transcriptStore.readCompaction(
          input.workspace.id,
          input.sessionId
        );

        const turnAgentDefinition = this.getSessionAgentDefinition(input.workspace.id, session);
        const turnModelTier = turnAgentDefinition?.modelTier ?? "primary";

        // compactTranscriptIfNeeded already repairs + normalizes the visible
        // transcript to estimate tokens. Reuse that work when it did not compact
        // instead of recomputing the same repair/normalize a second time.
        const reusedView = await this.compactTranscriptIfNeeded(
          input.workspace,
          session,
          messages,
          compaction,
          input.signal,
          {
            observedInputTokens: lastObservedInputTokens,
            estimatedOverheadTokens: lastPromptOverheadTokens ?? 0,
            microcompactLatched,
            collapseContextLatched,
            modelTier: turnModelTier,
            emergencyCompactLevel
          }
        );
        if (!reusedView) {
          lastFullCompactMessageCount = messages.length;
          runContextCache.lastDynamicNoteSignatures = undefined;
          lastObservedInputTokens = null;
          lastPromptOverheadTokens = null;
          microcompactLatched = false;
          collapseContextLatched = false;
        } else {
          if (reusedView.microcompacted) {
            microcompactLatched = true;
          }
          if (reusedView.collapsed) {
            collapseContextLatched = true;
          }
        }

        const refreshedSession = this.getRequiredSession(input.workspace.id, input.sessionId);
        // When compaction did not happen, the compaction snapshot is unchanged.
        const refreshedCompaction = reusedView
          ? compaction
          : this.options.transcriptStore.readCompaction(input.workspace.id, input.sessionId);

        let visibleMessages: TranscriptMessageSnapshot[];
        let visibleRepair: ReturnType<typeof repairTranscriptForRuntime>;
        let normalizedTranscript: ReturnType<typeof normalizeTranscriptForModel>;
        if (reusedView) {
          visibleMessages = reusedView.visibleMessages;
          visibleRepair = reusedView.visibleRepair;
          normalizedTranscript = reusedView.normalizedTranscript;
        } else {
          visibleMessages = this.getVisibleTranscript(
            input.workspace.id,
            input.sessionId,
            refreshedCompaction
          );
          visibleRepair = repairTranscriptForRuntime({
            sessionId: input.sessionId,
            messages: visibleMessages
          });
          const postCompactBudget = this.options.modelGateway.getContextBudget({
            modelId: refreshedSession.modelId ?? null,
            modelTier: turnModelTier
          });
          const microcompactTriggerTokens = Math.floor(
            postCompactBudget.compactionTriggerTokens * QueryLoop.MICROCOMPACT_TRIGGER_RATIO
          );
          const collapseTriggerTokens = Math.floor(
            postCompactBudget.compactionTriggerTokens * QueryLoop.COLLAPSE_TRIGGER_RATIO
          );
          if (emergencyCompactLevel > 0) {
            // 仅当常规压缩已真正把上下文降回触发阈值以下时，才退出紧急微压缩模式
            const probeNormal = this.normalizeVisibleMessagesForTurn(visibleRepair, {
              microcompactEnabled: false,
              collapseContext: false,
              emergencyCompactLevel: 0
            });
            const probeTokens = estimateQueryProtocolMessagesTokens(probeNormal.messages);
            if (probeTokens < collapseTriggerTokens) {
              emergencyCompactLevel = 0;
              const shouldMicrocompactAfterCompact = probeTokens >= microcompactTriggerTokens;
              if (shouldMicrocompactAfterCompact) {
                microcompactLatched = true;
              }
              normalizedTranscript = shouldMicrocompactAfterCompact
                ? this.normalizeVisibleMessagesForTurn(visibleRepair, {
                    microcompactEnabled: true,
                    collapseContext: false,
                    emergencyCompactLevel: 0
                  })
                : probeNormal;
            } else {
              microcompactLatched = true;
              collapseContextLatched = true;
              normalizedTranscript = this.normalizeVisibleMessagesForTurn(visibleRepair, {
                microcompactEnabled: true,
                collapseContext: true,
                emergencyCompactLevel
              });
            }
          } else {
            const uncollapsedTranscript = this.normalizeVisibleMessagesForTurn(visibleRepair, {
              microcompactEnabled: false,
              collapseContext: false,
              emergencyCompactLevel: 0
            });
            const postCompactTokens = estimateQueryProtocolMessagesTokens(
              uncollapsedTranscript.messages
            );
            const shouldCollapseAfterCompact = postCompactTokens >= collapseTriggerTokens;
            const shouldMicrocompactAfterCompact =
              shouldCollapseAfterCompact || postCompactTokens >= microcompactTriggerTokens;
            if (shouldMicrocompactAfterCompact) {
              microcompactLatched = true;
            }
            if (shouldCollapseAfterCompact) {
              collapseContextLatched = true;
            }
            normalizedTranscript = shouldCollapseAfterCompact
              ? this.normalizeVisibleMessagesForTurn(visibleRepair, {
                  microcompactEnabled: true,
                  collapseContext: true,
                  emergencyCompactLevel: 0
                })
              : shouldMicrocompactAfterCompact
                ? this.normalizeVisibleMessagesForTurn(visibleRepair, {
                    microcompactEnabled: true,
                    collapseContext: false,
                    emergencyCompactLevel: 0
                  })
                : uncollapsedTranscript;
          }
        }

        this.updateSession(input.workspace, refreshedSession.id, {
          status: input.resumeReason === "workspace_reopen" && iteration === 1 ? "resuming" : "querying_model"
        });

        const activeTask = this.getActiveTaskForTurn(input.workspace.id, refreshedSession);
        if (!this.isTaskClosurePending(activeTask, substantiveWorkVersion, lastTaskUpdateVersion)) {
          taskClosureRepairCount = 0;
          taskClosureRepairNotes = [];
        }
        const agentDefinition = this.getSessionAgentDefinition(
          input.workspace.id,
          refreshedSession
        );
        const agentType = this.getSessionAgentType(
          input.workspace.id,
          refreshedSession,
          agentDefinition
        );
        const appSettings = this.options.getAppSettings();
        const sessionWorkingDirectories = this.options.getSessionWorkingDirectories({
          workspaceRoot: input.workspace.id,
          sessionId: refreshedSession.id,
          toolWorkspaceRoot: input.workspace.rootPath
        });
        const workspaceFolderRoots = (input.workspace.folders ?? []).map((f) => f.path).filter(Boolean);
        const effectiveAllowedRoots = Array.from(new Set([
          ...sessionWorkingDirectories.allowedRoots,
          ...workspaceFolderRoots,
        ]));
        const prompt = this.turnContextAssembler.assembleTurnPrompt({
          workspace: input.workspace,
          session: refreshedSession,
          iterationNo: iteration,
          isInitialTurnContext: !hasExecutedToolInRun,
          runContextCache,
          initialUserPrompt: input.initialUserPrompt,
          activeTask,
          visibleMessages,
          compaction: refreshedCompaction,
          normalizedTranscript,
          hadTrailingUserMessage: visibleRepair.hadTrailingUserMessage,
          agentDefinition,
          agentType,
          appSettings,
          sessionWorkingDirectories,
          extraContextNotes: [
            ...taskClosureRepairNotes,
            ...doomLoopGuardNotes
          ]
        });
        const modelTarget: ModelInvocationTarget = {
          modelId: refreshedSession.modelId ?? null,
          modelTier: agentDefinition?.modelTier ?? "primary",
          thinkingEffort: refreshedSession.thinkingEffort ?? null,
          ...(forceDisableThinkingForNextTurn ? { disableThinking: true } : {})
        };
        const contextBudget = this.options.modelGateway.getContextBudget(modelTarget);
        const contextUsage = estimateQueryTurnContextUsage({
          messages: prompt.queryMessages,
          toolDefinitionsJson: prompt.toolDefinitionsJson,
          contextBudget
        });
        const transcriptOnlyTokens = estimateQueryProtocolMessagesTokens(
          normalizedTranscript.messages
        );
        lastPromptOverheadTokens = Math.max(0, contextUsage.usedTokens - transcriptOnlyTokens);
        // 全量预算水位检查：将 systemPrompt、toolDefinitionsJson、contextNotes（Skills/Memories）
        // 与 compactionPrelude 一并纳入触发判定，避免仅按对话历史估算而漏算固定/动态开销。
        // 增加消息增量冷却：防止固定开销本身接近/超过阈值时，每执行一次工具就重复触发全量 LLM 摘要压缩。
        const inFullBudgetCompactCooldown =
          lastFullCompactMessageCount !== null &&
          messages.length - lastFullCompactMessageCount < QueryLoop.FULL_BUDGET_COMPACT_MIN_NEW_MESSAGES;
        if (
          !didFullBudgetCompactThisTurn &&
          reusedView !== null &&
          contextUsage.usedTokens > contextBudget.compactionTriggerTokens
        ) {
          if (inFullBudgetCompactCooldown) {
            this.options.logger.debug(
              {
                sessionId: input.sessionId,
                iterationNo: iteration,
                usedTokens: contextUsage.usedTokens,
                compactionTriggerTokens: contextBudget.compactionTriggerTokens,
                messagesSinceLastCompact: messages.length - (lastFullCompactMessageCount ?? 0),
                minNewMessages: QueryLoop.FULL_BUDGET_COMPACT_MIN_NEW_MESSAGES
              },
              "Skipping proactive full-budget compaction during cooldown window"
            );
          } else {
            const fullBudgetCompactResult = await this.compactTranscriptIfNeeded(
              input.workspace,
              refreshedSession,
              messages,
              refreshedCompaction,
              input.signal,
              {
                forceCompact: true,
                modelTier: turnModelTier,
                emergencyCompactLevel,
                retainCandidates: [
                  QueryLoop.COMPACTION_RETAIN_RECENT,
                  ...QueryLoop.REACTIVE_COMPACTION_RETAIN_CANDIDATES
                ]
              }
            );
            if (fullBudgetCompactResult === null) {
              didFullBudgetCompactThisTurn = true;
              lastFullCompactMessageCount = messages.length;
              runContextCache.lastDynamicNoteSignatures = undefined;
              lastObservedInputTokens = null;
              lastPromptOverheadTokens = null;
              microcompactLatched = false;
              collapseContextLatched = false;
              iteration -= 1;
              continue;
            }
            // 未找到安全切点时也进入冷却，避免每轮在固定开销超标下重复执行切分评估
            lastFullCompactMessageCount = messages.length;
          }
        }
        this.updateSession(input.workspace, refreshedSession.id, {
          contextUsage
        });

        let decision = null;
        try {
          if (this.options.modelGateway.hasQueryTurnFor(modelTarget)) {
            for await (const event of this.options.modelGateway.streamQueryTurn(
              {
                prompt,
                workspaceRoot: input.workspace.rootPath,
                accessPermission: appSettings.accessPermission,
                allowedRoots: effectiveAllowedRoots,
                sessionDataDir: sessionWorkingDirectories.sessionDataDir,
                sessionOutputDir: sessionWorkingDirectories.sessionOutputDir,
                sessionScratchDir: sessionWorkingDirectories.sessionScratchDir,
                sessionId: input.sessionId,
                signal: input.signal
              },
              modelTarget
            )) {
              if (event.type === "stream_event") {
                this.options.onStreamEvent(input.workspace.id, input.sessionId, event.event);
                continue;
              }

              if (event.type === "tool_call_completed") {
                decision = event.decision;
                break;
              }

              decision = event.decision;
            }
          }
          modelRetryCount = 0;
          reactiveCompactionCount = 0;
          didFullBudgetCompactThisTurn = false;
          const turnUsage = decision?.usage ?? null;
          const observedInput = turnUsage?.inputTokens;
          if (typeof observedInput === "number" && Number.isFinite(observedInput) && observedInput > 0) {
            lastObservedInputTokens = observedInput;
            const cacheReadTokens = turnUsage?.cacheReadInputTokens ?? 0;
            const cacheCreationTokens = turnUsage?.cacheCreationInputTokens ?? 0;
            const outputTokens = turnUsage?.outputTokens ?? 0;
            const rawReasoning = turnUsage?.reasoningTokens ?? 0;
            const reasoningTokens =
              typeof rawReasoning === "number" && Number.isFinite(rawReasoning) && rawReasoning >= 0
                ? rawReasoning
                : 0;
            // Anthropic usage.inputTokens 已包含 cacheRead + cacheCreation，取 max 避免重复累加分母
            const totalPromptTokens = Math.max(
              observedInput,
              cacheReadTokens + cacheCreationTokens
            );
            const uncachedInputTokens = Math.max(
              0,
              totalPromptTokens - cacheReadTokens - cacheCreationTokens
            );
            runUsageMetrics.modelCalls += 1;
            runUsageMetrics.inputTokens += totalPromptTokens;
            runUsageMetrics.uncachedInputTokens += uncachedInputTokens;
            runUsageMetrics.outputTokens += outputTokens;
            runUsageMetrics.reasoningTokens += reasoningTokens;
            runUsageMetrics.cacheReadInputTokens += cacheReadTokens;
            runUsageMetrics.cacheCreationInputTokens += cacheCreationTokens;
            const cacheHitRate =
              totalPromptTokens > 0
                ? Number(((cacheReadTokens / totalPromptTokens) * 100).toFixed(1))
                : 0;
            this.options.logger.info(
              {
                sessionId: input.sessionId,
                iterationNo: iteration,
                totalPromptTokens,
                uncachedInputTokens,
                outputTokens,
                reasoningTokens,
                cacheReadInputTokens: cacheReadTokens,
                cacheCreationInputTokens: cacheCreationTokens,
                cacheHitRatePct: cacheHitRate,
                cumulativeInputTokens: runUsageMetrics.inputTokens,
                cumulativeUncachedInputTokens: runUsageMetrics.uncachedInputTokens,
                cumulativeReasoningTokens: runUsageMetrics.reasoningTokens,
                cumulativeCacheReadTokens: runUsageMetrics.cacheReadInputTokens
              },
              "Model turn usage recorded"
            );
            const limitTokens = contextBudget.contextWindowTokens;
            this.updateSession(input.workspace, refreshedSession.id, {
              contextUsage: {
                ...contextUsage,
                usedTokens: observedInput,
                usagePercent: limitTokens > 0 ? (observedInput / limitTokens) * 100 : 0
              }
            });
          }
        } catch (error) {
          if (input.signal?.aborted) {
            if (!this.options.sessionStore.getSession(input.workspace.id, input.sessionId)) {
              this.options.consumeCancellationRequest(input.sessionId);
              return;
            }
            if (!this.finishSessionIfCancelled(input.workspace, refreshedSession, input.promptId)) {
              const abortedMessage = this.appendMessage(input.workspace, input.sessionId, {
                role: "assistant",
                kind: "status",
                contentText: "Run cancelled.",
                isSidechain: refreshedSession.kind === "sidechain",
                taskId: refreshedSession.taskId,
                promptId: input.promptId
              });
              this.finishSession(input.workspace, refreshedSession, abortedMessage.createdAt, "idle");
            }
            return;
          }

          const classified = classifyModelError(error);
          if (
            classified.isContextOverflow &&
            (reactiveCompactionCount < QueryLoop.REACTIVE_COMPACTION_MAX_ATTEMPTS ||
              emergencyCompactLevel < 2)
          ) {
            if (reactiveCompactionCount < QueryLoop.REACTIVE_COMPACTION_MAX_ATTEMPTS) {
              const latestCompaction = this.options.transcriptStore.readCompaction(
                input.workspace.id,
                input.sessionId
              );
              const latestMessages = this.options.transcriptStore.listMessages(
                input.workspace.id,
                input.sessionId
              );
              const reactiveResult = await this.compactTranscriptIfNeeded(
                input.workspace,
                refreshedSession,
                latestMessages,
                latestCompaction,
                input.signal,
                {
                  forceCompact: true,
                  modelTier: turnModelTier,
                  emergencyCompactLevel,
                  retainCandidates: QueryLoop.REACTIVE_COMPACTION_RETAIN_CANDIDATES
                }
              );
              if (reactiveResult === null) {
                reactiveCompactionCount += 1;
                lastFullCompactMessageCount = latestMessages.length;
                runContextCache.lastDynamicNoteSignatures = undefined;
                lastObservedInputTokens = null;
                lastPromptOverheadTokens = null;
                microcompactLatched = false;
                collapseContextLatched = false;
                didFullBudgetCompactThisTurn = true;
                this.options.logger.warn(
                  {
                    err: error,
                    sessionId: input.sessionId,
                    reactiveCompactionCount
                  },
                  "Context overflow detected; compacted transcript reactively and retrying turn"
                );
                iteration -= 1;
                continue;
              }
            }
            // 若保留区消息太少无法再切分（如仅 1~2 条超大 Read/截图消息）或切分额度已用尽，
            // 独立升级应急微压缩（Level 1 -> Level 2）兜底保命
            if (emergencyCompactLevel < 2) {
              emergencyCompactLevel = (emergencyCompactLevel + 1) as 1 | 2;
              collapseContextLatched = true;
              lastObservedInputTokens = null;
              didFullBudgetCompactThisTurn = true;
              this.options.logger.warn(
                {
                  err: error,
                  sessionId: input.sessionId,
                  reactiveCompactionCount,
                  emergencyCompactLevel
                },
                "Context overflow with unsplitable tail; escalating emergency micro-compaction and retrying turn"
              );
              iteration -= 1;
              continue;
            }
          }

          if (!classified.isRetryable) {
            this.options.logger.warn(
              {
                err: error,
                sessionId: input.sessionId,
                statusCode: classified.statusCode,
                errorCode: classified.errorCode
              },
              "Model turn failed with non-retryable error"
            );
            throw error;
          }

          modelRetryCount += 1;
          const retryDelayMs = QueryLoop.getModelRetryDelayMs(modelRetryCount);
          this.options.logger.warn(
            {
              err: error,
              sessionId: input.sessionId,
              modelRetryCount,
              retryDelayMs
            },
            "Model turn failed"
          );
          if (retryDelayMs !== null) {
            this.updateSession(input.workspace, refreshedSession.id, {
              status: "retrying"
            });
            await QueryLoop.delay(retryDelayMs, input.signal);
            iteration -= 1;
            continue;
          }

          throw error;
        }

        if (this.finishSessionIfCancelled(input.workspace, refreshedSession, input.promptId)) {
          return;
        }

        const evaluation = this.evaluateTurn({
          decision,
          fallbackPlan:
            iteration === 1
              ? planToolPrompt(input.initialUserPrompt, {
                  workspaceRoot: input.workspace.rootPath,
                  accessPermission: appSettings.accessPermission,
                  allowedRoots: effectiveAllowedRoots,
                  sessionDataDir: sessionWorkingDirectories.sessionDataDir,
                  sessionOutputDir: sessionWorkingDirectories.sessionOutputDir,
                  sessionScratchDir: sessionWorkingDirectories.sessionScratchDir
                })
              : null,
          lastUserPrompt: input.initialUserPrompt,
          iterationNo: iteration,
          workspaceRoot: input.workspace.rootPath,
          accessPermission: appSettings.accessPermission,
          session: refreshedSession,
          activeTask,
          hadSubstantiveWorkThisRun: substantiveWorkVersion > 0,
          substantiveWorkVersion,
          lastTaskUpdateVersion,
          taskClosureRepairCount,
          lengthContinuationCount,
          emptyResponseRetryCount,
          visibleMessages
        });

        if (evaluation.transition === "continue_with_tool") {
          emptyResponseRetryCount = 0;
          hasExecutedToolInRun = true;
          // 成功恢复产出有效工具调用后，解除临时关闭 thinking 的标记：
          // OpenAI 兼容模型可立即恢复思考；Anthropic 若本工具链中存在无签名 assistant 消息，
          // anthropicProvider 内的 hasUnsignedAssistantInCurrentToolLoop 会自动安全跳过 thinking，避免 400。
          forceDisableThinkingForNextTurn = false;
          const toolExecutionResult = await this.executeTurnOperations(
            input.workspace,
            refreshedSession,
            evaluation.operations,
            input.promptId,
            input.signal
          );
          const hasTaskUpdate = toolExecutionResult.executedToolNames.includes("TaskUpdate");
          const hasNonReadOnlySubstantive = toolExecutionResult.executedToolNames.some(
            (toolName) =>
              this.isSubstantiveToolName(toolName) && !isConcurrentReadOnlyTool(toolName)
          );
          if (hasTaskUpdate && !hasNonReadOnlySubstantive) {
            // 同轮已完成 TaskUpdate 且仅伴随只读检查时，不再因只读工具重新触发 TaskClosureRepair
            lastTaskUpdateVersion = substantiveWorkVersion;
            taskClosureRepairCount = 0;
            taskClosureRepairNotes = [];
          } else {
            for (const toolName of toolExecutionResult.executedToolNames) {
              if (toolName === "TaskUpdate") {
                lastTaskUpdateVersion = substantiveWorkVersion;
                taskClosureRepairCount = 0;
                taskClosureRepairNotes = [];
              }
              if (this.isSubstantiveToolName(toolName)) {
                substantiveWorkVersion += 1;
              }
            }
          }
          if (toolExecutionResult.outcome === "requires_action") {
            return;
          }
          // 维护最近 N 轮的失败目标滑动窗口，捕获“Edit 失败 -> Read 成功 -> 同样的 Edit 失败”等 A-B 振荡死循环
          const failedTarget = toolExecutionResult.failedToolTarget;
          recentFailureTargetWindow.push(failedTarget);
          if (recentFailureTargetWindow.length > QueryLoop.DOOM_LOOP_WINDOW_SIZE) {
            recentFailureTargetWindow.shift();
          }

          if (
            toolExecutionResult.outcome === "success" ||
            toolExecutionResult.hadSuccessfulExecution
          ) {
            lastFailedToolSignature = null;
            consecutiveSameToolFailureCount = 0;
            let setReadLoopWarning = false;
            // 检测“成功但无进展”的重复只读调用，防止空转至 1,000 轮
            const readOps = evaluation.operations.filter(
              (op): op is Extract<QueryLoopTurnOperation, { type: "tool_execution" }> =>
                op.type === "tool_execution" &&
                (op.execution.plan.toolName === "Read" ||
                  op.execution.plan.toolName === "Grep" ||
                  op.execution.plan.toolName === "Glob")
            );
            const hasWriteOp = evaluation.operations.some(
              (op) =>
                op.type === "tool_execution" &&
                op.execution.plan.toolName !== "Read" &&
                op.execution.plan.toolName !== "Grep" &&
                op.execution.plan.toolName !== "Glob"
            );
            if (hasWriteOp) {
              recentReadCallSignatures.length = 0;
            } else if (readOps.length === 1) {
              const sig = `${readOps[0].execution.plan.toolName}:${JSON.stringify(readOps[0].execution.plan.input)}`;
              recentReadCallSignatures.push(sig);
              if (recentReadCallSignatures.length > 12) {
                recentReadCallSignatures.shift();
              }
              const sameSigCount = recentReadCallSignatures.filter((entry) => entry === sig).length;
              if (sameSigCount >= 5) {
                const abortedMessage = this.appendMessage(input.workspace, input.sessionId, {
                  role: "assistant",
                  kind: "status",
                  contentText:
                    "检测到连续多次重复执行完全相同的只读查询且无新进展，已自动收尾。请明确下一步操作或直接告知当前结论。",
                  isSidechain: refreshedSession.kind === "sidechain",
                  taskId: refreshedSession.taskId,
                  promptId: input.promptId
                });
                this.finishSession(input.workspace, refreshedSession, abortedMessage.createdAt, "idle");
                return;
              }
              if (sameSigCount >= 3) {
                setReadLoopWarning = true;
                doomLoopGuardNotes = [
                  [
                    "# No-Progress Read Loop Guard",
                    `你已连续 ${sameSigCount} 次执行完全相同的只读查询（${readOps[0].execution.plan.toolName}）。`,
                    "- 请勿继续重复相同查询；基于已有上下文直接进入修改、切换排查方向或向用户汇报当前结论。"
                  ].join("\n")
                ];
              }
            }
            // 若存在滑动窗口内高频重复失败的目标，即使中间夹杂了其他成功调用（如 Read），仍保留警告/熔断能力
            if (failedTarget) {
              const windowSameTargetCount = recentFailureTargetWindow.filter(
                (entry) => entry === failedTarget
              ).length;
              if (windowSameTargetCount >= QueryLoop.DOOM_LOOP_ABORT_THRESHOLD) {
                const abortedMessage = this.appendMessage(input.workspace, input.sessionId, {
                  role: "assistant",
                  kind: "error",
                  contentText:
                    `Stopped after repeating failing calls to ${failedTarget} ${windowSameTargetCount} times within the recent ${QueryLoop.DOOM_LOOP_WINDOW_SIZE} turns.`,
                  isSidechain: refreshedSession.kind === "sidechain",
                  taskId: refreshedSession.taskId,
                  promptId: input.promptId
                });
                this.finishSession(input.workspace, refreshedSession, abortedMessage.createdAt, "error");
                return;
              }
              if (windowSameTargetCount >= QueryLoop.DOOM_LOOP_WARN_THRESHOLD) {
                doomLoopGuardNotes = [
                  [
                    "# Repeated Tool Failure Guard",
                    `你在最近 ${QueryLoop.DOOM_LOOP_WINDOW_SIZE} 轮中已针对同一目标（${failedTarget}）反复失败 ${windowSameTargetCount} 次。`,
                    "- 请立即停止重复相同的失败路径，重新审视根因或切换执行策略；若确受环境/权限阻断，请直接向用户说明。"
                  ].join("\n")
                ];
              } else if (!setReadLoopWarning) {
                doomLoopGuardNotes = [];
              }
            } else if (!setReadLoopWarning) {
              doomLoopGuardNotes = [];
            }
          } else if (
            toolExecutionResult.outcome === "error" &&
            toolExecutionResult.failedToolSignature
          ) {
            if (toolExecutionResult.failedToolSignature === lastFailedToolSignature) {
              consecutiveSameToolFailureCount += 1;
            } else {
              lastFailedToolSignature = toolExecutionResult.failedToolSignature;
              consecutiveSameToolFailureCount = 1;
              doomLoopGuardNotes = [];
            }

            const windowSameTargetCount = failedTarget
              ? recentFailureTargetWindow.filter((entry) => entry === failedTarget).length
              : 0;
            const effectiveFailureCount = Math.max(
              consecutiveSameToolFailureCount,
              windowSameTargetCount
            );

            if (effectiveFailureCount >= QueryLoop.DOOM_LOOP_ABORT_THRESHOLD) {
              const abortedMessage = this.appendMessage(input.workspace, input.sessionId, {
                role: "assistant",
                kind: "error",
                contentText:
                  `Stopped after repeating the same failing tool call ${effectiveFailureCount} times consecutively.`,
                isSidechain: refreshedSession.kind === "sidechain",
                taskId: refreshedSession.taskId,
                promptId: input.promptId
              });
              this.finishSession(input.workspace, refreshedSession, abortedMessage.createdAt, "error");
              return;
            }

            if (effectiveFailureCount >= QueryLoop.DOOM_LOOP_WARN_THRESHOLD) {
              doomLoopGuardNotes = [
                [
                  "# Repeated Tool Failure Guard",
                  `你已经累计 ${effectiveFailureCount} 次调用同一失败目标并持续报错。`,
                  "- 禁止再次重复完全相同的失败调用。",
                  "- 请先重新检查报错信息、重新读取目标文件或更换排查/执行方案；如果确实受阻，请向用户说明原因。"
                ].join("\n")
              ];
            }
          }
          continue;
        }

        if (evaluation.transition === "continue_length") {
          lengthContinuationCount += 1;
          const partialContent = evaluation.thinkingBlocks?.length
            ? [
                ...evaluation.thinkingBlocks,
                { type: "text" as const, text: evaluation.assistantText }
              ]
            : undefined;
          this.appendMessage(input.workspace, input.sessionId, {
            role: "assistant",
            kind: "text",
            content: partialContent,
            contentText: evaluation.assistantText,
            thought: evaluation.thought ?? undefined,
            isSidechain: refreshedSession.kind === "sidechain",
            taskId: refreshedSession.taskId,
            promptId: input.promptId
          });
          doomLoopGuardNotes = [
            "# Length Continuation",
            "你上一条回复因达到单轮输出长度上限（max_tokens）而被截断。请紧接着上文未完成的位置继续输出剩余内容，不要重复已输出的部分。"
          ];
          continue;
        }

        if (evaluation.transition === "retry_empty") {
          emptyResponseRetryCount += 1;
          // 第 2 次重试时临时关闭 extended thinking，确保输出预算全部用于正文或工具调用
          if (emptyResponseRetryCount >= 2) {
            forceDisableThinkingForNextTurn = true;
          }
          doomLoopGuardNotes = [
            [
              "# Empty Response Recovery",
              "上一轮未输出任何有效正文或工具调用（可能思考耗尽了输出预算）。请精简思考过程，直接给出明确结论或发起下一步工具调用。"
            ].join("\n")
          ];
          continue;
        }

        if (evaluation.transition === "repair_task_closure") {
          taskClosureRepairCount += 1;
          taskClosureRepairNotes = [evaluation.repairNote];
          this.options.logger.debug(
            {
              sessionId: refreshedSession.id,
              taskId: activeTask?.id ?? null,
              taskClosureRepairCount
            },
            "Injecting task closure repair note"
          );
          continue;
        }

        if (evaluation.transition === "respond_to_user") {
          const finalContent = evaluation.thinkingBlocks?.length
            ? [
                ...evaluation.thinkingBlocks,
                { type: "text" as const, text: evaluation.assistantText }
              ]
            : undefined;
          const finalMetadata = {
            modelId: evaluation.trace?.request.modelId ?? refreshedSession.modelId ?? null,
            model: evaluation.trace?.request.model ?? null,
            thinkingEffort:
              evaluation.trace?.request.thinkingEffort ?? refreshedSession.thinkingEffort ?? null,
            ...(evaluation.trace ? { trace: evaluation.trace } : {})
          };
          const finalMessage = this.appendMessage(input.workspace, input.sessionId, {
            role: "assistant",
            kind: "text",
            content: finalContent,
            contentText: evaluation.assistantText,
            thought: evaluation.thought ?? undefined,
            metadata: finalMetadata,
            contentJson: evaluation.trace ? { trace: evaluation.trace } : undefined,
            isSidechain: refreshedSession.kind === "sidechain",
            taskId: refreshedSession.taskId,
            promptId: input.promptId
          });
          this.finishSession(input.workspace, refreshedSession, finalMessage.createdAt, "idle");
          return;
        }

        if (evaluation.transition === "await_user") {
          const waitingContent = evaluation.thinkingBlocks?.length
            ? [
                ...evaluation.thinkingBlocks,
                { type: "text" as const, text: evaluation.assistantText }
              ]
            : undefined;
          const waitingMetadata = {
            modelId: evaluation.trace?.request.modelId ?? refreshedSession.modelId ?? null,
            model: evaluation.trace?.request.model ?? null,
            thinkingEffort:
              evaluation.trace?.request.thinkingEffort ?? refreshedSession.thinkingEffort ?? null,
            ...(evaluation.trace ? { trace: evaluation.trace } : {})
          };
          const waitingMessage = this.appendMessage(input.workspace, input.sessionId, {
            role: "assistant",
            kind: "status",
            content: waitingContent,
            contentText: evaluation.assistantText,
            thought: evaluation.thought ?? undefined,
            metadata: waitingMetadata,
            contentJson: evaluation.trace ? { trace: evaluation.trace } : undefined,
            isSidechain: refreshedSession.kind === "sidechain",
            taskId: refreshedSession.taskId,
            promptId: input.promptId
          });
          this.finishSession(input.workspace, refreshedSession, waitingMessage.createdAt, "waiting_user");
          return;
        }

        const errorMessage = this.appendMessage(input.workspace, input.sessionId, {
          role: "assistant",
          kind: "error",
          contentText: evaluation.errorText,
          contentJson: evaluation.trace ? { trace: evaluation.trace } : undefined,
          isSidechain: refreshedSession.kind === "sidechain",
          taskId: refreshedSession.taskId,
          promptId: input.promptId
        });
        this.finishSession(input.workspace, refreshedSession, errorMessage.createdAt, "error");
        return;
      }

      const session = this.getRequiredSession(input.workspace.id, input.sessionId);
      const stoppedMessage = this.appendMessage(input.workspace, input.sessionId, {
        role: "assistant",
        kind: "error",
        contentText: "Stopped after reaching the maximum number of tool iterations.",
        isSidechain: session.kind === "sidechain",
        taskId: session.taskId,
        promptId: input.promptId
      });
      this.finishSession(input.workspace, session, stoppedMessage.createdAt, "error");
    } catch (error) {
      const session = this.options.sessionStore.getSession(input.workspace.id, input.sessionId);
      if (!session) {
        this.options.consumeCancellationRequest(input.sessionId);
        return;
      }
      if (input.signal?.aborted) {
        if (!this.finishSessionIfCancelled(input.workspace, session, input.promptId)) {
          const abortedMessage = this.appendMessage(input.workspace, input.sessionId, {
            role: "assistant",
            kind: "status",
            contentText: "Run cancelled.",
            isSidechain: session.kind === "sidechain",
            taskId: session.taskId ?? null,
            promptId: input.promptId
          });
          this.finishSession(input.workspace, session, abortedMessage.createdAt, "idle");
        }
        return;
      }
      this.options.logger.error({ err: error, sessionId: input.sessionId }, "Query loop failed");
      const failureMessage = this.appendMessage(input.workspace, input.sessionId, {
        role: "assistant",
        kind: "error",
        contentText: QueryLoop.formatErrorForUser(error),
        isSidechain: session.kind === "sidechain",
        taskId: session.taskId ?? null,
        promptId: input.promptId
      });
      this.finishSession(input.workspace, session, failureMessage.createdAt, "error");
    }
  }

  private getMaxToolIterations(agentDefinition?: AgentDefinition | null): number {
    const configuredMax = this.options.getAppSettings().maxToolIterations;
    const globalMax =
      Number.isFinite(configuredMax) && configuredMax > 0
        ? Math.floor(configuredMax)
        : 1_000;
    const agentMaxTurns = agentDefinition?.maxTurns;
    if (typeof agentMaxTurns === "number" && Number.isFinite(agentMaxTurns) && agentMaxTurns > 0) {
      return Math.min(globalMax, Math.floor(agentMaxTurns));
    }
    return globalMax;
  }

  private static delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("Operation cancelled."));
    }

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timeout);
        reject(signal?.reason ?? new Error("Operation cancelled."));
      };
      const timeout = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  static getModelRetryDelayMs(modelRetryCount: number): number | null {
    if (!Number.isFinite(modelRetryCount) || modelRetryCount <= 0) {
      return null;
    }

    return QueryLoop.MODEL_RETRY_DELAYS_MS[modelRetryCount - 1] ?? null;
  }

  private static formatErrorForUser(error: unknown): string {
    if (!(error instanceof Error)) {
      return "The assistant run failed unexpectedly.";
    }

    const causeMessage = QueryLoop.getCauseMessage(error);
    if (!causeMessage || causeMessage === error.message) {
      return error.message;
    }

    return `${error.message}: ${causeMessage}`;
  }

  private static getCauseMessage(error: Error): string | null {
    const cause = (error as { cause?: unknown }).cause;
    if (cause instanceof Error) {
      return cause.message.trim() || null;
    }
    if (typeof cause === "string") {
      return cause.trim() || null;
    }
    if (typeof cause === "object" && cause !== null && "message" in cause) {
      const message = (cause as { message?: unknown }).message;
      return typeof message === "string" ? message.trim() || null : null;
    }

    return null;
  }

  private normalizeVisibleMessagesForTurn(
    visibleRepair: ReturnType<typeof repairTranscriptForRuntime>,
    options: {
      microcompactEnabled?: boolean;
      collapseContext: boolean;
      emergencyCompactLevel: 0 | 1 | 2;
    }
  ): ReturnType<typeof normalizeTranscriptForModel> {
    if (options.emergencyCompactLevel === 2) {
      // Level 2：recentToolResultCount=0 确保连最新 1 条超大纯文本 tool_result 也会被 microcompact，
      // 同时移除历史图片 base64，最大限度挽救无法继续切分的 Context Overflow。
      return normalizeTranscriptForModel(visibleRepair.runtimeMessages, {
        issues: visibleRepair.issues,
        microcompactEnabled: true,
        collapseContext: true,
        recentToolResultCount: 0,
        toolResultCharBudget: 1_500,
        collapseThresholdToolCalls: 1,
        collapseStepSize: 1,
        includeImages: false
      });
    }
    if (options.emergencyCompactLevel === 1) {
      // Level 1：更早的工具结果走 collapse，最近 2 条超 4,000 字符的大输出走 microcompact 保留预览与 artifact 路径
      return normalizeTranscriptForModel(visibleRepair.runtimeMessages, {
        issues: visibleRepair.issues,
        microcompactEnabled: true,
        collapseContext: true,
        recentToolResultCount: 0,
        toolResultCharBudget: 4_000,
        collapseThresholdToolCalls: 2,
        collapseStepSize: 1
      });
    }
    return normalizeTranscriptForModel(visibleRepair.runtimeMessages, {
      issues: visibleRepair.issues,
      microcompactEnabled: options.microcompactEnabled ?? options.collapseContext,
      collapseContext: options.collapseContext,
      collapseThresholdToolCalls: QueryLoop.COLLAPSE_THRESHOLD_TOOL_CALLS,
      collapseStepSize: QueryLoop.COLLAPSE_STEP_SIZE
    });
  }

  private async compactTranscriptIfNeeded(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    messages: TranscriptMessageSnapshot[],
    existingCompaction: SessionCompactionSnapshot | null,
    signal?: AbortSignal,
    options?: {
      forceCompact?: boolean;
      observedInputTokens?: number | null;
      estimatedOverheadTokens?: number;
      microcompactLatched?: boolean;
      collapseContextLatched?: boolean;
      modelTier?: "primary" | "fast";
      emergencyCompactLevel?: 0 | 1 | 2;
      retainCandidates?: readonly number[];
    }
  ): Promise<TranscriptView | null> {
    const visibleMessages = existingCompaction
      ? messages.filter((message) => message.sequenceNo > existingCompaction.upToSequenceNo)
      : messages;
    const visibleRepair = repairTranscriptForRuntime({
      sessionId: session.id,
      messages: visibleMessages
    });
    const contextBudget = this.options.modelGateway.getContextBudget({
      modelId: session.modelId ?? null,
      modelTier: options?.modelTier
    });
    const microcompactTriggerTokens = Math.floor(
      contextBudget.compactionTriggerTokens * QueryLoop.MICROCOMPACT_TRIGGER_RATIO
    );
    const collapseTriggerTokens = Math.floor(
      contextBudget.compactionTriggerTokens * QueryLoop.COLLAPSE_TRIGGER_RATIO
    );
    const emergencyLevel = options?.emergencyCompactLevel ?? 0;
    const mustCollapse =
      emergencyLevel > 0 ||
      Boolean(options?.forceCompact) ||
      Boolean(options?.collapseContextLatched);
    let shouldEnableCollapse = mustCollapse;
    let shouldEnableMicrocompact = mustCollapse || Boolean(options?.microcompactLatched);
    let normalizedTranscript: ReturnType<typeof normalizeTranscriptForModel>;
    let savedByCompressionTokens = 0;

    const estimatedOverheadTokens = Math.max(0, options?.estimatedOverheadTokens ?? 0);
    if (mustCollapse) {
      normalizedTranscript = this.normalizeVisibleMessagesForTurn(visibleRepair, {
        microcompactEnabled: true,
        collapseContext: true,
        emergencyCompactLevel: emergencyLevel
      });
    } else if (options?.microcompactLatched) {
      // 上一轮已处于 microcompact 模式，observedInputTokens 已包含 microcompact 后的真实体积：
      // 以 microcompactOnly 作为本轮基线判断是否需要升级到 collapse，仅在发生模式升级时按增量扣减，
      // 避免重复扣减存量 microcompact 收益导致水位低估。
      const microcompactedTranscript = this.normalizeVisibleMessagesForTurn(visibleRepair, {
        microcompactEnabled: true,
        collapseContext: false,
        emergencyCompactLevel: 0
      });
      const microcompactedTokens = estimateQueryProtocolMessagesTokens(
        microcompactedTranscript.messages
      );
      const baselineEffectiveTokens = Math.max(
        microcompactedTokens + estimatedOverheadTokens,
        options?.observedInputTokens ?? 0
      );
      shouldEnableCollapse = baselineEffectiveTokens >= collapseTriggerTokens;
      shouldEnableMicrocompact = true;
      if (shouldEnableCollapse) {
        normalizedTranscript = this.normalizeVisibleMessagesForTurn(visibleRepair, {
          microcompactEnabled: true,
          collapseContext: true,
          emergencyCompactLevel: 0
        });
        savedByCompressionTokens = Math.max(
          0,
          microcompactedTokens - estimateQueryProtocolMessagesTokens(normalizedTranscript.messages)
        );
      } else {
        normalizedTranscript = microcompactedTranscript;
      }
    } else {
      // 先按无损（不微压缩、不折叠）模式估算实际水位：
      // - 低于 65% 触发阈值：保留全部历史工具结果原文，避免“边做边忘”与前缀缓存击穿；
      // - 达到 65% 触发阈值：开启历史超长工具结果微压缩；
      // - 达到 80% 触发阈值：开启历史工具结果折叠，并按相对无损基线的增量节省折减上一轮观测值，让折叠缓冲真正生效。
      const uncollapsedTranscript = this.normalizeVisibleMessagesForTurn(visibleRepair, {
        microcompactEnabled: false,
        collapseContext: false,
        emergencyCompactLevel: 0
      });
      const rawVisibleTokenCount = estimateQueryProtocolMessagesTokens(uncollapsedTranscript.messages);
      const rawEffectiveTokenCount = Math.max(
        rawVisibleTokenCount + estimatedOverheadTokens,
        options?.observedInputTokens ?? 0
      );
      shouldEnableCollapse = rawEffectiveTokenCount >= collapseTriggerTokens;
      shouldEnableMicrocompact =
        shouldEnableCollapse || rawEffectiveTokenCount >= microcompactTriggerTokens;

      if (shouldEnableCollapse) {
        normalizedTranscript = this.normalizeVisibleMessagesForTurn(visibleRepair, {
          microcompactEnabled: true,
          collapseContext: true,
          emergencyCompactLevel: 0
        });
        savedByCompressionTokens = Math.max(
          0,
          rawVisibleTokenCount - estimateQueryProtocolMessagesTokens(normalizedTranscript.messages)
        );
      } else if (shouldEnableMicrocompact) {
        normalizedTranscript = this.normalizeVisibleMessagesForTurn(visibleRepair, {
          microcompactEnabled: true,
          collapseContext: false,
          emergencyCompactLevel: 0
        });
        savedByCompressionTokens = Math.max(
          0,
          rawVisibleTokenCount - estimateQueryProtocolMessagesTokens(normalizedTranscript.messages)
        );
      } else {
        normalizedTranscript = uncollapsedTranscript;
      }
    }
    // This repair+normalize is exactly what run() needs to build the turn
    // prompt. Hand it back when we do not compact so the caller can reuse it
    // instead of recomputing. Returns null after compaction (the transcript
    // changed) so the caller recomputes from the new compaction snapshot.
    const reusableView: TranscriptView = {
      visibleMessages,
      visibleRepair,
      normalizedTranscript,
      microcompacted: shouldEnableMicrocompact,
      collapsed: shouldEnableCollapse
    };
    const visibleTokenCount = estimateQueryProtocolMessagesTokens(normalizedTranscript.messages);
    const adjustedObservedInputTokens =
      options?.observedInputTokens != null
        ? Math.max(0, options.observedInputTokens - savedByCompressionTokens)
        : 0;
    const effectiveTokenCount = Math.max(
      visibleTokenCount + estimatedOverheadTokens,
      adjustedObservedInputTokens
    );

    if (!options?.forceCompact && effectiveTokenCount <= contextBudget.compactionTriggerTokens) {
      return reusableView;
    }

    const uncompactedMessages = messages.filter(
      (message) => message.sequenceNo > (existingCompaction?.upToSequenceNo ?? 0)
    );
    const retainCandidates = options?.retainCandidates ?? [
      QueryLoop.COMPACTION_RETAIN_RECENT,
      ...QueryLoop.REACTIVE_COMPACTION_RETAIN_CANDIDATES
    ];
    let boundary = findSafeCompactionBoundary(
      uncompactedMessages,
      retainCandidates[0] ?? QueryLoop.COMPACTION_RETAIN_RECENT
    );
    for (let i = 1; (!boundary.safe || boundary.cutoffIndex <= 0) && i < retainCandidates.length; i += 1) {
      boundary = findSafeCompactionBoundary(uncompactedMessages, retainCandidates[i]);
    }
    if (!boundary.safe || boundary.cutoffIndex <= 0) {
      return reusableView;
    }

    this.updateSession(workspace, session.id, { status: "compacting" });
    const messagesToCompact = uncompactedMessages.slice(0, boundary.cutoffIndex);
    if (messagesToCompact.length === 0) {
      this.updateSession(workspace, session.id, { status: "retrying" });
      return reusableView;
    }

    const structuredSummary = deriveStructuredCompaction(messagesToCompact);
    const existingStructuredSummary = existingCompaction
      ? {
          ...existingCompaction.structuredSummary,
          skillsUsed: existingCompaction.structuredSummary.skillsUsed ?? [],
          skillConstraints: existingCompaction.structuredSummary.skillConstraints ?? [],
          skillResourcesLoaded: existingCompaction.structuredSummary.skillResourcesLoaded ?? []
        }
      : null;
    const agentType = this.getSessionAgentType(workspace.id, session);
    // 仅在首次压缩时同步更新并复用 sessionMemory；若已存在历史 compaction，
    // 直接进入二阶重总结融合，避免无意义地串行调用两次 LLM 后又丢弃 sessionMemory。
    const sessionMemory = existingCompaction
      ? null
      : await this.updateSessionMemory(
          workspace,
          session,
          messagesToCompact,
          true,
          agentType,
          signal
        );
    signal?.throwIfAborted();
    // 首次压缩可直接复用覆盖到切点的 sessionMemory；若已存在历史 compaction，则必须走二阶重总结融合
    const summaryText = await this.generateCompactionSummary(
      workspace.id,
      workspace.rootPath,
      session.id,
      session.modelId ?? null,
      messagesToCompact,
      structuredSummary,
      existingCompaction,
      sessionMemory,
      agentType,
      signal
    );
    signal?.throwIfAborted();
    const parsed = parseSummary(summaryText);
    const cutoff = messagesToCompact.at(-1)!.sequenceNo;
    const prefix = messages.filter(m => m.sequenceNo <= cutoff);
    const openQuestions = readOpenQuestions(parsed.text) ?? existingStructuredSummary?.openQuestions ?? [];
    const contextAnchors = buildAnchors(prefix, existingCompaction?.contextAnchors ?? [],
      parsed.quotes, contextBudget.contextWindowTokens);
    const actions = [...(existingStructuredSummary?.actions ?? []), ...structuredSummary.actions].slice(-12);
    const compaction: SessionCompactionSnapshot = {
      sessionId: session.id,
      upToSequenceNo: messagesToCompact[messagesToCompact.length - 1].sequenceNo,
      summaryText: QueryLoop.resolveCompactedSummaryText(
        parsed.text,
        existingCompaction,
        contextBudget.compactSummaryMaxTokens
      ),
      summaryVersion: 4,
      contextAnchors,
      structuredSummary: existingStructuredSummary
        ? {
          facts: QueryLoop.dedupeHeadTail([...existingStructuredSummary.facts, ...structuredSummary.facts], 4, 12),
          actions,
          completedActions: actions.filter(a => a.status === "succeeded").map(describeAction),
          openQuestions,
          filesTouched: QueryLoop.dedupeTail(
            [...existingStructuredSummary.filesTouched, ...structuredSummary.filesTouched],
            12
          ),
          taskState: QueryLoop.dedupeTail(
            [...existingStructuredSummary.taskState, ...structuredSummary.taskState],
            12
          ),
          skillsUsed: QueryLoop.dedupeTail(
            [...existingStructuredSummary.skillsUsed, ...structuredSummary.skillsUsed],
            12
          ),
          skillConstraints: QueryLoop.dedupeHeadTail(
            [...existingStructuredSummary.skillConstraints, ...structuredSummary.skillConstraints],
            4,
            12
          ),
          skillResourcesLoaded: QueryLoop.dedupeTail(
            [...existingStructuredSummary.skillResourcesLoaded, ...structuredSummary.skillResourcesLoaded],
            12
          )
        }
        : { ...structuredSummary, openQuestions },
      createdAt: new Date().toISOString()
    };
    this.options.transcriptStore.writeCompaction(workspace.id, compaction);
    const summaryMessage = this.appendMessage(workspace, session.id, {
      role: "system",
      kind: "summary",
      contentText: "已为模型上下文 compact transcript。",
      contentJson: {
        upToSequenceNo: compaction.upToSequenceNo,
        summaryVersion: compaction.summaryVersion,
        structuredSummary: compaction.structuredSummary
      },
      breakParentChain: true,
      isSidechain: session.kind === "sidechain",
      taskId: session.taskId,
      promptId: session.latestPromptId ?? null
    });
    this.updateSession(workspace, session.id, {
      status: "retrying",
      lastMessageAt: summaryMessage.createdAt,
      compactedMessageCount: compaction.upToSequenceNo,
      messageCount: messages.length + 1
    });
    return null;
  }

  private async generateCompactionSummary(
    workspaceId: string,
    workspaceRoot: string,
    sessionId: string,
    sessionModelId: string | null,
    messagesToCompact: TranscriptMessageSnapshot[],
    structuredSummary: SessionCompactionSnapshot["structuredSummary"],
    existingCompaction: SessionCompactionSnapshot | null,
    sessionMemory: SessionMemorySnapshot | null,
    agentType: string,
    signal?: AbortSignal
  ): Promise<string> {
    const lastSequenceNo = messagesToCompact.at(-1)?.sequenceNo ?? 0;
    if (
      sessionMemory?.content &&
      sessionMemory.source !== "fallback" &&
      sessionMemory.upToSequenceNo >= lastSequenceNo
    ) {
      return [
        "Session memory 摘要：",
        sessionMemory.content
      ].join("\n\n");
    }
    const repaired = repairTranscriptForRuntime({
      sessionId: existingCompaction?.sessionId ?? messagesToCompact[0]?.sessionId ?? "session",
      messages: messagesToCompact
    });
    const normalized = normalizeTranscriptForModel(repaired.runtimeMessages, {
      issues: repaired.issues,
      collapseContext: true,
      includeImages: false
    });
    const budget = this.options.modelGateway.getContextBudget({
      modelId: sessionModelId,
      modelTier: "fast"
    });
    const summaryInputMessages = QueryLoop.trimMessagesForSummaryBudget(
      normalized.messages,
      Math.max(4_000, Math.floor(budget.contextWindowTokens * 0.75))
    );

    try {
      const manifestNotes = this.turnContextAssembler.getDurableMemoryManifestNotes(
        workspaceId,
        agentType
      );
      const generatedSummary = await this.options.modelGateway.generateText({
        workspaceRoot,
        sessionId,
        modelTarget: { modelId: sessionModelId, modelTier: "fast", disableThinking: true },
        messages: [
          ...manifestNotes.map((note) => ({ role: "system" as const, content: note })),
          ...buildCompactSummaryPrompt({
            messages: summaryInputMessages,
            structuredSummary,
            existingCompaction
          })
        ],
        maxOutputTokens: budget.compactSummaryMaxTokens,
        signal
      });
      if (generatedSummary?.trim()) {
        return generatedSummary.trim();
      }
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      this.options.logger.warn(
        { err: error, sessionId: existingCompaction?.sessionId ?? messagesToCompact[0]?.sessionId ?? null },
        "Compaction summarizer failed; falling back to local summary"
      );
    }

    return deriveFallbackCompactionSummary(messagesToCompact);
  }

  private async updateSessionMemory(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    messages: TranscriptMessageSnapshot[],
    force: boolean,
    agentType: string,
    signal?: AbortSignal
  ): Promise<SessionMemorySnapshot | null> {
    if (messages.length === 0) {
      return this.options.sessionMemoryStore.readMemory(workspace.id, session.id);
    }

    const latestSequenceNo = messages.at(-1)?.sequenceNo ?? 0;
    const existingMemory = this.options.sessionMemoryStore.readMemory(workspace.id, session.id);

    // 无论是否 force，若已有更新的 session memory（upToSequenceNo 更大），直接前置返回，
    // 既防止旧切点回退覆盖，也避免白白调用一次 LLM 后再丢弃结果。
    if (existingMemory && existingMemory.upToSequenceNo > latestSequenceNo) {
      return existingMemory;
    }

    if (!force) {
      if (existingMemory) {
        if (latestSequenceNo <= existingMemory.upToSequenceNo) {
          return existingMemory;
        }
        if (latestSequenceNo - existingMemory.upToSequenceNo < QueryLoop.SESSION_MEMORY_UPDATE_MIN_MESSAGES) {
          return existingMemory;
        }

        const incrementalMessages = messages.filter((m) => m.sequenceNo > existingMemory.upToSequenceNo);
        let incrementalToolCalls = 0;
        let estimatedTokens = 0;
        for (const msg of incrementalMessages) {
          if (msg.kind === "tool_use") {
            incrementalToolCalls += 1;
          }
          const text = getTranscriptMessageText(msg);
          if (text) {
            estimatedTokens += estimateTextTokens(text);
          }
        }
        const isHighMessageDelta = incrementalMessages.length >= QueryLoop.SESSION_MEMORY_UPDATE_MAX_MESSAGES;
        if (
          !isHighMessageDelta &&
          estimatedTokens < QueryLoop.SESSION_MEMORY_MIN_TOKEN_DELTA &&
          incrementalToolCalls < QueryLoop.SESSION_MEMORY_MIN_TOOL_CALLS
        ) {
          return existingMemory;
        }
      } else if (messages.length < QueryLoop.SESSION_MEMORY_UPDATE_MIN_MESSAGES) {
        return existingMemory;
      }
    }

    const inFlightKey = `${workspace.id}::${session.id}`;
    const running = this.sessionMemoryUpdateInFlight.get(inFlightKey);
    if (running) {
      if (!force) {
        return running;
      }
      await running.catch(() => {});
    }

    const updatePromise = (async () => {
      const repaired = repairTranscriptForRuntime({
        sessionId: session.id,
        messages
      });
      const normalized = normalizeTranscriptForModel(repaired.runtimeMessages, {
        issues: repaired.issues,
        includeImages: false
      });
      const budget = this.options.modelGateway.getContextBudget({
        modelId: session.modelId ?? null,
        modelTier: "fast"
      });
      const summaryInputMessages = QueryLoop.trimMessagesForSummaryBudget(
        normalized.messages,
        Math.max(4_000, Math.floor(budget.contextWindowTokens * 0.75))
      );

      let content: string | null = null;
      const projectMemoryManifest = this.options.memoryStore.readIndex(workspace.id, {
        scope: "project"
      });
      try {
        const manifestNotes = this.turnContextAssembler.getDurableMemoryManifestNotes(
          workspace.id,
          agentType
        );
        content = await this.options.modelGateway.generateText({
          workspaceRoot: workspace.rootPath,
          sessionId: session.id,
          purpose: "session_memory",
          modelTarget: { modelId: session.modelId ?? null, modelTier: "fast", disableThinking: true },
          messages: [
            ...manifestNotes.map((note) => ({ role: "system" as const, content: note })),
            ...buildSessionMemoryUpdatePrompt({
              session,
              existingMemory,
              projectMemoryManifest,
              messages: summaryInputMessages,
              upToSequenceNo: latestSequenceNo
            })
          ],
          maxOutputTokens: Math.min(4_096, budget.compactSummaryMaxTokens),
          signal
        });
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        this.options.logger.warn(
          { err: error, sessionId: session.id },
          "Session memory updater failed; falling back to local summary"
        );
      }

      const llmSummary = content?.trim() || null;
      const memoryContent =
        llmSummary ||
        deriveFallbackSessionMemory({
          session,
          messages,
          existingMemory
        });

      const currentStored = this.options.sessionMemoryStore.readMemory(workspace.id, session.id);
      // 无论是否 force，均禁止用更早切点（sequenceNo 更小）的局部摘要回退覆盖更新的 session memory
      if (currentStored && currentStored.upToSequenceNo > latestSequenceNo) {
        return currentStored;
      }

      return this.options.sessionMemoryStore.writeMemory(workspace.id, {
        sessionId: session.id,
        upToSequenceNo: latestSequenceNo,
        content: memoryContent,
        source: llmSummary ? "llm" : "fallback"
      });
    })();

    this.sessionMemoryUpdateInFlight.set(inFlightKey, updatePromise);
    try {
      return await updatePromise;
    } finally {
      if (this.sessionMemoryUpdateInFlight.get(inFlightKey) === updatePromise) {
        this.sessionMemoryUpdateInFlight.delete(inFlightKey);
      }
    }
  }

  private evaluateTurn(input: EvaluateTurnInput): QueryLoopTurnEvaluation {
    const trace = input.decision?.trace ?? null;
    const decisionOperations = this.buildTurnOperations(input);
    if (
      decisionOperations.some(
        (operation) =>
          operation.type === "tool_execution" || operation.type === "tool_recovery"
      )
    ) {
      return {
        transition: "continue_with_tool",
        operations: decisionOperations
      };
    }

    if (input.fallbackPlan) {
      return {
        transition: "continue_with_tool",
        operations: [
          {
            type: "tool_execution",
            execution: {
              plan: input.fallbackPlan,
              toolCallId: `fallback_${Date.now()}`,
              assistantText: null,
              thought: input.decision?.thought ?? null,
              trace
            }
          }
        ]
      };
    }

    const assistantText = this.buildAssistantResponseText(input);
    const finishReason = input.decision?.finishReason ?? null;
    if (!assistantText) {
      if ((input.emptyResponseRetryCount ?? 0) < 2) {
        return {
          transition: "retry_empty",
          trace
        };
      }
      return {
        transition: "await_user",
        assistantText:
          input.iterationNo > 1
            ? "I reached a state where I need more specific guidance to continue."
            : "I need a more specific instruction or a concrete command to continue.",
        trace
      };
    }

    if (finishReason === "length" && (input.lengthContinuationCount ?? 0) < 2) {
      return {
        transition: "continue_length",
        assistantText,
        thought: input.decision?.thought ?? null,
        thinkingBlocks: this.extractTranscriptThinkingBlocks(input.decision),
        trace
      };
    }

    const taskClosureRepair = this.buildTaskClosureRepairNote(input);
    if (taskClosureRepair) {
      if (input.taskClosureRepairCount < QueryLoop.TASK_CLOSURE_REPAIR_MAX_ATTEMPTS) {
        return {
          transition: "repair_task_closure",
          repairNote: taskClosureRepair,
          trace
        };
      }
      // 达到最大修复尝试次数后，不再丢弃模型已经生成的最终回复，而是记录警告并降级放行
      this.options.logger.warn(
        {
          sessionId: input.session.id,
          taskId: input.activeTask?.id ?? null,
          taskClosureRepairCount: input.taskClosureRepairCount
        },
        "Task closure repair limit reached; allowing assistant response through without discarding reply"
      );
    }

    const looksLikeCompletionReport =
      /(?:已完成|已修复|已更新|已创建|已解决|已提交|已保存|修改完成|修复完成|\b(?:done|completed|fixed|updated)\b)/iu.test(
        assistantText
      );
    const hasExplicitBlockerPhrase =
      /(?:^|[.!?\n]\s*)(?:i\s+)?(?:need a more specific|need more specific|cannot continue|can't continue|please provide|please clarify|could you clarify|which file|which path)/i.test(
        assistantText
      ) ||
      /(?:请提供|需要你提供|需要您提供|无法继续|请问你是|请问您|哪一个文件|哪个文件|哪一个目录|请补充)/u.test(
        assistantText
      );
    const hasPoliteConfirmationPhrase = /(?:请确认|请告知)/u.test(assistantText);
    const looksBlocked =
      assistantText.length <= 400 &&
      !/```/.test(assistantText) &&
      (hasExplicitBlockerPhrase || (hasPoliteConfirmationPhrase && !looksLikeCompletionReport));
    const thinkingBlocks = this.extractTranscriptThinkingBlocks(input.decision);
    const thought = input.decision?.thought ?? null;

    if (looksBlocked) {
      return {
        transition: "await_user",
        assistantText,
        thought,
        thinkingBlocks,
        trace
      };
    }

    return {
      transition: "respond_to_user",
      assistantText,
      thought,
      thinkingBlocks,
      trace
    };
  }

  private extractTranscriptThinkingBlocks(
    decision: EvaluateTurnInput["decision"]
  ): TranscriptThinkingContentBlock[] | undefined {
    if (!decision?.blocks) {
      return undefined;
    }

    const blocks: TranscriptThinkingContentBlock[] = [];
    for (const block of decision.blocks) {
      if (block.type !== "thinking") {
        continue;
      }
      if (!block.thinking && !block.signature && !block.redacted) {
        continue;
      }
      blocks.push({
        type: "thinking",
        thinking: block.thinking,
        ...(block.signature ? { signature: block.signature } : {}),
        ...(block.redacted ? { redacted: true, redactedData: block.redactedData ?? null } : {})
      });
    }

    return blocks.length > 0 ? blocks : undefined;
  }

  private buildTaskClosureRepairNote(input: EvaluateTurnInput): string | null {
    if (!this.isTaskClosurePending(input.activeTask, input.substantiveWorkVersion, input.lastTaskUpdateVersion)) {
      return null;
    }

    const task = input.activeTask;
    if (!task) {
      return null;
    }

    return [
      "# Task Closure Repair",
      `当前显式 task ${task.id}（${task.title}）仍然是 ${task.status}，但本轮已经发生了实质性工作。`,
      "- 在向用户回复之前，必须先使用 TaskUpdate，让 task 状态和真实进展对齐。",
      "- 如果任务已经完成，更新 status=completed，并填写 latest_summary 与 resolution。resolution 至少应包含 outcome；有实际证据时补 changed_files、verification、risks、requires_user_action。",
      "- 如果任务被阻塞或失败，更新 status=blocked/failed，并在 latest_summary 与 error_text 里写清原因；只要已经形成了明确结果，也可以一并写 resolution。",
      "- 如果任务仍在推进中，保持 status=running，并更新 latest_summary 和必要的 plan steps，让 task 反映本轮新进展。",
      "- 不要直接回复用户，也不要忽略这个修复要求。先把 task 更新到位，再决定下一步。"
    ].join("\n");
  }

  private buildTurnOperations(input: EvaluateTurnInput): QueryLoopTurnOperation[] {
    const decision = input.decision;
    if (!decision) {
      return [];
    }

    const thinkingBlocks = this.extractTranscriptThinkingBlocks(decision);
    let attachedThinkingBlocks = false;
    const consumeThinkingBlocks = (): TranscriptThinkingContentBlock[] | undefined => {
      if (attachedThinkingBlocks || !thinkingBlocks?.length) {
        return undefined;
      }
      attachedThinkingBlocks = true;
      return thinkingBlocks;
    };

    if (decision.blocks && decision.blocks.length > 0) {
      const operations: QueryLoopTurnOperation[] = [];
      const toolCallIdSeed = Date.now();

      for (const block of decision.blocks) {
        if (block.type === "text") {
          const text = block.text.trim();
          if (!text) {
            continue;
          }

          operations.push({
            type: "assistant_text",
            text,
            thought: decision.thought ?? null,
            thinkingBlocks: consumeThinkingBlocks(),
            trace: decision.trace
          });
          continue;
        }

        if (block.type === "thinking") {
          continue;
        }

        const plan =
          decision.plannedToolCalls?.find(
            (plannedToolCall) => plannedToolCall.toolCallIndex === block.toolCallIndex
          )?.plan ??
          decision.plans?.[block.toolCallIndex] ??
          (block.toolCallIndex === 0 ? decision.plan : null);
        if (!plan) {
          const recovery = decision.toolCallRecoveries?.find(
            (candidate) => candidate.toolCallIndex === block.toolCallIndex
          );
          if (recovery) {
            operations.push({
              type: "tool_recovery",
              recovery: {
                ...recovery,
                toolCallId: recovery.toolCallId ?? `toolcall_${toolCallIdSeed}_${block.toolCallIndex}`
              },
              thinkingBlocks: consumeThinkingBlocks(),
              trace: decision.trace
            });
          }
          continue;
        }

        const rewrittenPlan = this.rewriteToolPlanIfNeeded(plan, input);

        operations.push({
          type: "tool_execution",
          execution: {
            plan: rewrittenPlan,
            toolCallId:
              block.toolCallId ??
              decision.toolCalls?.[block.toolCallIndex]?.id ??
              (block.toolCallIndex === 0 ? decision.toolCallId : null) ??
              `toolcall_${toolCallIdSeed}_${block.toolCallIndex}`,
            assistantText: null,
            thought: decision.thought ?? null,
            thinkingBlocks: consumeThinkingBlocks(),
            trace: decision.trace
          }
        });
      }

      for (const recovery of decision.toolCallRecoveries ?? []) {
        if (operations.some(
          (operation) =>
            operation.type === "tool_recovery" &&
            operation.recovery.toolCallIndex === recovery.toolCallIndex
        )) {
          continue;
        }
        operations.push({
          type: "tool_recovery",
          recovery: {
            ...recovery,
            toolCallId: recovery.toolCallId ?? `toolcall_${toolCallIdSeed}_${recovery.toolCallIndex}`
          },
          thinkingBlocks: consumeThinkingBlocks(),
          trace: decision.trace
        });
      }

      return operations;
    }

    const plannedToolCalls =
      decision.plannedToolCalls && decision.plannedToolCalls.length > 0
        ? decision.plannedToolCalls
        : decision.plans && decision.plans.length > 0
          ? decision.plans.map((plan, index) => ({
            toolCallIndex: index,
            plan
          }))
          : decision.plan
            ? [{
              toolCallIndex: 0,
              plan: decision.plan
            }]
            : [];
    if (plannedToolCalls.length === 0) {
      return [];
    }

    const trimmedAssistantText = decision.assistantText?.trim() || null;
    const toolCalls = decision.toolCalls ?? [];
    const toolCallIdSeed = Date.now();

    const operations: QueryLoopTurnOperation[] = plannedToolCalls.map((plannedToolCall, index) => ({
      type: "tool_execution",
      execution: {
        plan: this.rewriteToolPlanIfNeeded(plannedToolCall.plan, input),
        toolCallId:
          toolCalls[plannedToolCall.toolCallIndex]?.id ??
          (plannedToolCall.toolCallIndex === 0 && decision.toolCallId ? decision.toolCallId : null) ??
          `toolcall_${toolCallIdSeed}_${plannedToolCall.toolCallIndex}`,
        assistantText: index === 0 ? trimmedAssistantText : null,
        thought: decision.thought ?? null,
        thinkingBlocks: index === 0 ? consumeThinkingBlocks() : undefined,
        trace: decision.trace
      }
    }));
    for (const recovery of decision.toolCallRecoveries ?? []) {
      operations.push({
        type: "tool_recovery",
        recovery: {
          ...recovery,
          toolCallId: recovery.toolCallId ?? `toolcall_${toolCallIdSeed}_${recovery.toolCallIndex}`
        },
        thinkingBlocks: consumeThinkingBlocks(),
        trace: decision.trace
      });
    }

    return operations;
  }

  private rewriteToolPlanIfNeeded(
    plan: ToolCallPlan,
    input: Pick<
      EvaluateTurnInput,
      "lastUserPrompt" | "workspaceRoot" | "accessPermission" | "iterationNo" | "visibleMessages" | "decision"
    >
  ): ToolCallPlan {
    // 快速短路：绝大多数工具并非 BrowserOpen，避免不必要的历史消息遍历开销
    if (plan.toolName !== "BrowserOpen") {
      return plan;
    }

    const url = typeof plan.input.url === "string" ? plan.input.url : null;
    if (!url) {
      return plan;
    }

    const hasAttemptedWebFetch = Boolean(
      input.visibleMessages?.some((message) => {
        if (Array.isArray(message.content)) {
          if (
            message.content.some(
              (block) =>
                (block?.type === "tool_use" && (block as any)?.name === "WebFetch") ||
                (block?.type === "tool_result" && (block as any)?.tool_name === "WebFetch")
            )
          ) {
            return true;
          }
        }
        const meta = (message.metadata ?? message.contentJson) as Record<string, unknown> | null | undefined;
        if (meta?.toolName === "WebFetch") {
          return true;
        }
        if (Array.isArray(meta?.toolCalls)) {
          return (meta.toolCalls as any[]).some((tc) => tc?.function?.name === "WebFetch");
        }
        return false;
      })
    );

    const assistantText = this.buildAssistantResponseText(input as EvaluateTurnInput);

    const hasOtherBrowserToolsPlanned = Boolean(
      input.decision?.plannedToolCalls?.some(
        (call) =>
          call.plan.toolName === "BrowserInspect" ||
          call.plan.toolName === "BrowserAction" ||
          call.plan.toolName === "BrowserScreenshot"
      ) ||
      input.decision?.blocks?.some(
        (block) =>
          block.type === "tool_call" &&
          (block.toolName === "BrowserInspect" ||
            block.toolName === "BrowserAction" ||
            block.toolName === "BrowserScreenshot")
      )
    );

    if (
      !shouldRewriteBrowserOpenToWebFetch(plan, input.lastUserPrompt, {
        iterationNo: input.iterationNo,
        hasAttemptedWebFetch,
        assistantText,
        hasOtherBrowserToolsPlanned
      })
    ) {
      return plan;
    }

    return createToolPlanFromInput(
      "WebFetch",
      {
        url,
        extraction_mode: inferWebFetchExtractionMode(url, input.lastUserPrompt)
      },
      {
        workspaceRoot: input.workspaceRoot,
        accessPermission: input.accessPermission
      }
    );
  }

  private buildAssistantResponseText(input: EvaluateTurnInput): string {
    const decision = input.decision;
    if (!decision) {
      return "";
    }

    const blockText = (decision.blocks ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text.trim())
      .filter(Boolean)
      .join("\n\n");

    return blockText || decision.assistantText?.trim() || "";
  }

  private async executeTurnOperations(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    operations: QueryLoopTurnOperation[],
    promptId: string | null,
    signal?: AbortSignal
  ): Promise<{
    outcome: "success" | "requires_action" | "error";
    executedToolNames: Array<QueryLoopToolExecution["plan"]["toolName"]>;
    failedToolSignature: string | null;
    failedToolTarget: string | null;
    hadSuccessfulExecution: boolean;
  }> {
    const pendingExecutions: QueryLoopToolExecution[] = [];
    const pendingRecoveries: Array<{
      recovery: Extract<QueryLoopTurnOperation, { type: "tool_recovery" }>["recovery"];
      recoveredToolCallId: string;
    }> = [];
    const committedToolCallIds = new Set<string>();
    let blockedReason: "requires_action" | "error" | null = null;
    let recoveredFailureSignature: string | null = null;
    let recoveredFailureTarget: string | null = null;
    let hadSuccessfulExecution = false;
    let lastErrorSignature: string | null = null;
    let lastErrorTarget: string | null = null;
    const executedToolNames: Array<QueryLoopToolExecution["plan"]["toolName"]> = [];

    // 阶段 1：按模型原始 blocks 顺序落盘所有 assistant 侧消息（assistant_text 与全部 tool_use），
    // 将 tool_recovery 的 error(tool_result) 延迟到阶段 2 统一落盘，既保留原始 block 展示顺序，
    // 又杜绝混合 recovery/execution 导致的 tool_result 提前插入破坏配对 400 错误。
    for (const operation of operations) {
      if (operation.type === "assistant_text") {
        const message = this.appendMessage(workspace, session.id, {
          role: "assistant",
          kind: "text",
          thought: operation.thought ?? null,
          content: operation.thinkingBlocks?.length
            ? [...operation.thinkingBlocks, { type: "text", text: operation.text }]
            : undefined,
          contentText: operation.text,
          metadata: {
            modelId: operation.trace?.request.modelId ?? session.modelId ?? null,
            model: operation.trace?.request.model ?? null,
            thinkingEffort:
              operation.trace?.request.thinkingEffort ?? session.thinkingEffort ?? null,
            ...(operation.trace ? { trace: operation.trace } : {})
          },
          contentJson: operation.trace ? { trace: operation.trace } : undefined,
          isSidechain: session.kind === "sidechain",
          taskId: session.taskId,
          promptId
        });
        this.updateSession(workspace, session.id, {
          status: "retrying",
          lastMessageAt: message.createdAt,
          messageCount: message.sequenceNo
        });
        continue;
      }

      if (operation.type === "tool_recovery") {
        const { recoveredToolCallId } = this.toolPipeline.appendRecoveredToolUse(workspace, session, {
          recovery: operation.recovery,
          thinkingBlocks: operation.thinkingBlocks,
          trace: operation.trace,
          promptId
        });
        pendingRecoveries.push({
          recovery: operation.recovery,
          recoveredToolCallId
        });
        blockedReason = "error";
        recoveredFailureSignature =
          recoveredFailureSignature ??
          `${operation.recovery.toolName}:${operation.recovery.errorCode}:${operation.recovery.argumentsJson}`;
        recoveredFailureTarget =
          recoveredFailureTarget ?? `${operation.recovery.toolName}::${operation.recovery.errorCode}`;
        continue;
      }

      this.toolPipeline.appendToolUse(workspace, session, operation.execution, promptId);
      pendingExecutions.push(operation.execution);
    }

    // 阶段 2：若本轮存在 tool_recovery，先写入所有 recovery error 结果；
    // 跳过有副作用的非只读工具，但允许同轮独立的只读并发安全工具继续执行，避免白白浪费一整轮往返。
    if (pendingRecoveries.length > 0) {
      for (const item of pendingRecoveries) {
        this.toolPipeline.recordRecoveredToolCallError(workspace, session, {
          recovery: item.recovery,
          recoveredToolCallId: item.recoveredToolCallId,
          promptId
        });
      }
      const readOnlyExecutions: QueryLoopToolExecution[] = [];
      for (const execution of pendingExecutions) {
        if (isConcurrentReadOnlyTool(execution.plan.toolName)) {
          readOnlyExecutions.push(execution);
        } else {
          this.toolPipeline.skipPreparedExecution(
            workspace,
            session,
            execution,
            promptId,
            "error",
            { appendToolUse: false }
          );
          committedToolCallIds.add(execution.toolCallId);
        }
      }
      if (readOnlyExecutions.length === 0) {
        return {
          outcome: "error",
          executedToolNames,
          failedToolSignature: recoveredFailureSignature,
          failedToolTarget: recoveredFailureTarget,
          hadSuccessfulExecution
        };
      }
      pendingExecutions.length = 0;
      pendingExecutions.push(...readOnlyExecutions);
    }

    try {
      for (let index = 0; index < pendingExecutions.length;) {
        const execution = pendingExecutions[index];
        if (!execution) {
          break;
        }

        const batch = this.collectConcurrentReadOnlyBatch(pendingExecutions, index);
        if (batch.length > 1) {
          executedToolNames.push(...batch.map((item) => item.plan.toolName));
          const rawResults = await QueryLoop.runWithConcurrencyLimit(
            batch,
            QueryLoop.MAX_CONCURRENT_READ_ONLY_TOOLS,
            (item) =>
              this.toolPipeline.runPreparedExecution(
                workspace,
                session,
                item,
                promptId,
                signal
              )
          );
          const budgetedResults = this.toolPipeline.applyTurnAggregateBudget(
            workspace,
            session,
            rawResults
          );

          let batchRequiresAction = false;
          let batchHadSuccess = false;
          for (let offset = 0; offset < budgetedResults.length; offset += 1) {
            const prepared = budgetedResults[offset]!;
            const outcome = this.toolPipeline.commitPreparedExecutionResult(
              workspace,
              session,
              promptId,
              prepared
            );
            committedToolCallIds.add(prepared.execution.toolCallId);
            if (outcome === "success") {
              hadSuccessfulExecution = true;
              batchHadSuccess = true;
            } else if (outcome === "requires_action") {
              batchRequiresAction = true;
            } else if (outcome === "error") {
              lastErrorSignature = `${prepared.execution.plan.toolName}:${prepared.execution.plan.inputJson}`;
              lastErrorTarget = QueryLoop.buildNormalizedToolFailureTarget(prepared.execution);
            }
          }

          if (batchRequiresAction) {
            // 确保会话状态收敛为 requires_action，避免被同批次晚提交的成功工具覆盖回 retrying
            this.updateSession(workspace, session.id, { status: "requires_action" });
            for (const skippedExecution of pendingExecutions.slice(index + batch.length)) {
              this.toolPipeline.skipPreparedExecution(
                workspace,
                session,
                skippedExecution,
                promptId,
                "requires_action",
                { appendToolUse: false }
              );
              committedToolCallIds.add(skippedExecution.toolCallId);
            }
            return {
              outcome: "requires_action",
              executedToolNames,
              failedToolSignature: null,
              failedToolTarget: null,
              hadSuccessfulExecution
            };
          }

          // 只读批次中的个别失败（如某个文件不存在）不阻断后续独立只读批次，
          // 仅当下一批是有副作用的写操作且当前只读批次全部失败时才短路跳过。
          const nextExecution = pendingExecutions[index + batch.length];
          if (
            lastErrorSignature &&
            !batchHadSuccess &&
            nextExecution &&
            !isConcurrentReadOnlyTool(nextExecution.plan.toolName)
          ) {
            for (const skippedExecution of pendingExecutions.slice(index + batch.length)) {
              this.toolPipeline.skipPreparedExecution(
                workspace,
                session,
                skippedExecution,
                promptId,
                "error",
                { appendToolUse: false }
              );
              committedToolCallIds.add(skippedExecution.toolCallId);
            }
            return {
              outcome: "error",
              executedToolNames,
              failedToolSignature: lastErrorSignature,
              failedToolTarget: lastErrorTarget,
              hadSuccessfulExecution
            };
          }

          index += batch.length;
          continue;
        }

        executedToolNames.push(execution.plan.toolName);
        const prepared = await this.toolPipeline.runPreparedExecution(
          workspace,
          session,
          execution,
          promptId,
          signal
        );
        const outcome = this.toolPipeline.commitPreparedExecutionResult(
          workspace,
          session,
          promptId,
          prepared
        );
        committedToolCallIds.add(execution.toolCallId);

        if (outcome === "requires_action") {
          for (const skippedExecution of pendingExecutions.slice(index + 1)) {
            this.toolPipeline.skipPreparedExecution(
              workspace,
              session,
              skippedExecution,
              promptId,
              "requires_action",
              { appendToolUse: false }
            );
            committedToolCallIds.add(skippedExecution.toolCallId);
          }
          return {
            outcome: "requires_action",
            executedToolNames,
            failedToolSignature: null,
            failedToolTarget: null,
            hadSuccessfulExecution
          };
        }

        if (outcome === "error") {
          lastErrorSignature = `${execution.plan.toolName}:${execution.plan.inputJson}`;
          lastErrorTarget = QueryLoop.buildNormalizedToolFailureTarget(execution);
          const isReadOnly = isConcurrentReadOnlyTool(execution.plan.toolName);
          const nextExecution = pendingExecutions[index + 1];
          // 非只读（有副作用）工具出错，或只读工具出错后紧跟有副作用工具时，短路跳过后续未执行工具
          if (!isReadOnly || (nextExecution && !isConcurrentReadOnlyTool(nextExecution.plan.toolName))) {
            for (const skippedExecution of pendingExecutions.slice(index + 1)) {
              this.toolPipeline.skipPreparedExecution(
                workspace,
                session,
                skippedExecution,
                promptId,
                "error",
                { appendToolUse: false }
              );
              committedToolCallIds.add(skippedExecution.toolCallId);
            }
            return {
              outcome: "error",
              executedToolNames,
              failedToolSignature: lastErrorSignature,
              failedToolTarget: lastErrorTarget,
              hadSuccessfulExecution
            };
          }
          index += 1;
          continue;
        }

        hadSuccessfulExecution = true;
        index += 1;
      }
    } catch (error) {
      // 无论是用户取消还是中途异常，均为已落盘 tool_use 但未提交 tool_result 的调用补写闭合结果，防止悬空 tool_use
      for (const pending of pendingExecutions) {
        if (!committedToolCallIds.has(pending.toolCallId)) {
          if (signal?.aborted) {
            this.toolPipeline.recordCancelledExecution(
              workspace,
              session,
              pending,
              promptId
            );
          } else {
            this.toolPipeline.skipPreparedExecution(
              workspace,
              session,
              pending,
              promptId,
              "error",
              { appendToolUse: false }
            );
          }
          committedToolCallIds.add(pending.toolCallId);
        }
      }
      throw error;
    }

    if (blockedReason) {
      return {
        outcome: blockedReason,
        executedToolNames,
        failedToolSignature: recoveredFailureSignature,
        failedToolTarget: recoveredFailureTarget,
        hadSuccessfulExecution
      };
    }

    if (lastErrorSignature) {
      return {
        outcome: "error",
        executedToolNames,
        failedToolSignature: lastErrorSignature,
        failedToolTarget: lastErrorTarget,
        hadSuccessfulExecution
      };
    }

    return {
      outcome: "success",
      executedToolNames,
      failedToolSignature: null,
      failedToolTarget: null,
      hadSuccessfulExecution
    };
  }

  private isConcurrentSafeExecution(execution: QueryLoopToolExecution): boolean {
    if (isConcurrentReadOnlyTool(execution.plan.toolName)) {
      return true;
    }
    if (execution.plan.toolName === "Subagent") {
      const input = execution.plan.input;
      if (input.execution_mode === "background") {
        return true;
      }
      const agentType = typeof input.agent_type === "string" ? input.agent_type : "general-purpose";
      return Boolean(getAgentDefinition(agentType).readOnly);
    }
    return false;
  }

  private collectConcurrentReadOnlyBatch(
    executions: QueryLoopToolExecution[],
    startIndex: number
  ): QueryLoopToolExecution[] {
    const firstExecution = executions[startIndex];
    if (!firstExecution || !this.isConcurrentSafeExecution(firstExecution)) {
      return firstExecution ? [firstExecution] : [];
    }

    const batch: QueryLoopToolExecution[] = [];
    for (let index = startIndex; index < executions.length; index += 1) {
      const execution = executions[index];
      if (!execution || !this.isConcurrentSafeExecution(execution)) {
        break;
      }
      batch.push(execution);
    }

    return batch;
  }

  private getActiveTaskForTurn(
    workspaceRoot: string,
    session: SessionSnapshot
  ): TaskSnapshot | null {
    if (session.taskId) {
      const linkedTask = this.options.taskStore.getTask(workspaceRoot, session.taskId);
      if (linkedTask) {
        return linkedTask;
      }
    }

    const candidateTasks = this.options.taskStore
      .listTasks(workspaceRoot)
      .filter(
        (task) =>
          task.sessionId === session.id &&
          task.kind === "user_request" &&
          task.status !== "completed"
      )
      .sort((left, right) => {
        const statusOrder = (status: TaskSnapshot["status"]): number => {
          switch (status) {
            case "running":
              return 0;
            case "pending":
              return 1;
            case "failed":
              return 2;
            case "blocked":
              return 3;
            case "completed":
              return 4;
            default:
              return 5;
          }
        };
        const statusDelta = statusOrder(left.status) - statusOrder(right.status);
        if (statusDelta !== 0) {
          return statusDelta;
        }
        return right.updatedAt.localeCompare(left.updatedAt);
      });

    return candidateTasks[0] ?? null;
  }

  private isSubstantiveToolName(_toolName: QueryLoopToolExecution["plan"]["toolName"]): boolean {
    return true;
  }

  private isTaskClosurePending(
    _task: TaskSnapshot | null,
    _substantiveWorkVersion: number,
    _lastTaskUpdateVersion: number
  ): boolean {
    // 显式 Task* 工具已移除，不再因未调用 TaskUpdate 而阻塞最终回复
    return false;
  }

  private getSessionAgentDefinition(
    rootPath: string,
    session: SessionSnapshot
  ): AgentDefinition | null {
    if (session.kind !== "sidechain") {
      return null;
    }
    const agentType = session.parentSessionId
      ? this.options.subagentStore.readMetadata(rootPath, session.parentSessionId, session.id)?.agentType
      : null;
    return getAgentDefinition(agentType);
  }

  private getSessionAgentType(
    rootPath: string,
    session: SessionSnapshot,
    agentDefinition?: AgentDefinition | null
  ): string {
    if (session.kind !== "sidechain") {
      return "primary";
    }

    return agentDefinition?.agentType ?? this.getSessionAgentDefinition(rootPath, session)?.agentType ?? "general-purpose";
  }

  private getVisibleTranscript(
    rootPath: string,
    sessionId: string,
    compaction: SessionCompactionSnapshot | null
  ): TranscriptMessageSnapshot[] {
    return compaction
      ? this.options.transcriptStore.listMessagesAfterSequence(rootPath, sessionId, compaction.upToSequenceNo)
      : this.options.transcriptStore.listMessages(rootPath, sessionId);
  }

  private getRequiredSession(rootPath: string, sessionId: string): SessionSnapshot {
    const session = this.options.sessionStore.getSession(rootPath, sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    return session;
  }

  private appendMessage(
    workspace: WorkspaceSnapshot,
    sessionId: string,
    input: {
      role: TranscriptMessageSnapshot["role"];
      kind: TranscriptMessageSnapshot["kind"];
      content?: TranscriptMessageSnapshot["content"];
      metadata?: Record<string, unknown>;
      contentText?: string;
      thought?: string | null;
      contentJson?: Record<string, unknown>;
      breakParentChain?: boolean;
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

  private updateSession(
    workspace: WorkspaceSnapshot,
    sessionId: string,
    update: {
      status?: SessionSnapshot["status"];
      lastMessageAt?: string | null;
      title?: string;
      messageCount?: number;
      compactedMessageCount?: number;
      latestToolCallId?: string | null;
      latestToolName?: SessionSnapshot["latestToolName"];
      contextUsage?: SessionSnapshot["contextUsage"];
    }
  ): SessionSnapshot {
    const nextSession = this.options.sessionStore.updateSession(workspace.id, sessionId, update);
    this.options.onSessionUpdated(workspace.id, nextSession);
    return nextSession;
  }

  private finishSessionIfCancelled(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    promptId: string | null
  ): boolean {
    if (!this.options.sessionStore.getSession(workspace.id, session.id)) {
      this.options.consumeCancellationRequest(session.id);
      return true;
    }
    const cancellationReason = this.options.consumeCancellationRequest(session.id);
    if (!cancellationReason) {
      return false;
    }

    const cancelledMessage = this.appendMessage(workspace, session.id, {
      role: "assistant",
      kind: "status",
      contentText: cancellationReason,
      isSidechain: session.kind === "sidechain",
      taskId: session.taskId,
      promptId
    });
    this.finishSession(workspace, session, cancelledMessage.createdAt, "idle");
    return true;
  }

  private finishSession(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    lastMessageAt: string,
    status: SessionSnapshot["status"]
  ): void {
    const finalMessages = this.options.transcriptStore.listMessages(workspace.id, session.id);
    const updatedSession = this.updateSession(workspace, session.id, {
      status,
      lastMessageAt,
      messageCount: finalMessages.length
    });

    void this.options.hookRegistry?.runSessionEnd({
      workspace,
      session: updatedSession,
      status
    });
    const agentType = this.getSessionAgentType(workspace.id, updatedSession);
    const sessionMemoryUpdate = this.updateSessionMemory(
      workspace,
      updatedSession,
      finalMessages,
      false,
      agentType
    ).catch((error) => {
      this.options.logger.warn(
        { err: error, sessionId: updatedSession.id },
        "Session memory background update failed"
      );
    });
    // 长期记忆更新改为当前会话内联完成（In-Band MemoryWrite / MemoryDelete），
    // 会话结束后不再 spawn 后台 memory-extractor 子会话，仅做极低频目录健康度整理。
    void sessionMemoryUpdate
      .then(() => this.options.autoDreamPipeline.runForSession({
        workspace,
        session: updatedSession,
        agentType
      }))
      .catch((error) => {
        this.options.logger.warn(
          { err: error, sessionId: updatedSession.id },
          "Low-frequency memory hygiene background update failed"
        );
      });
  }
}
