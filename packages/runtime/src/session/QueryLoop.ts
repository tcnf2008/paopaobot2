import fs from "node:fs";
import path from "node:path";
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
  SkillLoadLevel,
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
  buildQueryTurnPrompt,
  deriveStructuredCompaction,
  getQueryProtocolMessageText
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
import { MemoryStore, scoreMemory } from "../persistence/MemoryStore.ts";
import { MemoryExtractionPipeline } from "../memory/MemoryExtractionPipeline.ts";
import type { MemoryConsolidationPipeline } from "../memory/MemoryConsolidationPipeline.ts";
import type { AutoDreamPipeline } from "../memory/AutoDreamPipeline.ts";
import type { MemoryLocation, MemoryTopic } from "../memory/types.ts";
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
  memoryExtractionPipeline: MemoryExtractionPipeline;
  taskStore: TaskStore;
  artifactStore: ArtifactStore;
  subagentStore: SubagentStore;
  logger: Logger;
  getAppSettings: () => AppSettings;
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

  static readonly MAX_COMPACTED_SUMMARY_TOKENS = 2_000;

  static enforceCompactionSummaryTokenLimit(
    summaryText: string,
    maxTokens: number = QueryLoop.MAX_COMPACTED_SUMMARY_TOKENS
  ): string {
    const trimmed = summaryText.trim();
    const tokens = estimateTextTokens(trimmed);
    if (tokens <= maxTokens) {
      return trimmed;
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
    existingCompaction: SessionCompactionSnapshot | null
  ): string {
    let finalSummary = newSummary.trim();
    if (existingCompaction) {
      const prevSummary = existingCompaction.summaryText.trim();
      const isFallbackSummary =
        finalSummary.startsWith("更早的 transcript 摘要：") ||
        finalSummary.startsWith("Session memory 摘要：");

      // 如果属于 fallback 摘要且当前摘要并未包含旧摘要内容，才进行前置拼接，防止多轮降级重复累赘堆叠
      if (isFallbackSummary) {
        if (!finalSummary.includes(prevSummary)) {
          finalSummary = `${prevSummary}\n\n${finalSummary}`;
        }
      }
    }
    return QueryLoop.enforceCompactionSummaryTokenLimit(finalSummary);
  }

  private static readonly MODEL_RETRY_DELAYS_MS = [3_000, 4_000, 5_000, 6_000, 10_000] as const;

  private static readonly SESSION_MEMORY_UPDATE_MIN_MESSAGES = 8;

  private static readonly SESSION_MEMORY_UPDATE_MAX_MESSAGES = 16;

  private static readonly SESSION_MEMORY_MIN_TOKEN_DELTA = 3_000;

  private static readonly SESSION_MEMORY_MIN_TOOL_CALLS = 3;

  private readonly sessionMemoryUpdateInFlight = new Map<string, Promise<SessionMemorySnapshot | null>>();

  private static readonly TASK_CLOSURE_REPAIR_MAX_ATTEMPTS = 2;

  private static readonly REACTIVE_COMPACTION_MAX_ATTEMPTS = 2;

  private static readonly REACTIVE_COMPACTION_RETAIN_CANDIDATES = [6, 4, 2] as const;

  private static readonly DOOM_LOOP_WARN_THRESHOLD = 3;

  private static readonly DOOM_LOOP_ABORT_THRESHOLD = 5;

  private readonly toolPipeline: ToolExecutionPipeline;

  private readonly customInstructionsManager: CustomInstructionsManager;

  constructor(private readonly options: QueryLoopOptions) {
    this.customInstructionsManager =
      options.customInstructionsManager ?? new CustomInstructionsManager();
    this.toolPipeline = new ToolExecutionPipeline({
      logger: options.logger.child({ component: "tool-pipeline" }),
      getAppSettings: options.getAppSettings,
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
    let lastObservedInputTokens: number | null = null;
    let lastFailedToolSignature: string | null = null;
    let consecutiveSameToolFailureCount = 0;
    let doomLoopGuardNotes: string[] = [];
    let substantiveWorkVersion = 0;
    let lastTaskUpdateVersion = 0;
    let taskClosureRepairCount = 0;
    let taskClosureRepairNotes: string[] = [];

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
        const repairedMessages = this.toolPipeline.repairTranscript(input.workspace, input.sessionId);
        if (repairedMessages.appendedMessages.length > 0) {
          this.updateSession(input.workspace, session.id, {
            status: "retrying",
            lastMessageAt: repairedMessages.appendedMessages.at(-1)?.createdAt ?? session.lastMessageAt,
            messageCount:
              repairedMessages.appendedMessages.at(-1)?.sequenceNo ??
              this.options.transcriptStore.listMessages(input.workspace.id, input.sessionId).length
          });
        }

        const compaction = this.options.transcriptStore.readCompaction(
          input.workspace.id,
          input.sessionId
        );
        const messages = this.options.transcriptStore.listMessages(
          input.workspace.id,
          input.sessionId
        );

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
            observedInputTokens: lastObservedInputTokens
          }
        );
        if (!reusedView) {
          lastObservedInputTokens = null;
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
          normalizedTranscript = normalizeTranscriptForModel(visibleRepair.runtimeMessages, {
            issues: visibleRepair.issues,
            collapseContext: true,
            collapseThresholdToolCalls: QueryLoop.COLLAPSE_THRESHOLD_TOOL_CALLS
          });
        }

        this.updateSession(input.workspace, refreshedSession.id, {
          status: input.resumeReason === "workspace_reopen" && iteration === 1 ? "resuming" : "querying_model"
        });

        const activeTask = this.getActiveTaskForTurn(input.workspace.id, refreshedSession);
        if (!this.isTaskClosurePending(activeTask, substantiveWorkVersion, lastTaskUpdateVersion)) {
          taskClosureRepairCount = 0;
          taskClosureRepairNotes = [];
        }
        const browserSession = this.options.getBrowserSession(
          input.workspace.id,
          input.workspace.id,
          refreshedSession.id
        );
        const activeFilePaths = this.extractActiveFilePaths(visibleMessages, refreshedCompaction);
        const activeSkills = this.options.listActiveSkills(input.workspace.rootPath, refreshedSession.id);
        const matchedConditionalSkills = this.activateConditionalSkillsForTurn(
          input.workspace,
          refreshedSession,
          activeFilePaths,
          activeSkills
        );
        const activeSkillsAfterConditionalActivation = this.options.listActiveSkills(
          input.workspace.rootPath,
          refreshedSession.id
        );
        const initialSkillSelection = this.selectSkillsForTurn(
          input.workspace,
          refreshedSession,
          activeTask,
          input.initialUserPrompt,
          activeFilePaths,
          activeSkillsAfterConditionalActivation,
          matchedConditionalSkills.map((skill) => skill.id)
        );
        for (const candidate of initialSkillSelection.candidates.filter((candidate) =>
          initialSkillSelection.autoActivatedSkillIds.includes(candidate.skillId)
        )) {
          this.options.activateSkill({
            rootPath: input.workspace.rootPath,
            workspaceId: input.workspace.id,
            sessionId: refreshedSession.id,
            skillId: candidate.skillId,
            triggerMode: "auto",
            selectionReasons: candidate.reasons
          });
        }
        const updatedActiveSkills = this.options.listActiveSkills(input.workspace.rootPath, refreshedSession.id);
        const skillSelection = this.selectSkillsForTurn(
          input.workspace,
          refreshedSession,
          activeTask,
          input.initialUserPrompt,
          activeFilePaths,
          updatedActiveSkills,
          matchedConditionalSkills.map((skill) => skill.id)
        );
        const finalizedActiveSkills = this.syncActiveSkillLoadLevelsForTurn(
          input.workspace,
          refreshedSession,
          skillSelection.candidates,
          updatedActiveSkills
        );
        const agentDefinition = this.getSessionAgentDefinition(
          input.workspace.id,
          refreshedSession
        );
        const agentType = this.getSessionAgentType(
          input.workspace.id,
          refreshedSession,
          agentDefinition
        );
        const manifestNotes = this.getDurableMemoryManifestNotes(
          input.workspace.id,
          agentType
        );
        const effectiveMemoryQuery = this.resolveEffectiveMemoryQuery(
          normalizedTranscript.messages,
          input.initialUserPrompt
        );
        const relevantMemories = this.getRelevantDurableMemories(
          input.workspace.id,
          effectiveMemoryQuery,
          agentType
        );
        const appSettings = this.options.getAppSettings();
        const customInstructions = this.customInstructionsManager.loadInstructions();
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
        const prompt = buildQueryTurnPrompt({
          workspaceRoot: input.workspace.rootPath,
          workspaceFolders: input.workspace.folders,
          accessPermission: appSettings.accessPermission,
          sessionDataDir: sessionWorkingDirectories.sessionDataDir,
          sessionOutputDir: sessionWorkingDirectories.sessionOutputDir,
          sessionScratchDir: sessionWorkingDirectories.sessionScratchDir,
          iterationNo: iteration,
          session: refreshedSession,
          activeTask,
          transcriptMessages: normalizedTranscript.messages,
          compaction: refreshedCompaction,
          agentDefinition,
          customInstructions,
          contextNotes: [
            ...this.buildContextNotes(
              refreshedSession,
              activeTask,
              normalizedTranscript,
              visibleRepair.hadTrailingUserMessage,
              manifestNotes,
              relevantMemories,
              this.buildSkillDiscoveryDigest(
                input.workspace.rootPath,
                skillSelection.candidates,
                finalizedActiveSkills
              ),
              this.buildActiveSkillContentNotes(input.workspace.rootPath, finalizedActiveSkills),
              finalizedActiveSkills,
              browserSession
            ),
            ...taskClosureRepairNotes,
            ...doomLoopGuardNotes
          ]
        });
        const modelTarget: ModelInvocationTarget = {
          modelId: refreshedSession.modelId ?? null,
          thinkingEffort: refreshedSession.thinkingEffort ?? null
        };
        const contextBudget = this.options.modelGateway.getContextBudget(modelTarget);
        const contextUsage = estimateQueryTurnContextUsage({
          messages: prompt.queryMessages,
          toolDefinitionsJson: prompt.toolDefinitionsJson,
          contextBudget
        });
        // 全量预算水位检查：将 systemPrompt、toolDefinitionsJson、contextNotes（Skills/Memories）
        // 与 compactionPrelude 一并纳入触发判定，避免仅按对话历史估算而漏算固定/动态开销。
        if (
          !didFullBudgetCompactThisTurn &&
          reusedView !== null &&
          contextUsage.usedTokens > contextBudget.compactionTriggerTokens
        ) {
          const fullBudgetCompactResult = await this.compactTranscriptIfNeeded(
            input.workspace,
            refreshedSession,
            messages,
            refreshedCompaction,
            input.signal,
            {
              forceCompact: true,
              retainCandidates: [
                QueryLoop.COMPACTION_RETAIN_RECENT,
                ...QueryLoop.REACTIVE_COMPACTION_RETAIN_CANDIDATES
              ]
            }
          );
          if (fullBudgetCompactResult === null) {
            didFullBudgetCompactThisTurn = true;
            lastObservedInputTokens = null;
            iteration -= 1;
            continue;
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
          const observedInput = decision?.usage?.inputTokens;
          if (typeof observedInput === "number" && Number.isFinite(observedInput) && observedInput > 0) {
            lastObservedInputTokens = observedInput;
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
            if (!this.finishSessionIfCancelled(input.workspace, refreshedSession, input.promptId)) {
              throw error;
            }
            return;
          }

          const classified = classifyModelError(error);
          if (
            classified.isContextOverflow &&
            reactiveCompactionCount < QueryLoop.REACTIVE_COMPACTION_MAX_ATTEMPTS
          ) {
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
                retainCandidates: QueryLoop.REACTIVE_COMPACTION_RETAIN_CANDIDATES
              }
            );
            if (reactiveResult === null) {
              reactiveCompactionCount += 1;
              lastObservedInputTokens = null;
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
          visibleMessages
        });

        if (evaluation.transition === "continue_with_tool") {
          const toolExecutionResult = await this.executeTurnOperations(
            input.workspace,
            refreshedSession,
            evaluation.operations,
            input.promptId,
            input.signal
          );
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
          if (toolExecutionResult.outcome === "requires_action") {
            return;
          }
          if (
            toolExecutionResult.outcome === "success" ||
            toolExecutionResult.hadSuccessfulExecution
          ) {
            lastFailedToolSignature = null;
            consecutiveSameToolFailureCount = 0;
            doomLoopGuardNotes = [];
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

            if (consecutiveSameToolFailureCount >= QueryLoop.DOOM_LOOP_ABORT_THRESHOLD) {
              const abortedMessage = this.appendMessage(input.workspace, input.sessionId, {
                role: "assistant",
                kind: "error",
                contentText:
                  `Stopped after repeating the same failing tool call ${consecutiveSameToolFailureCount} times consecutively.`,
                isSidechain: refreshedSession.kind === "sidechain",
                taskId: refreshedSession.taskId,
                promptId: input.promptId
              });
              this.finishSession(input.workspace, refreshedSession, abortedMessage.createdAt, "error");
              return;
            }

            if (consecutiveSameToolFailureCount >= QueryLoop.DOOM_LOOP_WARN_THRESHOLD) {
              doomLoopGuardNotes = [
                [
                  "# Repeated Tool Failure Guard",
                  `你已经连续 ${consecutiveSameToolFailureCount} 次以完全相同的参数调用同一工具并持续失败。`,
                  "- 禁止再次重复完全相同的失败调用。",
                  "- 请先重新检查报错信息、重新读取目标文件或更换排查/执行方案；如果确实受阻，请向用户说明原因。"
                ].join("\n")
              ];
            }
          }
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
      if (input.signal?.aborted) {
        const session = this.options.sessionStore.getSession(input.workspace.id, input.sessionId);
        if (session && this.finishSessionIfCancelled(input.workspace, session, input.promptId)) {
          return;
        }
      }
      this.options.logger.error({ err: error, sessionId: input.sessionId }, "Query loop failed");
      const session = this.options.sessionStore.getSession(input.workspace.id, input.sessionId);
      const failureMessage = this.appendMessage(input.workspace, input.sessionId, {
        role: "assistant",
        kind: "error",
        contentText: QueryLoop.formatErrorForUser(error),
        isSidechain: session?.kind === "sidechain",
        taskId: session?.taskId ?? null,
        promptId: input.promptId
      });
      if (session) {
        this.finishSession(input.workspace, session, failureMessage.createdAt, "error");
      }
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

  private async compactTranscriptIfNeeded(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    messages: TranscriptMessageSnapshot[],
    existingCompaction: SessionCompactionSnapshot | null,
    signal?: AbortSignal,
    options?: {
      forceCompact?: boolean;
      observedInputTokens?: number | null;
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
    const normalizedTranscript = normalizeTranscriptForModel(visibleRepair.runtimeMessages, {
      issues: visibleRepair.issues,
      collapseContext: true,
      collapseThresholdToolCalls: QueryLoop.COLLAPSE_THRESHOLD_TOOL_CALLS
    });
    // This repair+normalize is exactly what run() needs to build the turn
    // prompt. Hand it back when we do not compact so the caller can reuse it
    // instead of recomputing. Returns null after compaction (the transcript
    // changed) so the caller recomputes from the new compaction snapshot.
    const reusableView: TranscriptView = { visibleMessages, visibleRepair, normalizedTranscript };
    const visibleTokenCount = estimateQueryProtocolMessagesTokens(normalizedTranscript.messages);
    const effectiveTokenCount = Math.max(visibleTokenCount, options?.observedInputTokens ?? 0);
    const contextBudget = this.options.modelGateway.getContextBudget({
      modelId: session.modelId ?? null
    });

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
    const sessionMemory = await this.updateSessionMemory(
      workspace,
      session,
      messagesToCompact,
      true,
      agentType,
      signal
    );
    signal?.throwIfAborted();
    const summaryText = await this.generateCompactionSummary(
      workspace.id,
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
    const compaction: SessionCompactionSnapshot = {
      sessionId: session.id,
      upToSequenceNo: messagesToCompact[messagesToCompact.length - 1].sequenceNo,
      summaryText: QueryLoop.resolveCompactedSummaryText(summaryText, existingCompaction),
      summaryVersion: 3,
      structuredSummary: existingStructuredSummary
        ? {
          facts: [...existingStructuredSummary.facts, ...structuredSummary.facts].slice(-12),
          completedActions: [
            ...existingStructuredSummary.completedActions,
            ...structuredSummary.completedActions
          ].slice(-12),
          openQuestions: [
            ...existingStructuredSummary.openQuestions,
            ...structuredSummary.openQuestions
          ].slice(-12),
          filesTouched: [
            ...existingStructuredSummary.filesTouched,
            ...structuredSummary.filesTouched
          ].slice(-12),
          taskState: [...existingStructuredSummary.taskState, ...structuredSummary.taskState].slice(-12),
          skillsUsed: [
            ...existingStructuredSummary.skillsUsed,
            ...structuredSummary.skillsUsed
          ].slice(-12),
          skillConstraints: [
            ...existingStructuredSummary.skillConstraints,
            ...structuredSummary.skillConstraints
          ].slice(-12),
          skillResourcesLoaded: [
            ...existingStructuredSummary.skillResourcesLoaded,
            ...structuredSummary.skillResourcesLoaded
          ].slice(-12)
        }
        : structuredSummary,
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
    if (sessionMemory?.content && sessionMemory.upToSequenceNo >= lastSequenceNo) {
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

    try {
      const manifestNotes = this.getDurableMemoryManifestNotes(workspaceRoot, agentType);
      const generatedSummary = await this.options.modelGateway.generateText({
        workspaceRoot,
        sessionId,
        modelTarget: { modelId: sessionModelId, disableThinking: true },
        messages: [
          ...manifestNotes.map((note) => ({ role: "system" as const, content: note })),
          ...buildCompactSummaryPrompt({
            messages: normalized.messages,
            structuredSummary,
            existingCompaction
          })
        ],
        maxOutputTokens: this.options.modelGateway.getContextBudget({ modelId: sessionModelId })
          .compactSummaryMaxTokens,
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
        let incrementalChars = 0;
        for (const msg of incrementalMessages) {
          if (msg.kind === "tool_use") {
            incrementalToolCalls += 1;
          }
          const text = getTranscriptMessageText(msg);
          if (text) {
            incrementalChars += text.length;
          }
        }
        const estimatedTokens = Math.ceil(incrementalChars / 4);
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

      let content: string | null = null;
      const projectMemoryManifest = this.options.memoryStore.readIndex(workspace.id, {
        scope: "project"
      });
      try {
        const manifestNotes = this.getDurableMemoryManifestNotes(workspace.id, agentType);
        content = await this.options.modelGateway.generateText({
          workspaceRoot: workspace.rootPath,
          sessionId: session.id,
          purpose: "session_memory",
          modelTarget: { modelId: session.modelId ?? null, disableThinking: true },
          messages: [
            ...manifestNotes.map((note) => ({ role: "system" as const, content: note })),
            ...buildSessionMemoryUpdatePrompt({
              session,
              existingMemory,
              projectMemoryManifest,
              messages: normalized.messages,
              upToSequenceNo: latestSequenceNo
            })
          ],
          maxOutputTokens: Math.min(
            2_048,
            this.options.modelGateway.getContextBudget({ modelId: session.modelId ?? null })
              .compactSummaryMaxTokens
          ),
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

      const memoryContent =
        content?.trim() ||
        deriveFallbackSessionMemory({
          session,
          messages,
          existingMemory
        });

      const currentStored = this.options.sessionMemoryStore.readMemory(workspace.id, session.id);
      if (!force && currentStored && currentStored.upToSequenceNo > latestSequenceNo) {
        return currentStored;
      }

      return this.options.sessionMemoryStore.writeMemory(workspace.id, {
        sessionId: session.id,
        upToSequenceNo: latestSequenceNo,
        content: memoryContent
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
    if (!assistantText) {
      return {
        transition: "await_user",
        assistantText:
          input.iterationNo > 1
            ? "I reached a state where I need more specific guidance to continue."
            : "I need a more specific instruction or a concrete command to continue.",
        trace
      };
    }

    const taskClosureRepair = this.buildTaskClosureRepairNote(input);
    if (taskClosureRepair) {
      if (input.taskClosureRepairCount >= QueryLoop.TASK_CLOSURE_REPAIR_MAX_ATTEMPTS) {
        return {
          transition: "error",
          errorText: `Active task ${input.activeTask?.id ?? "(unknown)"} was not updated before the assistant tried to finish the turn.`,
          trace
        };
      }
      return {
        transition: "repair_task_closure",
        repairNote: taskClosureRepair,
        trace
      };
    }

    const looksBlocked =
      assistantText.length <= 400 &&
      !/```/.test(assistantText) &&
      /(?:^|[.!?\n]\s*)(?:i\s+)?(?:need a more specific|need more specific|cannot continue|can't continue|please provide|please clarify|could you clarify|which file|which path)/i.test(
        assistantText
      );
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
    hadSuccessfulExecution: boolean;
  }> {
    const pendingExecutions: QueryLoopToolExecution[] = [];
    let blockedReason: "requires_action" | "error" | null = null;
    let recoveredFailureSignature: string | null = null;
    let hadSuccessfulExecution = false;
    const executedToolNames: Array<QueryLoopToolExecution["plan"]["toolName"]> = [];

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
        this.toolPipeline.recordRecoveredToolCallFailure(workspace, session, {
          recovery: operation.recovery,
          thinkingBlocks: operation.thinkingBlocks,
          trace: operation.trace,
          promptId
        });
        blockedReason = "error";
        recoveredFailureSignature =
          recoveredFailureSignature ??
          `${operation.recovery.toolName}:${operation.recovery.errorCode}:${operation.recovery.argumentsJson}`;
        continue;
      }

      if (blockedReason) {
        this.toolPipeline.skipPreparedExecution(
          workspace,
          session,
          operation.execution,
          promptId,
          blockedReason
        );
        continue;
      }

      this.toolPipeline.appendToolUse(workspace, session, operation.execution, promptId);
      pendingExecutions.push(operation.execution);
    }

    for (let index = 0; index < pendingExecutions.length;) {
      const execution = pendingExecutions[index];
      if (!execution) {
        break;
      }

      const batch = this.collectConcurrentReadOnlyBatch(pendingExecutions, index);
      if (batch.length > 1) {
        executedToolNames.push(...batch.map((item) => item.plan.toolName));
        const outcomes = await Promise.all(
          batch.map((item) =>
            this.toolPipeline.executePrepared(
              workspace,
              session,
              item,
              promptId,
              signal
            )
          )
        );
        if (outcomes.some((outcome) => outcome === "success")) {
          hadSuccessfulExecution = true;
        }
        const failedBatchOffset = outcomes.findIndex((outcome) => outcome !== "success");
        if (failedBatchOffset !== -1) {
          const outcome = outcomes[failedBatchOffset] as "requires_action" | "error";
          const failedExecution = batch[failedBatchOffset];
          for (const skippedExecution of pendingExecutions.slice(index + batch.length)) {
            this.toolPipeline.skipPreparedExecution(
              workspace,
              session,
              skippedExecution,
              promptId,
              outcome,
              { appendToolUse: false }
            );
          }
          return {
            outcome,
            executedToolNames,
            failedToolSignature:
              outcome === "error" && failedExecution
                ? `${failedExecution.plan.toolName}:${failedExecution.plan.inputJson}`
                : null,
            hadSuccessfulExecution
          };
        }

        index += batch.length;
        continue;
      }

      executedToolNames.push(execution.plan.toolName);
      const outcome = await this.toolPipeline.executePrepared(
        workspace,
        session,
        execution,
        promptId,
        signal
      );
      if (outcome !== "success") {
        for (const skippedExecution of pendingExecutions.slice(index + 1)) {
          this.toolPipeline.skipPreparedExecution(
            workspace,
            session,
            skippedExecution,
            promptId,
            outcome,
            { appendToolUse: false }
          );
        }
        return {
          outcome,
          executedToolNames,
          failedToolSignature:
            outcome === "error" ? `${execution.plan.toolName}:${execution.plan.inputJson}` : null,
          hadSuccessfulExecution
        };
      }

      hadSuccessfulExecution = true;
      index += 1;
    }

    if (blockedReason) {
      return {
        outcome: blockedReason,
        executedToolNames,
        failedToolSignature: recoveredFailureSignature,
        hadSuccessfulExecution
      };
    }

    return {
      outcome: "success",
      executedToolNames,
      failedToolSignature: null,
      hadSuccessfulExecution
    };
  }

  private collectConcurrentReadOnlyBatch(
    executions: QueryLoopToolExecution[],
    startIndex: number
  ): QueryLoopToolExecution[] {
    const firstExecution = executions[startIndex];
    if (!firstExecution || !isConcurrentReadOnlyTool(firstExecution.plan.toolName)) {
      return firstExecution ? [firstExecution] : [];
    }

    const batch: QueryLoopToolExecution[] = [];
    for (let index = startIndex; index < executions.length; index += 1) {
      const execution = executions[index];
      if (!execution || !isConcurrentReadOnlyTool(execution.plan.toolName)) {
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

  private isSubstantiveToolName(toolName: QueryLoopToolExecution["plan"]["toolName"]): boolean {
    return !["TaskCreate", "TaskUpdate", "TaskRead", "TaskList", "TaskCancel"].includes(toolName);
  }

  private isTaskClosurePending(
    task: TaskSnapshot | null,
    substantiveWorkVersion: number,
    lastTaskUpdateVersion: number
  ): boolean {
    if (!task || task.kind !== "user_request") {
      return false;
    }

    if (task.status !== "pending" && task.status !== "running") {
      return false;
    }

    return substantiveWorkVersion > lastTaskUpdateVersion;
  }

  private buildContextNotes(
    session: SessionSnapshot,
    activeTask: TaskSnapshot | null,
    normalization: ReturnType<typeof normalizeTranscriptForModel>,
    hadTrailingUserMessage: boolean,
    manifestNotes: string[],
    relevantMemories: MemoryTopic[] = [],
    skillDiscoveryNotes: string[] = [],
    activeSkillContentNotes: string[] = [],
    activeSkills: ActiveSkillSnapshot[] = [],
    browserSession: BrowserSessionSnapshot | null = null
  ): string[] {
    const notes: string[] = [...manifestNotes];

    if (activeTask) {
      notes.push(
        [
          `Task id: ${activeTask.id}.`,
          `Task kind: ${activeTask.kind}.`,
          `Task status: ${activeTask.status}.`,
          `Task input: ${activeTask.input}.`,
          activeTask.latestSummary ? `Task summary: ${activeTask.latestSummary}.` : null,
          activeTask.resolution?.outcome ? `Task outcome: ${activeTask.resolution.outcome}.` : null,
          activeTask.resolution?.verification.length
            ? `Task verification: ${activeTask.resolution.verification.map((item) => `[${item.status}] ${item.label}`).join(" | ")}.`
            : null,
          activeTask.resolution?.risks.length
            ? `Task risks: ${activeTask.resolution.risks.join(" | ")}.`
            : null,
          activeTask.plan.length > 0
            ? `Task plan: ${activeTask.plan.map((step) => `[${step.status}] ${step.title}`).join(" | ")}.`
            : null
        ]
          .filter(Boolean)
          .join(" ")
      );
    }

    if (session.kind === "sidechain" && session.parentSessionId) {
      notes.push(`This is a sidechain session spawned from parent session ${session.parentSessionId}.`);
    }

    if (hadTrailingUserMessage) {
      notes.push(
        "The transcript was recovered from an interrupted state where the most recent durable message came from the user. Resume from the existing context instead of restarting the task."
      );
    }

    const surfacedMemories = this.collectSurfacedMemoryPaths(normalization.messages);
    if (relevantMemories.length > 0) {
      notes.push(this.buildMemoryContextNote(relevantMemories, surfacedMemories));
    }

    if (skillDiscoveryNotes.length > 0) {
      notes.push(...skillDiscoveryNotes);
    }

    if (activeSkillContentNotes.length > 0) {
      notes.push(...activeSkillContentNotes);
    }

    if (activeSkills.length > 0) {
      notes.push(this.buildActiveSkillsNote(activeSkills));
    }

    if (browserSession) {
      notes.push(this.buildBrowserSessionNote(browserSession));
    }

    if (
      normalization.droppedDuplicateToolUses > 0 ||
      normalization.droppedOrphanToolResults > 0 ||
      normalization.compactedToolResults > 0 ||
      normalization.issues.length > 0
    ) {
      const protocolNotes = [
        normalization.droppedDuplicateToolUses > 0
          ? `${normalization.droppedDuplicateToolUses} duplicate tool calls were removed during normalization.`
          : null,
        normalization.droppedOrphanToolResults > 0
          ? `${normalization.droppedOrphanToolResults} orphan tool results were dropped during normalization.`
          : null,
        normalization.compactedToolResults > 0
          ? `${normalization.compactedToolResults} older tool results were compacted for model context.`
          : null,
        ...normalization.issues.map((issue) => `${issue.count}x ${issue.message}`)
      ].filter(Boolean);

      if (protocolNotes.length > 0) {
        notes.push(`Transcript protocol notes: ${protocolNotes.join(" ")}`);
      }
    }

    return notes;
  }

  private selectSkillsForTurn(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    activeTask: TaskSnapshot | null,
    latestUserPrompt: string,
    activeFilePaths: string[],
    activeSkills: ActiveSkillSnapshot[],
    matchedFilePatternSkillIds: string[]
  ): {
    candidates: SkillSelectionCandidateSnapshot[];
    autoActivatedSkillIds: string[];
  } {
    return this.options.selectSkills({
      workspace,
      session,
      latestUserPrompt: session.latestUserPrompt ?? latestUserPrompt,
      activeTaskText: activeTask?.input ?? null,
      activeFilePaths,
      matchedFilePatternSkillIds,
      activeSkillIds: activeSkills.map((skill) => skill.skillId),
      maxCandidates: 10
    });
  }

  private extractActiveFilePaths(
    messages: TranscriptMessageSnapshot[],
    compaction: SessionCompactionSnapshot | null
  ): string[] {
    const filePaths = new Set<string>(compaction?.structuredSummary.filesTouched ?? []);
    for (const message of messages) {
      const inputJson =
        message.contentJson?.input && typeof message.contentJson.input === "object"
          ? (message.contentJson.input as Record<string, unknown>)
          : null;
      const filePath = typeof inputJson?.file_path === "string" ? inputJson.file_path : null;
      if (filePath) {
        filePaths.add(filePath);
      }
    }
    return [...filePaths];
  }

  private activateConditionalSkillsForTurn(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    activeFilePaths: string[],
    activeSkills: ActiveSkillSnapshot[]
  ): SkillSnapshot[] {
    if (activeFilePaths.length === 0) {
      return [];
    }

    const matchedSkills = this.options.findSkillsMatchingFilePaths(workspace.rootPath, activeFilePaths, {
      enabledOnly: true
    });
    const activeSkillIdSet = new Set(activeSkills.map((skill) => skill.skillId));
    for (const skill of matchedSkills) {
      if (activeSkillIdSet.has(skill.id)) {
        continue;
      }
      this.options.activateSkill({
        rootPath: workspace.rootPath,
        workspaceId: workspace.id,
        sessionId: session.id,
        skillId: skill.id,
        triggerMode: "auto",
        selectionReasons: ["Activated because active file paths matched the skill file_patterns."]
      });
    }

    return matchedSkills;
  }

  private syncActiveSkillLoadLevelsForTurn(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    candidates: SkillSelectionCandidateSnapshot[],
    activeSkills: ActiveSkillSnapshot[]
  ): ActiveSkillSnapshot[] {
    if (activeSkills.length === 0) {
      return activeSkills;
    }

    const skillMap = new Map(
      this.options
        .listDiscoverableSkills(workspace.rootPath, activeSkills.map((skill) => skill.skillId), {
          enabledOnly: true
        })
        .map((skill) => [skill.id, skill] as const)
    );
    const candidateMap = new Map(candidates.map((candidate) => [candidate.skillId, candidate] as const));
    for (const activeSkill of activeSkills) {
      const skill = skillMap.get(activeSkill.skillId);
      if (!skill) {
        continue;
      }
      const candidate = candidateMap.get(activeSkill.skillId) ?? null;
      const desiredLoadLevel = this.determineDesiredSkillLoadLevel(skill, activeSkill, candidate);
      if (!this.shouldUpdateSkillLoadLevel(activeSkill.loadLevel, desiredLoadLevel)) {
        continue;
      }
      const content = this.options.loadSkill(workspace.rootPath, {
        skillId: activeSkill.skillId,
        mode: desiredLoadLevel
      });
      if (!content) {
        continue;
      }
      this.options.recordSkillLoad({
        rootPath: workspace.rootPath,
        sessionId: session.id,
        skillId: activeSkill.skillId,
        loadLevel: desiredLoadLevel,
        loadedSections: content.sections.map((section) => section.section)
      });
    }

    return this.options.listActiveSkills(workspace.rootPath, session.id);
  }

  private determineDesiredSkillLoadLevel(
    skill: SkillSnapshot,
    activeSkill: ActiveSkillSnapshot,
    candidate: SkillSelectionCandidateSnapshot | null
  ): Exclude<SkillLoadLevel, "resource"> {
    const currentlyLoaded = activeSkill.loadLevel;
    const currentlyHasFullContent = currentlyLoaded === "full";
    const manuallyPinnedOverview = activeSkill.triggerMode === "manual" && currentlyLoaded === "overview";
    const filePatternMatched = Boolean(candidate?.signals.filePatternMatched);

    if (currentlyHasFullContent) {
      return "full";
    }

    if (activeSkill.triggerMode === "explicit") {
      return "full";
    }

    if (candidate?.signals.explicitMention || (skill.conditional && filePatternMatched)) {
      return "full";
    }

    if (candidate && candidate.signals.alreadyActive && candidate.score >= 6) {
      return "full";
    }

    if (manuallyPinnedOverview) {
      return "overview";
    }

    if (candidate && candidate.score >= 4) {
      return "overview";
    }

    if (currentlyLoaded === "overview") {
      return "overview";
    }

    return "metadata";
  }

  private shouldUpdateSkillLoadLevel(
    currentLoadLevel: SkillLoadLevel,
    desiredLoadLevel: Exclude<SkillLoadLevel, "resource">
  ): boolean {
    const rank = (value: SkillLoadLevel): number => {
      if (value === "full") {
        return 3;
      }
      if (value === "overview") {
        return 2;
      }
      if (value === "metadata") {
        return 1;
      }
      return 0;
    };

    return rank(desiredLoadLevel) > rank(currentLoadLevel);
  }

  private buildSkillDiscoveryDigest(
    workspaceRoot: string,
    candidates: SkillSelectionCandidateSnapshot[],
    activeSkills: ActiveSkillSnapshot[]
  ): string[] {
    if (candidates.length === 0) {
      return [];
    }

    const activeSkillIdSet = new Set(activeSkills.map((skill) => skill.skillId));
    const skillMap = new Map(
      this.options
        .listDiscoverableSkills(workspaceRoot, [...activeSkillIdSet], { enabledOnly: true })
        .map((skill) => [skill.id, skill] as const)
    );
    const lines = candidates
      .map((candidate) => {
        const skill = skillMap.get(candidate.skillId);
        return [
          `skill_id: ${candidate.skillId}`,
          skill ? `title: ${skill.title}` : null,
          skill ? `description: ${skill.description}` : null,
          skill && skill.useWhen.length > 0 ? `use_when: ${skill.useWhen.slice(0, 2).join(" | ")}` : null,
          skill?.conditional ? "activation: conditional" : "activation: default",
          activeSkillIdSet.has(candidate.skillId) ? "active: yes" : null,
          `score: ${candidate.score.toFixed(2)}`,
          `suggested_load: ${candidate.suggestedLoadLevel}`,
          candidate.signals.explicitMention ? "explicit_mention: yes" : null,
          candidate.signals.filePatternMatched ? "path_match: yes" : null
        ]
          .filter(Boolean)
          .join(" | ");
      })
      .filter(Boolean);

    if (lines.length === 0) {
      return [];
    }

    return [[
      "Skill discovery digest for this turn. Treat this as a lightweight index of relevant skills. Do not assume the full workflow is loaded unless active skill notes below include it.",
      ...lines
    ].join("\n\n")];
  }

  private buildActiveSkillContentNotes(
    workspaceRoot: string,
    activeSkills: ActiveSkillSnapshot[]
  ): string[] {
    const notes: string[] = [];

    for (const skill of activeSkills) {
      if (skill.loadLevel !== "overview" && skill.loadLevel !== "full") {
        continue;
      }
      const content = this.options.loadSkill(workspaceRoot, {
        skillId: skill.skillId,
        mode: skill.loadLevel
      });
      if (!content || content.sections.length === 0) {
        continue;
      }

      notes.push(
        [
          `Active skill content: ${skill.skillId}`,
          `trigger: ${skill.triggerMode}`,
          `load_level: ${skill.loadLevel}`,
          ...content.sections.map((section) => `## ${section.title}\n${section.content}`)
        ].join("\n\n")
      );
    }

    return notes;
  }

  private buildActiveSkillsNote(activeSkills: ActiveSkillSnapshot[]): string {
    const lines = activeSkills.map((skill) =>
      [
        `skill_id: ${skill.skillId}`,
        `trigger: ${skill.triggerMode}`,
        `load_level: ${skill.loadLevel}`,
        skill.loadedSections.length > 0 ? `sections: ${skill.loadedSections.join(", ")}` : null,
        skill.loadedResourcePaths.length > 0 ? `resources: ${skill.loadedResourcePaths.join(", ")}` : null
      ]
        .filter(Boolean)
        .join(" | ")
    );

    return [
      "Active skills already in use for this session. Preserve consistency with them unless the current task clearly requires a different approach.",
      ...lines
    ].join("\n");
  }

  private buildBrowserSessionNote(browserSession: BrowserSessionSnapshot): string {
    const lines = [
      `status: ${browserSession.status}`,
      `live: ${browserSession.live}`,
      `title: ${browserSession.title ?? "(untitled)"}`,
      `url: ${browserSession.url ?? "(none)"}`,
      browserSession.lastAction ? `last_action: ${browserSession.lastAction}` : null,
      browserSession.lastScreenshotPath
        ? `last_screenshot: ${browserSession.lastScreenshotPath}`
        : null,
      browserSession.textPreview ? `text_preview: ${browserSession.textPreview}` : null,
      browserSession.interactables.length > 0
        ? `interactables: ${browserSession.interactables
            .slice(0, 8)
            .map((element) => `${element.selector} (${element.tagName}) ${element.text}`.trim())
            .join(" | ")}`
        : null
    ].filter(Boolean);

    return [
      "Current browser session state for this task. Reuse it instead of reopening the page unless navigation is required.",
      ...lines
    ].join("\n");
  }

  private getDurableMemoryLocations(agentType: string): MemoryLocation[] {
    return [
      { scope: "project" },
      { scope: "agent", agentType },
      { scope: "global" }
    ];
  }

  private getDurableMemoryManifestNotes(
    workspaceRoot: string,
    agentType: string
  ): string[] {
    return this.getDurableMemoryLocations(agentType)
      .map((location) => {
        const manifest = this.options.memoryStore.readIndex(workspaceRoot, location);
        if (!manifest) {
          return null;
        }
        return this.buildMemoryManifestNote(location, manifest);
      })
      .filter((note): note is string => Boolean(note));
  }

  private buildMemoryManifestNote(location: MemoryLocation, manifest: string): string {
    const scopeLabel = location.scope === "agent"
      ? `Agent durable memory manifest (${location.agentType ?? "unknown"})`
      : location.scope === "global"
        ? "Global durable memory manifest"
        : "Project durable memory manifest";
    const recallRule = location.scope === "project"
      ? "Use workspace/project memory as durable but revisable context. If it mentions specific files, functions, flags, or current project conditions, verify against the current repository state before relying on it."
      : "Treat this as stable but revisable long-term context; newer transcript facts or tool results win on conflict.";
    return [
      `${scopeLabel}. ${recallRule}`,
      manifest
    ].join("\n\n");
  }

  private getRelevantDurableMemories(
    workspaceRoot: string,
    query: string,
    agentType: string
  ): MemoryTopic[] {
    if (!query.trim()) {
      return [];
    }

    const seen = new Set<string>();
    const scoredList = this.getDurableMemoryLocations(agentType)
      .flatMap((location) => {
        return this.options.memoryStore.listMemories(workspaceRoot, location)
          .map((topic) => ({ topic, score: scoreMemory(query, topic) }))
          .filter((entry) => entry.score > 0);
      })
      .filter((entry) => {
        if (seen.has(entry.topic.filePath)) {
          return false;
        }
        seen.add(entry.topic.filePath);
        return true;
      })
      .sort((left, right) => right.score - left.score || (right.topic.updatedAt ?? "").localeCompare(left.topic.updatedAt ?? ""));

    return scoredList.slice(0, 5).map((entry) => entry.topic);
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

  private resolveEffectiveMemoryQuery(
    messages: import("../planning/prompt.ts").QueryProtocolMessage[],
    fallbackQuery: string
  ): string {
    let latestUserText = "";
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg.role === "user") {
        const text = getQueryProtocolMessageText(msg).trim();
        if (text) {
          latestUserText = text;
          break;
        }
      }
    }

    const rawQuery = (latestUserText || fallbackQuery).trim();
    return rawQuery.slice(0, 300).trim() || fallbackQuery;
  }

  private collectSurfacedMemoryPaths(messages: import("../planning/prompt.ts").QueryProtocolMessage[]): Set<string> {
    const surfaced = new Set<string>();
    for (const msg of messages) {
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          const name = call.function?.name;
          const rawArgs = call.function?.arguments;
          if (name === "MemoryRead" && rawArgs) {
            try {
              const parsed = JSON.parse(rawArgs) as { slug?: string };
              if (parsed.slug) {
                surfaced.add(parsed.slug.toLowerCase());
              }
            } catch {}
          } else if ((name === "Read" || name === "Edit" || name === "Write") && rawArgs) {
            try {
              const parsed = JSON.parse(rawArgs) as { file_path?: string };
              if (parsed.file_path && parsed.file_path.toLowerCase().endsWith(".md")) {
                surfaced.add(parsed.file_path.toLowerCase());
                surfaced.add(path.basename(parsed.file_path, ".md").toLowerCase());
              }
            } catch {}
          }
        }
      }
    }
    return surfaced;
  }

  private buildMemoryContextNote(
    memories: MemoryTopic[],
    surfacedSlugsOrPaths: Set<string> = new Set()
  ): string {
    const sections = memories.map((memory) => {
      const content = memory.content.length > 2_000
        ? `${memory.content.slice(0, 2_000).trim()}...`
        : memory.content;
      const scope = memory.scope === "agent" ? `agent:${memory.agentType}` : memory.scope;
      const isAlreadySurfaced =
        surfacedSlugsOrPaths.has(memory.slug.toLowerCase()) ||
        surfacedSlugsOrPaths.has(memory.filePath.toLowerCase());
      const consultNote = isAlreadySurfaced ? " [already consulted in conversation]" : "";
      return [
        `## ${memory.title}${consultNote}`,
        `scope: ${scope}`,
        `type: ${memory.type}`,
        `slug: ${memory.slug}`,
        memory.description,
        content
      ].filter(Boolean).join("\n");
    });

    return [
      "Relevant durable memories. Treat these as long-term context, not as fresh tool output. If a workspace memory names a specific file, function, flag, or current project condition, verify it against the current repository state before relying on it.",
      ...sections
    ].join("\n\n");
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
    const shouldRunMemoryExtraction = agentType !== "memory-extractor";
    const extraction = shouldRunMemoryExtraction
      ? this.options.memoryExtractionPipeline.extractFromSession({
          workspace,
          session: updatedSession,
          messages: finalMessages,
          agentType: updatedSession.kind === "sidechain"
            ? this.getSessionAgentDefinition(workspace.id, updatedSession)?.agentType
            : null,
          spawnSubagent: this.options.spawnSubagent
        }).catch((error) => {
          this.options.logger.warn(
            { err: error, sessionId: updatedSession.id },
            "Memory extraction background update failed"
          );
        })
      : Promise.resolve();
    void Promise.all([sessionMemoryUpdate, extraction])
      .then(() => this.options.autoDreamPipeline.runForSession({
        workspace,
        session: updatedSession,
        agentType
      }))
      .catch((error) => {
        this.options.logger.warn(
          { err: error, sessionId: updatedSession.id },
          "Low-frequency memory dream background update failed"
        );
      });
  }
}
