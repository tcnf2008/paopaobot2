import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { config as loadDotenv } from "dotenv";
import type {
  AttachmentAssetSnapshot,
  AppSettings,
  CustomInstructionsPreviewSnapshot,
  AppStateSnapshot,
  AddWorkspaceFoldersInput,
  CreateWorkspaceInput,
  RemoveWorkspaceFolderInput,
  RenameWorkspaceInput,
  SetWorkspaceDefaultFolderInput,
  CreateAutomationInput,
  DeleteAutomationInput,
  GetAutomationInput,
  ListAutomationsInput,
  AutomationRunSnapshot,
  AutomationSnapshot,
  BrowserSessionSnapshot,
  CancelSessionInput,
  CloseWorkspaceInput,
  ContinueSessionInput,
  ContinueSessionResult,
  CreateSessionInput,
  CreateSessionResult,
  DeleteSessionInput,
  ExportSkillInput,
  ImportSkillInput,
  ListWorkspaceDirectoryInput,
  ListWorkspaceDirectoryResult,
  ImportMcpServersJsonInput,
  McpServerActionInput,
  McpServersSnapshot,
  ToggleMcpServerInput,
  UpsertMcpServerInput,
  OpenWorkspaceResult,
  OpenAttachmentInput,
  ReloadSkillsInput,
  SaveAttachmentInput,
  RenameSessionInput,
  ReorderWorkspacesInput,
  ResolveToolApprovalInput,
  RuntimeEvent,
  SelectSessionInput,
  SessionSnapshot,
  SelectSessionResult,
  SkillLibrarySnapshot,
  SetWorkspaceCollapsedInput,
  SetWorkspaceOverflowExpandedInput,
  SetWorkspaceSessionListModeInput,
  SendMessageInput,
  SendMessageResult,
  SidebarSnapshot,
  SubagentTaskSnapshot,
  TaskStatus,
  TaskSnapshot,
  ThinkingEffort,
  TranscriptMessageSnapshot,
  TriggerAutomationInput,
  UpdateAutomationInput,
  UpdateSessionModelInput,
  WorkspaceSidebarGroup,
  WorkspaceSnapshot
} from "@paopao/shared";
import {
  buildAttachmentPromptSummary,
  getTranscriptMessagePromptText,
  getWorkspaceDefaultCwd,
  getWorkspaceRoots,
  isModelConfigValid,
  resolveDefaultModel,
  resolveEffectiveModelForSession,
  resolveInitialModelForNewSession,
  resolveThinkingEffortForModel
} from "@paopao/shared";
import { createAppLogger, resolveProcessRuntimeInfo } from "./logging/logger.ts";
import { ModelGateway, type ModelGatewayOptions } from "./model/gateway.ts";
import { QueryLoop } from "./session/QueryLoop.ts";
import { ArtifactStore } from "./persistence/ArtifactStore.ts";
import { AttachmentStore } from "./persistence/AttachmentStore.ts";
import { SessionStore } from "./persistence/SessionStore.ts";
import { TaskStore } from "./persistence/TaskStore.ts";
import { TranscriptStore } from "./persistence/TranscriptStore.ts";
import { StorageLayout } from "./persistence/storageLayout.ts";
import { SubagentStore, type SubagentMetadata } from "./persistence/SubagentStore.ts";
import { SessionMemoryStore } from "./persistence/SessionMemoryStore.ts";
import { MemoryStore } from "./persistence/MemoryStore.ts";
import { AutomationStore } from "./persistence/AutomationStore.ts";
import { AppSettingsStore } from "./persistence/AppSettingsStore.ts";
import { CustomInstructionsManager } from "./planning/CustomInstructionsManager.ts";
import { WorkspaceRegistryStore } from "./persistence/WorkspaceRegistryStore.ts";
import { MemoryConsolidationPipeline } from "./memory/MemoryConsolidationPipeline.ts";
import { AutoDreamPipeline } from "./memory/AutoDreamPipeline.ts";
import { getAgentDefinition } from "./agents/AgentRegistry.ts";
import { buildSubagentContextMessage } from "./agents/SubagentContext.ts";
import { buildSubagentHandoff } from "./agents/SubagentHandoff.ts";
import type { Logger } from "pino";
import {
  SkillCatalogService,
  SkillLoader,
  SkillSelector,
  SkillUsageStore
} from "./skills/index.ts";
import { BrowserSessionManager } from "./browser/index.ts";
import { LifecycleHookRegistry } from "./hooks/LifecycleHookRegistry.ts";
import { McpClientHost } from "./mcp/McpClientHost.ts";
import { WebFetchService, type RuntimeCapabilityManifest } from "./capabilities/index.ts";
import type { WebFetchServiceLike } from "./capabilities/webFetch/types.ts";
import type { SessionWorkingDirectories } from "./tooling/types.ts";
import { syncProcessShellEnvironment, getSyncedEnvironment } from "./tooling/shellEnvironment.ts";
import { bashProcessManager } from "./tooling/bashProcessManager.ts";

type RuntimeOptions = {
  repoRoot?: string;
  dataRoot?: string;
  skillsRoot?: string;
  builtinSkillsRoot?: string;
  appSettingsPath?: string;
  llm?: ModelGatewayOptions["llm"];
  modelGateway?: ModelGateway;
  webFetchService?: WebFetchServiceLike;
};

type WorkspaceCache = {
  rootPath: string;
  workspace: WorkspaceSnapshot;
  currentSessionId: string | null;
  sessions: SessionSnapshot[];
  tasks: TaskSnapshot[];
};

const APP_DIR_NAME = ".paopao";
const DEFAULT_APP_SETTINGS_PATH = path.join(os.homedir(), APP_DIR_NAME, "app-settings.json");
const execFileAsync = promisify(execFile);
const AUTOMATION_TICK_INTERVAL_MS = 30_000;

function nowIso(): string {
  return new Date().toISOString();
}

function createId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function workspaceIdFromRoot(rootPath: string): string {
  return `ws_${createHash("sha1").update(rootPath).digest("hex").slice(0, 16)}`;
}

function resolveAppSettingsPath(options: RuntimeOptions): string {
  if (options.appSettingsPath) {
    return path.resolve(options.appSettingsPath);
  }

  if (options.dataRoot) {
    return path.join(path.resolve(options.dataRoot), "app-settings.json");
  }

  return DEFAULT_APP_SETTINGS_PATH;
}

function deriveAutoSessionTitle(prompt: string): string {
  const normalized = prompt.trim().replace(/\s+/g, " ");
  if (!normalized) {
    return SessionStore.DEFAULT_SESSION_TITLE;
  }

  const limit = 32;
  return normalized.length > limit ? `${normalized.slice(0, limit).trim()}...` : normalized;
}

function loadRuntimeEnv(repoRoot?: string): void {
  const envPath = path.join(repoRoot ?? process.cwd(), ".env");
  if (!fs.existsSync(envPath)) {
    return;
  }

  loadDotenv({
    path: envPath,
    override: false
  });
}

export class PaopaoRuntime {
  private readonly events = new EventEmitter();

  private readonly dataRoot: string;

  private readonly logger: Logger;

  private readonly sessionStore: SessionStore;

  private readonly transcriptStore: TranscriptStore;

  private readonly taskStore: TaskStore;

  private readonly artifactStore: ArtifactStore;

  private readonly attachmentStore: AttachmentStore;

  private readonly queryLoop: QueryLoop;

  private readonly subagentStore: SubagentStore;

  private readonly sessionMemoryStore: SessionMemoryStore;

  private readonly memoryStore: MemoryStore;

  private readonly webFetchService: WebFetchServiceLike;

  private readonly memoryConsolidationPipeline: MemoryConsolidationPipeline;

  private readonly autoDreamPipeline: AutoDreamPipeline;

  private readonly appSettingsStore: AppSettingsStore;

  private readonly customInstructionsManager: CustomInstructionsManager;

  private readonly workspaceRegistryStore: WorkspaceRegistryStore;

  private readonly automationStore: AutomationStore;

  private readonly skillCatalogService: SkillCatalogService;

  private readonly skillLoader: SkillLoader;

  private readonly skillSelector: SkillSelector;

  private readonly skillUsageStore: SkillUsageStore;

  private readonly browserSessionManager: BrowserSessionManager;

  readonly mcpClientHost: McpClientHost;

  private readonly sessionActivatedDynamicTools = new Map<string, Set<string>>();

  readonly hookRegistry = new LifecycleHookRegistry();

  private readonly pendingToolApprovals = new Map<
    string,
    {
      workspaceId: string;
      sessionId: string;
      resolve: (decision: "approve_once" | "approve_session" | "deny") => void;
    }
  >();

  private readonly storageLayout: StorageLayout;

  private readonly workspaceRoots = new Map<string, string>();

  private readonly workspaceCache = new Map<string, WorkspaceCache>();

  private readonly runningSessions = new Set<string>();

  private readonly runningSessionControllers = new Map<string, AbortController>();

  private readonly runningAutomationIds = new Set<string>();

  private readonly cancelledSessions = new Map<string, string>();

  private readonly ensuredSessionDirs = new Map<string, number>();

  private static readonly ENSURED_SESSION_DIR_TTL_MS = 60_000;

  private automationTicker: NodeJS.Timeout | null = null;

  constructor(options: RuntimeOptions = {}) {
    loadRuntimeEnv(options.repoRoot);
    syncProcessShellEnvironment();
    this.dataRoot = path.resolve(options.dataRoot ?? path.join(os.homedir(), APP_DIR_NAME));
    fs.mkdirSync(this.dataRoot, { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "logs"), { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "workspaces"), { recursive: true });
    this.appSettingsStore = new AppSettingsStore({
      path: resolveAppSettingsPath(options)
    });
    this.customInstructionsManager = new CustomInstructionsManager({
      defaultDir: this.dataRoot
    });

    this.logger = createAppLogger({
      dataRoot: this.dataRoot,
      name: "paopaobot-runtime"
    }).child({ scope: "runtime" });

    const modelGateway =
      options.modelGateway ??
      new ModelGateway({
        llm: options.llm,
        getAppSettings: () => this.getAppSettings(),
        logger: this.logger
      });
    this.webFetchService =
      options.webFetchService ??
      new WebFetchService();
    const skillsRoot = path.resolve(options.skillsRoot ?? path.join(this.dataRoot, "skills"));
    const builtinSkillsRoot = options.builtinSkillsRoot
      ? path.resolve(options.builtinSkillsRoot)
      : options.repoRoot
        ? path.join(options.repoRoot, "packages", "runtime", "skills", "builtin")
        : null;
    const legacySkillRoots = options.dataRoot ? [] : [path.join(os.homedir(), "paopao", "skills")];
    const storageLayout = new StorageLayout({
      dataRoot: this.dataRoot,
      skillsRoot,
      workspaceIdFromRoot
    });
    this.storageLayout = storageLayout;
    this.workspaceRegistryStore = new WorkspaceRegistryStore({
      path: storageLayout.getWorkspaceRegistryPath()
    });
    this.automationStore = new AutomationStore({
      createId,
      nowIso,
      storageLayout
    });
    this.skillUsageStore = new SkillUsageStore({
      storageLayout,
      nowIso
    });
    this.browserSessionManager = new BrowserSessionManager({
      storageLayout,
      nowIso
    });
    this.mcpClientHost = new McpClientHost({
      dataRoot: this.dataRoot,
      logger: this.logger.child({ component: "mcp-host" }),
      onStateChanged: (workspaceRoot) => {
        this.emitMcpServersUpdatedByRoot(workspaceRoot);
      }
    });
    this.skillCatalogService = new SkillCatalogService({
      builtinRoots: builtinSkillsRoot && fs.existsSync(builtinSkillsRoot) ? [builtinSkillsRoot] : [],
      userRoot: storageLayout.getSkillsDir(),
      legacyUserRoots: legacySkillRoots,
      storageLayout,
      nowIso,
      readLastUsedAt: (skillId) => {
        const activeWorkspaceId = this.workspaceRegistryStore.read().lastActiveWorkspaceId;
        const activeWorkspaceRoot = activeWorkspaceId ? this.resolveWorkspaceRoot(activeWorkspaceId) : null;
        return activeWorkspaceRoot ? this.skillUsageStore.getLastUsedAt(activeWorkspaceRoot, skillId) : null;
      }
    });
    this.skillLoader = new SkillLoader(this.skillCatalogService);
    this.skillSelector = new SkillSelector();
    this.transcriptStore = new TranscriptStore({
      createId,
      nowIso,
      storageLayout
    });
    this.sessionStore = new SessionStore({
      createId,
      nowIso,
      storageLayout,
      transcriptStore: this.transcriptStore,
      workspaceIdFromRoot,
      resolveInitialSessionModel: () => this.resolveModelForNewSession({})
    });
    this.taskStore = new TaskStore({
      createId,
      nowIso,
      storageLayout
    });
    this.artifactStore = new ArtifactStore({
      createId,
      storageLayout
    });
    this.attachmentStore = new AttachmentStore({
      createId,
      nowIso,
      storageLayout
    });
    this.subagentStore = new SubagentStore({
      storageLayout
    });
    this.sessionMemoryStore = new SessionMemoryStore({
      nowIso,
      storageLayout
    });
    this.memoryStore = new MemoryStore({
      nowIso,
      storageLayout
    });
    this.memoryConsolidationPipeline = new MemoryConsolidationPipeline({
      modelGateway,
      memoryStore: this.memoryStore,
      logger: this.logger.child({ component: "memory-consolidation" })
    });
    this.autoDreamPipeline = new AutoDreamPipeline({
      modelGateway,
      memoryStore: this.memoryStore,
      memoryConsolidationPipeline: this.memoryConsolidationPipeline,
      logger: this.logger.child({ component: "memory-dream" }),
      nowIso
    });
    this.queryLoop = new QueryLoop({
      modelGateway,
      transcriptStore: this.transcriptStore,
      sessionStore: this.sessionStore,
      sessionMemoryStore: this.sessionMemoryStore,
      memoryStore: this.memoryStore,
      memoryConsolidationPipeline: this.memoryConsolidationPipeline,
      autoDreamPipeline: this.autoDreamPipeline,
      webFetchService: this.webFetchService,
      taskStore: this.taskStore,
      artifactStore: this.artifactStore,
      subagentStore: this.subagentStore,
      logger: this.logger.child({ component: "query-loop" }),
      getAppSettings: () => this.getAppSettings(),
      hookRegistry: this.hookRegistry,
      requestToolApproval: async (approvalInput) => {
        const targetSession = this.sessionStore.getSession(approvalInput.workspaceId, approvalInput.sessionId);
        // 后台自动化会话无法弹出交互式审批，默认拒绝高危操作
        if (targetSession?.sessionOrigin === "automation") {
          return "deny";
        }
        const approvalId = createId("appr");
        this.emitEvent({
          eventType: "tool.approval.requested",
          workspaceId: approvalInput.workspaceId,
          payload: {
            approvalId,
            sessionId: approvalInput.sessionId,
            toolCallId: approvalInput.toolCallId,
            toolName: approvalInput.toolName,
            reason: approvalInput.reason,
            riskLevel: approvalInput.riskLevel,
            category: approvalInput.category,
            inputSummary: approvalInput.inputSummary
          }
        });
        return new Promise<"approve_once" | "approve_session" | "deny">((resolve) => {
          const finishApproval = (decision: "approve_once" | "approve_session" | "deny") => {
            if (!this.pendingToolApprovals.delete(approvalId)) {
              return;
            }
            clearTimeout(timer);
            approvalInput.signal?.removeEventListener("abort", onAbort);
            this.emitEvent({
              eventType: "tool.approval.resolved",
              workspaceId: approvalInput.workspaceId,
              payload: {
                approvalId,
                sessionId: approvalInput.sessionId,
                decision
              }
            });
            resolve(decision);
          };
          const onAbort = () => finishApproval("deny");
          const timer = setTimeout(() => finishApproval("deny"), 300_000);
          this.pendingToolApprovals.set(approvalId, {
            workspaceId: approvalInput.workspaceId,
            sessionId: approvalInput.sessionId,
            resolve: finishApproval
          });
          if (approvalInput.signal) {
            if (approvalInput.signal.aborted) {
              finishApproval("deny");
              return;
            }
            approvalInput.signal.addEventListener("abort", onAbort, { once: true });
          }
        });
      },
      customInstructionsManager: this.customInstructionsManager,
      onSessionUpdated: (workspaceId, session) => {
        this.upsertCachedSession(workspaceId, session);
        this.emitEvent({
          eventType: "session.updated",
          workspaceId,
          payload: { session }
        });
      },
      onMessageCreated: (workspaceId, sessionId, message) => {
        this.emitEvent({
          eventType: "session.message.created",
          workspaceId,
          payload: { sessionId, message }
        });
      },
      onStreamEvent: (workspaceId, sessionId, delta) => {
        this.emitEvent({
          eventType: "session.stream.delta",
          workspaceId,
          payload: { sessionId, delta }
        });
      },
      onTaskUpdated: (workspaceId, task) => {
        const taskSnapshot = this.enrichTaskForEvent(workspaceId, task);
        this.upsertCachedTask(workspaceId, taskSnapshot);
        this.emitEvent({
          eventType: "task.updated",
          workspaceId,
          payload: { task: taskSnapshot }
        });
      },
      attachFile: ({ workspaceRoot, workspaceId, sessionId, filePath, source }) =>
        this.attachmentStore.importLocalFile({
          rootPath: workspaceRoot,
          workspaceId,
          sessionId,
          localPath: filePath,
          source
        }),
      cancelTask: ({ workspaceRoot, taskId, reason }) =>
        this.cancelTask({
          workspaceRoot,
          taskId,
          reason
        }),
      createTask: ({ workspaceRoot, workspaceId, sessionId, parentTaskId, title, input, plan }) =>
        this.createExplicitTask({
          workspaceRoot,
          workspaceId,
          sessionId,
          parentTaskId,
          title,
          input,
          plan
        }),
      listTasks: ({ workspaceRoot, visibleOnly }) => this.listWorkspaceTasks(workspaceRoot, visibleOnly ?? false),
      updateTask: ({ workspaceRoot, taskId, title, status, plan, latestSummary, errorText, resolution }) =>
        this.updateExplicitTask({
          workspaceRoot,
          taskId,
          title,
          status,
          plan,
          latestSummary,
          errorText,
          resolution
        }),
      listSkills: (workspaceRoot, input) => this.skillCatalogService.listSkills(workspaceRoot, input),
      listDiscoverableSkills: (workspaceRoot, activeSkillIds, input) =>
        this.skillCatalogService.listDiscoverableSkills(workspaceRoot, activeSkillIds, input),
      findSkillsMatchingFilePaths: (workspaceRoot, filePaths, input) =>
        this.skillCatalogService.getSkillsMatchingFilePaths(workspaceRoot, filePaths, input),
      selectSkills: ({
        workspace,
        session,
        latestUserPrompt,
        activeTaskText,
        activeFilePaths,
        matchedFilePatternSkillIds,
        activeSkillIds,
        maxCandidates
      }) =>
        this.skillSelector.selectCandidates(
          {
            workspaceId: workspace.id,
            workspaceRoot: workspace.rootPath,
            sessionId: session.id,
            agentType: session.kind === "sidechain" ? "general-purpose" : "primary",
            latestUserPrompt,
            activeTaskText,
            activeFilePaths,
            matchedFilePatternSkillIds,
            activeSkillIds,
            maxCandidates
          },
          this.skillCatalogService.listDiscoverableSkills(workspace.rootPath, activeSkillIds, {
            enabledOnly: true
          })
        ),
      loadSkill: (workspaceRoot, input) => this.skillLoader.load(workspaceRoot, input),
      listActiveSkills: (workspaceRoot, sessionId) =>
        this.skillUsageStore.listActiveForSession(workspaceRoot, sessionId),
      activateSkill: (input) => {
        const activeSkill = this.skillUsageStore.activate(input);
        this.skillCatalogService.touchSkillLastUsedAt(input.rootPath, input.skillId);
        this.emitSkillLibraryUpdated(input.rootPath, input.workspaceId);
        return activeSkill;
      },
      recordSkillLoad: (input) => {
        const activeSkill = this.skillUsageStore.recordLoad(input);
        if (activeSkill) {
          this.skillCatalogService.touchSkillLastUsedAt(input.rootPath, input.skillId);
          this.emitSkillLibraryUpdated(input.rootPath, activeSkill.workspaceId);
        }
        return activeSkill;
      },
      runSkillScript: (input) => this.runSkillScript(input),
      searchDynamicTools: async (workspaceRoot, query, maxResults) => {
        await this.mcpClientHost.ensureLoaded(workspaceRoot);
        return this.mcpClientHost.searchDescriptors(query, maxResults);
      },
      activateDynamicTools: (sessionId, toolNames) => {
        const set = this.sessionActivatedDynamicTools.get(sessionId) ?? new Set<string>();
        for (const name of toolNames) {
          set.add(name);
        }
        this.sessionActivatedDynamicTools.set(sessionId, set);
      },
      getActivatedDynamicTools: (sessionId) =>
        this.sessionActivatedDynamicTools.get(sessionId) ?? new Set<string>(),
      isDynamicToolActivated: (sessionId, toolName) =>
        this.sessionActivatedDynamicTools.get(sessionId)?.has(toolName) ?? false,
      isDynamicToolAutoApproved: (toolName) =>
        Boolean(this.mcpClientHost.getDescriptor(toolName)?.autoApprove),
      getSessionWorkingDirectories: (input) => this.getSessionWorkingDirectories(input),
      getBrowserSession: (workspaceRoot, workspaceId, sessionId) =>
        this.browserSessionManager.readSession(workspaceId || workspaceRoot, workspaceId, sessionId),
      openBrowserPage: async (input) => {
        const snapshot = await this.browserSessionManager.open({
          rootPath: input.workspaceId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          url: input.url
        });
        this.emitBrowserSessionUpdated(input.workspaceId, input.sessionId, snapshot);
        return snapshot;
      },
      inspectBrowserPage: async (input) => {
        const snapshot = await this.browserSessionManager.inspect({
          rootPath: input.workspaceId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          selector: input.selector,
          maxChars: input.maxChars
        });
        this.emitBrowserSessionUpdated(input.workspaceId, input.sessionId, snapshot);
        return snapshot;
      },
      actOnBrowserPage: async (input) => {
        const snapshot = await this.browserSessionManager.act({
          rootPath: input.workspaceId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          action: input.action,
          selector: input.selector,
          value: input.value,
          key: input.key,
          direction: input.direction,
          amount: input.amount
        });
        this.emitBrowserSessionUpdated(input.workspaceId, input.sessionId, snapshot);
        return snapshot;
      },
      screenshotBrowserPage: async (input) => {
        const snapshot = await this.browserSessionManager.screenshot({
          rootPath: input.workspaceId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId
        });
        this.emitBrowserSessionUpdated(input.workspaceId, input.sessionId, snapshot);
        return snapshot;
      },
      consumeCancellationRequest: (sessionId) => this.consumeCancellationRequest(sessionId),
      spawnSubagent: async ({
        workspace,
        parentSession,
        delegationPrompt,
        taskPrompt,
        title,
        agentType,
        contextMode,
        executionMode,
        reason,
        expectedOutput,
        acceptanceCriteria,
        resumeSessionId,
        signal,
        metadata
      }) => {
        const agentDefinition = getAgentDefinition(agentType);
        if (!this.sessionStore.getSession(workspace.id, parentSession.id)) {
          return {
            childSessionId: "",
            taskId: "",
            summary: "Parent session was deleted before subagent started.",
            status: "cancelled" as const
          };
        }
        const resumedChildSession =
          resumeSessionId
            ? this.sessionStore.getSession(workspace.id, resumeSessionId)
            : null;
        if (
          resumedChildSession &&
          resumedChildSession.kind === "sidechain" &&
          !this.runningSessions.has(resumedChildSession.id)
        ) {
          const promptId = createId("prompt");
          const linkedTask = resumedChildSession.taskId
            ? this.taskStore.getTask(workspace.id, resumedChildSession.taskId)
            : null;
          const resumeMessage = this.transcriptStore.appendMessage(workspace.id, resumedChildSession.id, {
            role: "user",
            kind: "text",
            contentText: taskPrompt,
            isSidechain: true,
            taskId: resumedChildSession.taskId,
            promptId
          });
          const nextCount = this.transcriptStore.listMessages(workspace.id, resumedChildSession.id).length;
          const updatedChild = this.sessionStore.updateSession(workspace.id, resumedChildSession.id, {
            status: "retrying",
            lastMessageAt: resumeMessage.createdAt,
            latestPromptId: promptId,
            latestUserPrompt: taskPrompt,
            messageCount: nextCount
          });
          this.upsertCachedSession(workspace.id, updatedChild);
          this.emitEvent({
            eventType: "session.updated",
            workspaceId: workspace.id,
            payload: { session: updatedChild }
          });
          const runResumed = async () => {
            await this.runSession({
              workspace,
              sessionId: resumedChildSession.id,
              initialUserPrompt: taskPrompt,
              promptId,
              resumeReason: "subagent_completion"
            });
            return this.finalizeSubagentRun({
              workspace,
              parentSessionId: parentSession.id,
              childSessionId: resumedChildSession.id,
              taskId: linkedTask?.id ?? resumedChildSession.taskId ?? "",
              agentType: agentDefinition.agentType
            });
          };
          if (executionMode === "background") {
            void runResumed().catch((error) => {
              this.logger.warn(
                { err: error, childSessionId: resumedChildSession.id },
                "Resumed background subagent failed"
              );
            });
            return {
              childSessionId: resumedChildSession.id,
              taskId: linkedTask?.id ?? "",
              summary: `Resumed ${agentDefinition.agentType} background session.`,
              status: "running" as const
            };
          }
          return await runResumed();
        }
        const startedAt = nowIso();
        const promptId = createId("prompt");
        const task = this.taskStore.createTask(workspace.id, {
          workspaceId: workspace.id,
          sessionId: parentSession.id,
          parentTaskId: parentSession.taskId,
          kind: "subagent",
          title: title?.trim() || `${agentDefinition.agentType} task`,
          input: taskPrompt
        });
        this.emitTaskUpdated(workspace.id, task);

        const appSettings = this.getAppSettings();
        const isMemoryExtractor = agentDefinition.agentType === "memory-extractor";
        const effectiveParent = resolveEffectiveModelForSession(appSettings, parentSession);
        const subagentModel = isMemoryExtractor
          ? resolveDefaultModel(appSettings)
          : effectiveParent?.model ?? null;
        const subagentEffort = isMemoryExtractor
          ? null
          : effectiveParent?.thinkingEffort ?? null;
        const childSession = this.sessionStore.createSession(workspace, {
          title: title?.trim() || `${parentSession.title} / ${agentDefinition.agentType}`,
          parentSessionId: parentSession.id,
          kind: "sidechain",
          sessionOrigin: isMemoryExtractor ? "internal" : "user",
          taskId: task.id,
          modelId: subagentModel?.id ?? null,
          thinkingEffort: subagentEffort
        });
        this.subagentStore.writeMetadata(workspace.id, parentSession.id, childSession.id, {
          agentType: agentDefinition.agentType,
          description: taskPrompt,
          reason,
          expectedOutput,
          acceptanceCriteria,
          outputContract: agentDefinition.outputContract,
          readOnly: agentDefinition.readOnly ?? false,
          status: "running",
          allowedTools: agentDefinition.tools,
          startedAt,
          contextMode,
          executionMode,
          memoryExtraction: metadata?.memoryExtraction
        });

        const linkedTask = this.taskStore.updateTask(workspace.id, task.id, {
          childSessionId: childSession.id,
          status: "running"
        });
        this.emitTaskUpdated(workspace.id, linkedTask);

        const contextMessage = buildSubagentContextMessage({
          workspace,
          parentSession,
          agentDefinition,
          delegation: {
            prompt: delegationPrompt,
            reason,
            expectedOutput,
            acceptanceCriteria
          },
          contextMode,
          transcriptStore: this.transcriptStore,
          sessionMemoryStore: this.sessionMemoryStore,
          taskStore: this.taskStore
        });
        if (contextMessage) {
          const appendedContextMessage = this.transcriptStore.appendMessage(workspace.id, childSession.id, {
            ...contextMessage,
            isSidechain: true,
            taskId: task.id,
            promptId
          });
          if (this.shouldExposeSession(workspace.id, childSession)) {
            this.emitEvent({
              eventType: "session.message.created",
              workspaceId: workspace.id,
              payload: {
                sessionId: childSession.id,
                message: appendedContextMessage
              }
            });
          }
        }

        const message = this.transcriptStore.appendMessage(workspace.id, childSession.id, {
          role: "user",
          kind: "text",
          contentText: taskPrompt,
          isSidechain: true,
          taskId: task.id,
          promptId
        });
        const updatedChildSession = this.sessionStore.updateSession(workspace.id, childSession.id, {
          latestUserPrompt: taskPrompt,
          latestPromptId: message.promptId ?? null,
          lastMessageAt: message.createdAt,
          messageCount: message.sequenceNo,
          status: "resuming"
        });
        if (this.shouldExposeSession(workspace.id, updatedChildSession)) {
          this.emitEvent({
            eventType: "session.created",
            workspaceId: workspace.id,
            payload: {
              session: updatedChildSession,
              sessions: this.listWorkspaceSessions(workspace.id, true),
              skillLibrary: this.getSkillLibrarySnapshot(workspace.rootPath),
              browserSession: this.getBrowserSessionSnapshot(workspace.rootPath, workspace.id, childSession.id)
            }
          });
          this.emitEvent({
            eventType: "session.message.created",
            workspaceId: workspace.id,
            payload: {
              sessionId: childSession.id,
              message
            }
          });
        }

        const runToCompletion = async () => {
          try {
            await this.runSession({
              workspace,
              sessionId: childSession.id,
              initialUserPrompt: taskPrompt,
              promptId: message.promptId ?? promptId,
              resumeReason: "subagent_completion"
            });
          } catch (error) {
            const errorText = error instanceof Error ? error.message : "Subagent failed unexpectedly.";
            const childStillExists = Boolean(this.sessionStore.getSession(workspace.id, childSession.id));
            const parentStillExists = Boolean(this.sessionStore.getSession(workspace.id, parentSession.id));
            if (!childStillExists || !parentStillExists) {
              return {
                childSessionId: childSession.id,
                taskId: task.id,
                summary: "Parent or child session was deleted.",
                status: "cancelled" as const,
                handoff: buildSubagentHandoff({
                  summary: "Parent or child session was deleted.",
                  agentType: agentDefinition.agentType,
                  childSessionId: childSession.id,
                  taskId: task.id,
                  messages: [],
                  failed: false,
                  requiresAction: false,
                  cancelled: true
                })
              };
            }
            const currentTask = this.taskStore.getTask(workspace.id, task.id);
            const currentMetadata = this.subagentStore.readMetadata(
              workspace.id,
              parentSession.id,
              childSession.id
            );
            if (currentTask?.status === "blocked" || currentMetadata?.status === "killed") {
              return this.finalizeSubagentRun({
                workspace,
                parentSessionId: parentSession.id,
                childSessionId: childSession.id,
                taskId: task.id,
                agentType: agentDefinition.agentType
              });
            }
            this.subagentStore.updateMetadata(workspace.id, parentSession.id, childSession.id, {
              status: "failed",
              completedAt: nowIso(),
              errorText
            });
            const failedTask = this.taskStore.updateTask(workspace.id, task.id, {
              latestSummary: errorText,
              status: "failed",
              errorText
            });
            this.emitTaskUpdated(workspace.id, failedTask);
            throw error;
          }
          return this.finalizeSubagentRun({
            workspace,
            parentSessionId: parentSession.id,
            childSessionId: childSession.id,
            taskId: task.id,
            agentType: agentDefinition.agentType
          });
        };

        if (executionMode === "background") {
          void runToCompletion().catch((error) => {
            this.logger.warn(
              { err: error, childSessionId: childSession.id, taskId: task.id },
              "Background subagent failed"
            );
          });
          return {
            childSessionId: childSession.id,
            taskId: task.id,
            summary: `Started ${agentDefinition.agentType} background task.`,
            status: "running" as const
          };
        }

        const onSyncAbort = () => {
          try {
            this.cancelTask({
              workspaceRoot: workspace.id,
              taskId: task.id,
              reason: "Parent tool call timed out or was cancelled."
            });
          } catch {
            // ignore if already finished
          }
        };
        if (signal) {
          if (signal.aborted) {
            onSyncAbort();
          } else {
            signal.addEventListener("abort", onSyncAbort, { once: true });
          }
        }
        try {
          return await runToCompletion();
        } finally {
          signal?.removeEventListener("abort", onSyncAbort);
        }
      }
    });

    this.logger.info(
      {
        dataRoot: this.dataRoot,
        skillsRoot: storageLayout.getSkillsDir(),
        repoRoot: options.repoRoot ? path.resolve(options.repoRoot) : null,
        runtime: resolveProcessRuntimeInfo(process.argv[1] ?? null),
        maxToolIterations: this.getAppSettings().maxToolIterations
      },
      "Runtime initialized"
    );

    this.automationTicker = setInterval(() => {
      void this.runDueAutomations().catch((error) => {
        this.logger.warn({ err: error }, "Automation tick failed");
      });
    }, AUTOMATION_TICK_INTERVAL_MS);
    this.automationTicker.unref?.();
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.events.on("runtime-event", listener);
    return () => {
      this.events.off("runtime-event", listener);
    };
  }

  bootstrapApp(): AppStateSnapshot {
    let registryState = this.workspaceRegistryStore.read();

    if (registryState.openWorkspaceIds.length === 0) {
      const knownWorkspaces = this.sessionStore.listWorkspaces();
      const latestWorkspace = knownWorkspaces[0] ?? null;
      if (latestWorkspace) {
        const currentSession = this.ensureWorkspaceCache(latestWorkspace.rootPath).sessions[0] ?? null;
        registryState = this.workspaceRegistryStore.upsertWorkspace(latestWorkspace, {
          open: true,
          moveToFront: true
        });
        const currentSessionId =
          currentSession?.id ??
          this.sessionStore.getCurrentSessionId(latestWorkspace.rootPath) ??
          null;
        registryState = this.workspaceRegistryStore.setActive(latestWorkspace.id, currentSessionId);
      }
    }

    for (const workspaceId of registryState.openWorkspaceIds) {
      let workspace = this.sessionStore.getWorkspace(workspaceId);
      const registryWorkspace = registryState.workspaces[workspaceId];
      if (!workspace && registryWorkspace?.rootPath && fs.existsSync(registryWorkspace.rootPath)) {
        workspace = this.sessionStore.upsertWorkspace(registryWorkspace.rootPath);
      }
      if (!workspace) {
        this.dropWorkspaceCache(workspaceId);
        continue;
      }
      const workspaceCache = this.ensureWorkspaceCacheById(workspace.id);
      const currentSession =
        workspaceCache.sessions.find((session) => session.id === workspaceCache.currentSessionId) ??
        workspaceCache.sessions[0];
      if (currentSession) {
        this.maybeResumeWorkspaceSession(workspace, currentSession);
      }
      this.recoverBackgroundSubagents(workspace, workspaceCache.tasks);
    }

    return this.buildAppStateSnapshot(registryState);
  }

  createWorkspaceForApp(input: CreateWorkspaceInput = {}): AppStateSnapshot {
    const workspace = this.sessionStore.createWorkspace({
      name: input.name,
      folderPaths: input.folderPaths,
      folders: input.folders
    });
    const workspaceCache = this.ensureWorkspaceCacheById(workspace.id);
    const currentSession = workspaceCache.sessions[0];
    this.replaceCachedWorkspace(workspace);
    this.workspaceRegistryStore.upsertWorkspace(workspace, {
      open: true,
      moveToFront: true
    });
    this.workspaceRegistryStore.setActive(workspace.id, currentSession?.id ?? null);
    return this.buildAppStateSnapshot();
  }

  addWorkspaceFoldersForApp(input: AddWorkspaceFoldersInput): AppStateSnapshot {
    const workspace = this.sessionStore.addFolders(input.workspaceId, input.folderPaths);
    this.replaceCachedWorkspace(workspace);
    this.workspaceRegistryStore.upsertWorkspace(workspace);
    return this.buildAppStateSnapshot();
  }

  removeWorkspaceFolderForApp(input: RemoveWorkspaceFolderInput): AppStateSnapshot {
    const workspace = this.sessionStore.removeFolder(input.workspaceId, input.folderId);
    this.replaceCachedWorkspace(workspace);
    this.workspaceRegistryStore.upsertWorkspace(workspace);
    return this.buildAppStateSnapshot();
  }

  setWorkspaceDefaultFolderForApp(input: SetWorkspaceDefaultFolderInput): AppStateSnapshot {
    const workspace = this.sessionStore.setDefaultFolder(input.workspaceId, input.folderId);
    this.replaceCachedWorkspace(workspace);
    this.workspaceRegistryStore.upsertWorkspace(workspace);
    return this.buildAppStateSnapshot();
  }

  renameWorkspaceForApp(input: RenameWorkspaceInput): AppStateSnapshot {
    const workspace = this.sessionStore.renameWorkspace(input.workspaceId, input.name);
    this.replaceCachedWorkspace(workspace);
    this.workspaceRegistryStore.upsertWorkspace(workspace);
    return this.buildAppStateSnapshot();
  }

  openWorkspaceForApp(rootPathOrId: string): AppStateSnapshot {
    let workspace: WorkspaceSnapshot | null = this.sessionStore.getWorkspace(rootPathOrId);
    if (!workspace) {
      const normalized = path.resolve(rootPathOrId);
      workspace = this.sessionStore.upsertWorkspace(normalized);
    }
    const workspaceCache = this.ensureWorkspaceCacheById(workspace.id);
    const currentSession =
      workspaceCache.sessions.find((session) => session.id === workspaceCache.currentSessionId) ??
      workspaceCache.sessions[0];
    this.replaceCachedWorkspace(workspace);
    this.workspaceRegistryStore.upsertWorkspace(workspace, {
      open: true,
      moveToFront: true
    });
    this.workspaceRegistryStore.setActive(workspace.id, currentSession?.id ?? null);
    if (currentSession) {
      this.maybeResumeWorkspaceSession(workspace, currentSession);
    }
    this.recoverBackgroundSubagents(workspace, workspaceCache.tasks);
    return this.buildAppStateSnapshot();
  }

  createSessionForApp(input: CreateSessionInput): AppStateSnapshot {
    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    const workspace = this.getWorkspaceSnapshot(input.workspaceId, workspaceRoot);
    const initialModel = this.resolveModelForNewSession(input);
    const session = this.sessionStore.createSession(workspace, {
      title: input.title,
      parentSessionId: input.parentSessionId,
      kind: input.kind,
      taskId: input.taskId,
      modelId: initialModel.modelId,
      thinkingEffort: initialModel.thinkingEffort
    });
    this.upsertCachedSession(input.workspaceId, session);
    this.setCachedCurrentSessionId(input.workspaceId, session.id);
    this.workspaceRegistryStore.setActive(input.workspaceId, session.id);
    this.emitEvent({
      eventType: "session.created",
      workspaceId: input.workspaceId,
      payload: {
        session,
        sessions: this.ensureWorkspaceCacheById(input.workspaceId).sessions,
        skillLibrary: this.getSkillLibrarySnapshot(workspaceRoot),
        browserSession: this.getBrowserSessionSnapshot(workspaceRoot, input.workspaceId, session.id)
      }
    });
    return this.buildAppStateSnapshot();
  }

  updateSessionModelForApp(input: UpdateSessionModelInput): AppStateSnapshot {
    const session = this.sessionStore.getSession(input.workspaceId, input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    if (this.runningSessions.has(input.sessionId)) {
      throw new Error("当前会话正在执行中，请等待完成或终止后再切换模型。");
    }

    const appSettings = this.getAppSettings();
    const targetModel = appSettings.models.find((candidate) => candidate.id === input.modelId);
    if (!targetModel || !isModelConfigValid(targetModel)) {
      throw new Error(`所选模型不存在或配置不完整: ${input.modelId}`);
    }

    const thinkingEffort = resolveThinkingEffortForModel(targetModel, input.thinkingEffort);
    const nextContextUsage = session.contextUsage
      ? {
          usedTokens: session.contextUsage.usedTokens,
          limitTokens: targetModel.contextWindowTokens,
          usagePercent:
            targetModel.contextWindowTokens > 0
              ? (session.contextUsage.usedTokens / targetModel.contextWindowTokens) * 100
              : 0,
          reservedOutputTokens: targetModel.maxOutputTokens,
          effectiveWindowTokens: Math.max(
            1_024,
            targetModel.contextWindowTokens - targetModel.maxOutputTokens
          )
        }
      : session.contextUsage;

    const updatedSession = this.sessionStore.updateSession(input.workspaceId, input.sessionId, {
      modelId: targetModel.id,
      thinkingEffort,
      ...(nextContextUsage !== undefined ? { contextUsage: nextContextUsage } : {})
    });
    this.upsertCachedSession(input.workspaceId, updatedSession);
    this.emitEvent({
      eventType: "session.updated",
      workspaceId: input.workspaceId,
      payload: { session: updatedSession }
    });
    if (updatedSession.kind === "primary" && updatedSession.sessionOrigin !== "automation") {
      this.updateAppSettings({
        lastUsedModelId: targetModel.id,
        lastUsedThinkingEffort: thinkingEffort
      });
    }
    return this.buildAppStateSnapshot();
  }

  renameSessionForApp(input: RenameSessionInput): AppStateSnapshot {
    const title = input.title.trim();
    if (!title) {
      throw new Error("Session title is required.");
    }
    if (title.length > 80) {
      throw new Error("Session title must be 80 characters or fewer.");
    }

    const session = this.sessionStore.updateSession(input.workspaceId, input.sessionId, {
      title,
      titleSource: "manual"
    });
    this.upsertCachedSession(input.workspaceId, session);
    this.emitEvent({
      eventType: "session.updated",
      workspaceId: input.workspaceId,
      payload: { session }
    });
    return this.buildAppStateSnapshot();
  }

  selectSessionForApp(input: SelectSessionInput): AppStateSnapshot {
    this.sessionStore.selectSession(input.workspaceId, input.sessionId);
    this.setCachedCurrentSessionId(input.workspaceId, input.sessionId);
    this.getCachedMessages(input.workspaceId, input.sessionId);
    this.workspaceRegistryStore.setActive(input.workspaceId, input.sessionId);
    return this.buildAppStateSnapshot();
  }

  closeWorkspaceForApp(input: CloseWorkspaceInput): AppStateSnapshot {
    const currentSessionId = this.sessionStore.getCurrentSessionId(input.workspaceId);
    if (currentSessionId) {
      void this.browserSessionManager.close(input.workspaceId, input.workspaceId, currentSessionId);
    }
    this.workspaceRegistryStore.closeWorkspace(input.workspaceId);
    this.dropWorkspaceCache(input.workspaceId);
    return this.buildAppStateSnapshot();
  }

  deleteSessionForApp(input: DeleteSessionInput): AppStateSnapshot {
    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    const registryState = this.workspaceRegistryStore.read();
    const session = this.sessionStore.getSession(input.workspaceId, input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    if (this.runningSessions.has(input.sessionId)) {
      throw new Error("The session is still running. Wait for the current turn to finish.");
    }

    const descendants = this.collectDescendantSidechainSessions(input.workspaceId, input.sessionId);
    const runningDescendants = descendants.filter((child) => this.runningSessions.has(child.id));
    const runningVisibleSubagents = runningDescendants.filter(
      (child) => !this.isInternalMemoryExtractionSession(input.workspaceId, child)
    );
    if (runningVisibleSubagents.length > 0) {
      throw new Error("This session has running subagent tasks. Wait for them to finish or cancel them first.");
    }

    // 仅存在后台静默运行的内部 memory-extractor 子会话时，自动中止并随父会话一起级联清理，不阻塞用户删除
    const runningInternalExtractors = runningDescendants.filter((child) =>
      this.isInternalMemoryExtractionSession(input.workspaceId, child)
    );
    for (const extractorSession of runningInternalExtractors) {
      const cancelReason = "Cancelled because parent session was deleted.";
      if (extractorSession.taskId) {
        try {
          this.cancelTask({
            workspaceRoot: input.workspaceId,
            taskId: extractorSession.taskId,
            reason: cancelReason
          });
        } catch {
          // ignore if task already removed or terminal
        }
      }
      if (this.runningSessions.has(extractorSession.id)) {
        this.requestSessionCancellation(extractorSession.id, cancelReason);
      }
      this.denyPendingToolApprovalsForSession(extractorSession.id);
      void bashProcessManager.killAllForSession(extractorSession.id);
    }

    // 按“后代子会话 -> 父会话”顺序级联删除，避免先删父目录导致元数据丢失或残留孤儿子会话
    const sessionsToDelete = [...descendants, session];
    for (const targetSession of sessionsToDelete) {
      void this.browserSessionManager.close(input.workspaceId, input.workspaceId, targetSession.id);
      void bashProcessManager.killAllForSession(targetSession.id);

      this.taskStore.deleteTasksForSession(input.workspaceId, targetSession.id);
      if (this.sessionStore.getSession(input.workspaceId, targetSession.id)) {
        this.sessionStore.deleteSession(input.workspaceId, targetSession.id);
      }
      for (const key of this.ensuredSessionDirs.keys()) {
        if (key.includes(targetSession.id)) {
          this.ensuredSessionDirs.delete(key);
        }
      }
      this.workspaceRegistryStore.removeSessionReferences(input.workspaceId, targetSession.id);
      this.removeCachedSession(input.workspaceId, targetSession.id);
    }

    let visibleSessions = this.listWorkspaceSessions(input.workspaceId, true);
    let nextSessionId =
      this.sessionStore.getCurrentSessionId(input.workspaceId) ??
      this.workspaceRegistryStore.read().workspaces[input.workspaceId]?.lastActiveSessionId ??
      visibleSessions[0]?.id ??
      null;

    if (visibleSessions.length === 0) {
      const workspace = this.getWorkspaceSnapshot(input.workspaceId, workspaceRoot);
      nextSessionId = this.sessionStore.createSession(workspace).id;
      visibleSessions = this.listWorkspaceSessions(input.workspaceId, true);
    } else if (nextSessionId && visibleSessions.some((candidate) => candidate.id === nextSessionId)) {
      this.sessionStore.selectSession(input.workspaceId, nextSessionId);
    } else {
      nextSessionId = visibleSessions[0]?.id ?? null;
      if (nextSessionId) {
        this.sessionStore.selectSession(input.workspaceId, nextSessionId);
      }
    }

    if (registryState.lastActiveWorkspaceId === input.workspaceId) {
      this.workspaceRegistryStore.setActive(
        input.workspaceId,
        this.sessionStore.getCurrentSessionId(input.workspaceId)
      );
    }
    this.refreshWorkspaceCache(input.workspaceId);
    return this.buildAppStateSnapshot();
  }

  cancelSessionForApp(input: CancelSessionInput): AppStateSnapshot {
    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    const session = this.sessionStore.getSession(input.workspaceId, input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    if (!this.runningSessions.has(input.sessionId)) {
      throw new Error("The session is not currently running.");
    }

    const reason = input.reason?.trim() || "Stopped by user.";
    const linkedTask = session.taskId ? this.taskStore.getTask(input.workspaceId, session.taskId) : null;
    if (linkedTask?.kind === "subagent" && linkedTask.childSessionId === session.id) {
      this.cancelTask({
        workspaceRoot: input.workspaceId,
        taskId: linkedTask.id,
        reason
      });
      return this.buildAppStateSnapshot();
    }

    for (const subagentTask of this.listRunningSubagentTasksForParent(input.workspaceId, input.sessionId)) {
      this.cancelTask({
        workspaceRoot: input.workspaceId,
        taskId: subagentTask.id,
        reason
      });
    }

    this.requestSessionCancellation(input.sessionId, reason);
    this.denyPendingToolApprovalsForSession(input.sessionId);
    void bashProcessManager.killAllForSession(input.sessionId);
    return this.buildAppStateSnapshot();
  }

  private denyPendingToolApprovalsForSession(sessionId: string): void {
    for (const [approvalId, pending] of [...this.pendingToolApprovals.entries()]) {
      if (pending.sessionId === sessionId) {
        pending.resolve("deny");
        this.pendingToolApprovals.delete(approvalId);
      }
    }
  }

  resolveToolApprovalForApp(input: ResolveToolApprovalInput): void {
    const pending = this.pendingToolApprovals.get(input.approvalId);
    if (!pending) {
      return;
    }
    pending.resolve(input.decision);
  }

  async truncateSessionAndRetry(input: {
    workspaceId: string;
    sessionId: string;
    upToSequenceNo: number;
    newPrompt?: string;
    attachments?: import("@paopao/shared").PendingAttachmentInput[];
  }): Promise<SendMessageResult | null> {
    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    if (this.runningSessions.has(input.sessionId)) {
      throw new Error("The session is currently running. Please cancel or wait for it to finish first.");
    }
    const session = this.sessionStore.getSession(input.workspaceId, input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }

    const keptMessages = this.transcriptStore.truncateMessages(
      input.workspaceId,
      input.sessionId,
      input.upToSequenceNo
    );

    this.sessionMemoryStore.truncateMemory(
      input.workspaceId,
      input.sessionId,
      input.upToSequenceNo
    );

    this.taskStore.deleteTruncatedPlans(input.workspaceId, session.id, new Set(
      keptMessages.flatMap(message => message.kind === "tool_result" &&
        message.metadata?.toolName === "UpdatePlan" && message.promptId ? [message.promptId] : [])
    ));
    const lastMsg = keptMessages[keptMessages.length - 1];
    const latestKeptUserMessage = [...keptMessages]
      .reverse()
      .find(
        (message) =>
          message.role === "user" &&
          message.kind === "text" &&
          getTranscriptMessagePromptText(message).trim()
      );
    const remainingCompaction = this.transcriptStore.readCompaction(
      input.workspaceId,
      input.sessionId
    );
    const updatedSession = this.sessionStore.updateSession(input.workspaceId, input.sessionId, {
      latestUserPrompt: latestKeptUserMessage
        ? getTranscriptMessagePromptText(latestKeptUserMessage)
        : null,
      latestPromptId: latestKeptUserMessage?.promptId ?? null,
      latestToolCallId: null,
      latestToolName: null,
      lastMessageAt: lastMsg?.createdAt ?? session.createdAt,
      messageCount: keptMessages.length,
      compactedMessageCount: remainingCompaction?.upToSequenceNo ?? 0,
      ...(keptMessages.length === 0 ? { contextUsage: null } : {}),
      status: "idle"
    });
    this.upsertCachedSession(input.workspaceId, updatedSession);

    const workspace = this.getWorkspaceSnapshot(input.workspaceId, workspaceRoot);
    const workspaceCache = this.ensureWorkspaceCacheById(input.workspaceId);
    const sessions = workspaceCache.sessions;
    const currentSession = updatedSession;
    const tasks = this.listWorkspaceTasks(input.workspaceId, true);
    workspaceCache.tasks = tasks;

    this.emitEvent({
      eventType: "workspace.updated",
      workspaceId: input.workspaceId,
      payload: {
        workspace,
        currentSession,
        sessions,
        tasks,
        skillLibrary: this.getSkillLibrarySnapshot(workspace.rootPath),
        browserSession: this.getBrowserSessionSnapshot(workspace.rootPath, workspace.id, currentSession.id)
      }
    });

    const hasPrompt = Boolean(input.newPrompt && input.newPrompt.trim());
    const hasAttachments = Boolean(input.attachments && input.attachments.length > 0);
    if (hasPrompt || hasAttachments) {
      return this.appendUserMessageAndRun({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        content: input.newPrompt ? input.newPrompt.trim() : "",
        attachments: input.attachments
      });
    }

    return null;
  }

  reorderWorkspacesForApp(input: ReorderWorkspacesInput): AppStateSnapshot {
    this.workspaceRegistryStore.reorderWorkspaces(input.workspaceIds);
    return this.buildAppStateSnapshot();
  }

  setWorkspaceCollapsedForApp(input: SetWorkspaceCollapsedInput): AppStateSnapshot {
    this.workspaceRegistryStore.setWorkspaceUiState(input.workspaceId, {
      isCollapsed: input.isCollapsed
    });
    return this.buildAppStateSnapshot();
  }

  setWorkspaceOverflowExpandedForApp(input: SetWorkspaceOverflowExpandedInput): AppStateSnapshot {
    this.workspaceRegistryStore.setWorkspaceUiState(input.workspaceId, {
      isOverflowExpanded: input.isOverflowExpanded
    });
    return this.buildAppStateSnapshot();
  }

  setWorkspaceSessionListModeForApp(input: SetWorkspaceSessionListModeInput): AppStateSnapshot {
    this.workspaceRegistryStore.setWorkspaceUiState(input.workspaceId, {
      sessionListMode: input.sessionListMode
    });
    return this.buildAppStateSnapshot();
  }

  reloadSkillsForApp(input: ReloadSkillsInput = {}): AppStateSnapshot {
    const workspaceRoot = input.workspaceId ? this.getWorkspaceRoot(input.workspaceId) : this.buildAppStateSnapshot().workspace?.rootPath ?? null;
    this.skillCatalogService.reload(workspaceRoot);
    this.emitSkillLibraryUpdated(workspaceRoot, input.workspaceId ?? null);
    return this.buildAppStateSnapshot();
  }

  importSkillForApp(input: ImportSkillInput): AppStateSnapshot {
    const activeWorkspace = this.buildAppStateSnapshot().workspace;
    const workspaceRoot = input.workspaceId ? this.getWorkspaceRoot(input.workspaceId) : activeWorkspace?.rootPath ?? null;
    if (!input.sourcePath) {
      throw new Error("sourcePath is required.");
    }
    this.skillCatalogService.importSkill({
      workspaceRoot: workspaceRoot ?? null,
      sourcePath: input.sourcePath,
      scope: "user"
    });
    this.emitSkillLibraryUpdated(workspaceRoot ?? null, input.workspaceId ?? null);
    return this.buildAppStateSnapshot();
  }

  exportSkillForApp(input: ExportSkillInput): AppStateSnapshot {
    const workspaceRoot = input.workspaceId ? this.getWorkspaceRoot(input.workspaceId) : this.buildAppStateSnapshot().workspace?.rootPath ?? null;
    if (!input.destinationPath) {
      throw new Error("destinationPath is required.");
    }
    this.skillCatalogService.exportSkill({
      workspaceRoot: workspaceRoot ?? null,
      skillId: input.skillId,
      destinationPath: input.destinationPath
    });
    return this.buildAppStateSnapshot();
  }

  openWorkspace(rootPath: string): OpenWorkspaceResult {
    const normalizedRootPath = path.resolve(rootPath);
    const memoryMigration = this.memoryStore.migrateProjectMemoryToV2(normalizedRootPath);
    if (memoryMigration.migrated) {
      this.logger.info(
        {
          rootPath: normalizedRootPath,
          migratedTopicCount: memoryMigration.migratedTopicCount,
          schemaVersion: memoryMigration.schemaVersion
        },
        "Workspace project memory migrated to v2"
      );
    }
    const workspace = this.sessionStore.upsertWorkspace(normalizedRootPath);
    void this.mcpClientHost.ensureLoaded(normalizedRootPath).catch((error) => {
      this.logger.warn({ err: error, workspaceRoot: normalizedRootPath }, "Failed to preload MCP servers on workspace open");
    });
    const workspaceCache = this.ensureWorkspaceCache(normalizedRootPath);
    const currentSession =
      workspaceCache.sessions.find((session) => session.id === workspaceCache.currentSessionId) ??
      workspaceCache.sessions[0];
    const sessions = workspaceCache.sessions;
    const tasks = workspaceCache.tasks;
    const messages = this.getCachedMessages(workspace.id, currentSession.id);

    this.replaceCachedWorkspace(workspace);
    this.emitEvent({
      eventType: "workspace.updated",
      workspaceId: workspace.id,
      payload: {
        workspace,
        currentSession,
        sessions,
        tasks,
        skillLibrary: this.getSkillLibrarySnapshot(workspace.rootPath),
        browserSession: this.getBrowserSessionSnapshot(workspace.rootPath, workspace.id, currentSession.id)
      }
    });

    if (!this.runningSessions.has(currentSession.id) && this.shouldResumeSession(currentSession)) {
      void this.runSession({
        workspace,
        sessionId: currentSession.id,
        initialUserPrompt:
          currentSession.latestUserPrompt ?? this.inferLatestUserPrompt(workspace.id, currentSession.id),
        promptId: currentSession.latestPromptId ?? createId("prompt"),
        resumeReason: "workspace_reopen"
      });
    }

    this.recoverBackgroundSubagents(workspace, tasks);

    return {
      workspace,
      currentSession,
      sessions,
      tasks,
      messages
    };
  }

  createSession(input: CreateSessionInput): CreateSessionResult {
    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    const workspace = this.getWorkspaceSnapshot(input.workspaceId, workspaceRoot);
    const initialModel = this.resolveModelForNewSession(input);
    const session = this.sessionStore.createSession(workspace, {
      title: input.title,
      parentSessionId: input.parentSessionId,
      kind: input.kind,
      taskId: input.taskId,
      modelId: initialModel.modelId,
      thinkingEffort: initialModel.thinkingEffort
    });
    this.upsertCachedSession(input.workspaceId, session);
    this.setCachedCurrentSessionId(input.workspaceId, session.id);
    const sessions = this.ensureWorkspaceCacheById(input.workspaceId).sessions;

    this.emitEvent({
      eventType: "session.created",
      workspaceId: input.workspaceId,
      payload: {
        session,
        sessions,
        skillLibrary: this.getSkillLibrarySnapshot(workspaceRoot),
        browserSession: this.getBrowserSessionSnapshot(workspaceRoot, input.workspaceId, session.id)
      }
    });

    this.emitEvent({
      eventType: "session.selected",
      workspaceId: input.workspaceId,
      payload: {
        session,
        sessions,
        messages: [],
        skillLibrary: this.getSkillLibrarySnapshot(workspaceRoot),
        browserSession: this.getBrowserSessionSnapshot(workspaceRoot, input.workspaceId, session.id)
      }
    });

    return {
      session,
      sessions,
      messages: []
    };
  }

  selectSession(input: SelectSessionInput): SelectSessionResult {
    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    const session = this.sessionStore.selectSession(workspaceRoot, input.sessionId);
    this.setCachedCurrentSessionId(input.workspaceId, input.sessionId);
    const sessions = this.ensureWorkspaceCacheById(input.workspaceId).sessions;
    const messages = this.getCachedMessages(input.workspaceId, input.sessionId);

    this.emitEvent({
      eventType: "session.selected",
      workspaceId: input.workspaceId,
      payload: {
        session,
        sessions,
        messages,
        skillLibrary: this.getSkillLibrarySnapshot(workspaceRoot),
        browserSession: this.getBrowserSessionSnapshot(workspaceRoot, input.workspaceId, input.sessionId)
      }
    });

    return {
      session,
      sessions,
      messages
    };
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    return this.appendUserMessageAndRun(input);
  }

  async continueSession(input: ContinueSessionInput): Promise<ContinueSessionResult> {
    return this.appendUserMessageAndRun(input);
  }

  getAppSettings(): AppSettings {
    return this.appSettingsStore.read();
  }

  updateAppSettings(input: Partial<AppSettings>): AppSettings {
    const next = this.appSettingsStore.write(input);
    this.emitEvent({
      eventType: "settings.updated",
      workspaceId: null,
      payload: { appSettings: next }
    });
    return next;
  }

  private resolveModelForNewSession(input: {
    modelId?: string | null;
    thinkingEffort?: ThinkingEffort | null;
  }): {
    modelId: string | null;
    thinkingEffort: ThinkingEffort | null;
  } {
    const appSettings = this.getAppSettings();
    if (input.modelId) {
      const resolved = resolveEffectiveModelForSession(appSettings, {
        modelId: input.modelId,
        thinkingEffort: input.thinkingEffort ?? null
      });
      return {
        modelId: resolved?.model.id ?? null,
        thinkingEffort: resolved?.thinkingEffort ?? null
      };
    }

    const initial = resolveInitialModelForNewSession(appSettings);
    return {
      modelId: initial?.model.id ?? null,
      thinkingEffort: initial?.thinkingEffort ?? null
    };
  }

  readCustomInstructionsPreview(): CustomInstructionsPreviewSnapshot {
    return this.customInstructionsManager.getPreview();
  }

  ensureCustomInstructionsFile(): string {
    return this.customInstructionsManager.ensureInstructionsFile();
  }

  createAutomation(input: CreateAutomationInput): AutomationSnapshot {
    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    return this.automationStore.createAutomation({
      workspaceId: input.workspaceId,
      workspaceRoot,
      name: input.name,
      prompt: input.prompt,
      kind: "heartbeat",
      schedule: input.schedule,
      status: input.status,
      sessionStrategy: "new_session"
    });
  }

  createAutomationForApp(input: CreateAutomationInput): AutomationSnapshot {
    return this.createAutomation(input);
  }

  updateAutomation(input: UpdateAutomationInput): AutomationSnapshot {
    const current = this.automationStore.getAutomation(input.automationId);
    if (!current) {
      throw new Error(`Automation not found: ${input.automationId}`);
    }

    return this.automationStore.updateAutomation(input.automationId, {
      name: input.name,
      prompt: input.prompt,
      schedule: input.schedule,
      status: input.status,
      sessionStrategy: "new_session"
    });
  }

  updateAutomationForApp(input: UpdateAutomationInput): AutomationSnapshot {
    return this.updateAutomation(input);
  }

  deleteAutomation(input: DeleteAutomationInput): void {
    const current = this.automationStore.getAutomation(input.automationId);
    if (!current) {
      throw new Error(`Automation not found: ${input.automationId}`);
    }
    this.automationStore.deleteAutomation(input.automationId);
  }

  deleteAutomationForApp(input: DeleteAutomationInput): void {
    this.deleteAutomation(input);
  }

  getAutomation(input: GetAutomationInput): AutomationSnapshot | null {
    return this.automationStore.getAutomation(input.automationId);
  }

  getAutomationForApp(input: GetAutomationInput): AutomationSnapshot | null {
    return this.getAutomation(input);
  }

  listAutomations(input?: ListAutomationsInput): AutomationSnapshot[] {
    const workspaceId = input?.workspaceId ?? null;
    return this.automationStore
      .listAutomations()
      .filter((automation) => !workspaceId || automation.workspaceId === workspaceId);
  }

  listAutomationsForApp(input?: ListAutomationsInput): AutomationSnapshot[] {
    return this.listAutomations(input);
  }

  listAutomationRuns(input: GetAutomationInput): AutomationRunSnapshot[] {
    return this.automationStore.listRuns(input.automationId);
  }

  listAutomationRunsForApp(input: GetAutomationInput): AutomationRunSnapshot[] {
    return this.listAutomationRuns(input);
  }

  async triggerAutomationNow(automationId: string): Promise<AutomationRunSnapshot> {
    const automation = this.automationStore.getAutomation(automationId);
    if (!automation) {
      throw new Error(`Automation not found: ${automationId}`);
    }
    if (this.runningAutomationIds.has(automation.id)) {
      throw new Error(`Automation "${automation.name}" is already running.`);
    }
    return await this.executeAutomation(automation, "manual");
  }

  async triggerAutomationNowForApp(input: TriggerAutomationInput): Promise<AutomationRunSnapshot> {
    return await this.triggerAutomationNow(input.automationId);
  }

  async listWorkspaceDirectoryForApp(input: ListWorkspaceDirectoryInput): Promise<ListWorkspaceDirectoryResult> {
    const workspace = this.sessionStore.getWorkspace(input.workspaceId);
    const workspaceFolders = workspace?.folders ?? [];
    const defaultRoot = this.getOpenWorkspaceRoot(input.workspaceId);

    // If no dirPath is specified and there are multiple folders, return root folders as top-level entries
    if (!input.dirPath && workspaceFolders.length > 1) {
      return {
        entries: workspaceFolders.map((f) => ({
          name: f.name || path.basename(f.path),
          path: f.path,
          isDirectory: true
        }))
      };
    }

    const baseDir = defaultRoot || (workspaceFolders[0]?.path ?? "");
    if (!baseDir && !input.dirPath) {
      return { entries: [] };
    }

    const targetDir = input.dirPath
      ? (path.isAbsolute(input.dirPath) ? input.dirPath : path.resolve(baseDir, input.dirPath))
      : baseDir;

    // Security check: targetDir must be inside at least one of the workspace folders or defaultRoot
    const allowedRoots = Array.from(new Set([
      ...(defaultRoot ? [defaultRoot] : []),
      ...workspaceFolders.map((f) => f.path)
    ].filter(Boolean)));

    const isInsideAllowedRoot = allowedRoots.some((root) => {
      const rel = path.relative(root, targetDir);
      return !rel.startsWith("..") && !path.isAbsolute(rel);
    });

    if (!isInsideAllowedRoot && allowedRoots.length > 0) {
      throw new Error("Access denied: Cannot read outside workspace roots.");
    }

    try {
      const dirents = await fs.promises.readdir(targetDir, { withFileTypes: true });
      const entries = dirents
        .filter((dirent) => !dirent.name.startsWith(".git") && !dirent.name.startsWith(".DS_Store"))
        .map((dirent) => ({
          name: dirent.name,
          path: input.dirPath ? path.join(input.dirPath, dirent.name) : dirent.name,
          isDirectory: dirent.isDirectory()
        }));

      return { entries };
    } catch (error) {
      this.logger.error({ err: error, targetDir }, "Failed to list workspace directory");
      return { entries: [] };
    }
  }

  async listCapabilityManifests(): Promise<RuntimeCapabilityManifest[]> {
    return [this.webFetchService.getManifest()];
  }

  getOpenWorkspaceRoot(workspaceId: string): string | null {
    return this.resolveWorkspaceRoot(workspaceId);
  }

  getAttachmentStoragePath(input: OpenAttachmentInput | SaveAttachmentInput): string {
    const attachment = this.resolveAttachmentOrThrow(input.workspaceId, input.sessionId, input.assetId);
    return attachment.storagePath;
  }

  private async appendUserMessageAndRun(input: {
    workspaceId: string;
    sessionId: string;
    content: string;
    attachments?: import("@paopao/shared").PendingAttachmentInput[];
    awaitCompletion?: boolean;
  }): Promise<SendMessageResult> {
    const content = input.content.trim();
    const normalizedAttachments = input.attachments ?? [];
    if (!content && normalizedAttachments.length === 0) {
      throw new Error("Message content or attachments are required.");
    }

    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    if (this.runningSessions.has(input.sessionId)) {
      throw new Error("The session is still running. Wait for the current turn to finish.");
    }

    const session = this.sessionStore.getSession(input.workspaceId, input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }

    let effectiveSession = session;
    if (effectiveSession.kind === "primary" && effectiveSession.sessionOrigin !== "automation") {
      const appSettings = this.getAppSettings();
      const hadBoundModel = Boolean(effectiveSession.modelId);
      const resolved = resolveEffectiveModelForSession(appSettings, effectiveSession);
      if (resolved) {
        if (
          effectiveSession.modelId !== resolved.model.id ||
          (effectiveSession.thinkingEffort ?? null) !== resolved.thinkingEffort
        ) {
          effectiveSession = this.sessionStore.updateSession(input.workspaceId, input.sessionId, {
            modelId: resolved.model.id,
            thinkingEffort: resolved.thinkingEffort
          });
        }
        if (
          (!hadBoundModel || !appSettings.lastUsedModelId) &&
          (appSettings.lastUsedModelId !== resolved.model.id ||
            appSettings.lastUsedThinkingEffort !== resolved.thinkingEffort)
        ) {
          this.updateAppSettings({
            lastUsedModelId: resolved.model.id,
            lastUsedThinkingEffort: resolved.thinkingEffort
          });
        }
      }
    }
    const attachments = normalizedAttachments.map((attachment) => {
      if (attachment.kind === "local_file") {
        return this.attachmentStore.importLocalFile({
          rootPath: input.workspaceId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          localPath: attachment.localPath,
          originalName: attachment.originalName,
          mimeType: attachment.mimeType,
          source: "user_upload"
        });
      }

      return this.attachmentStore.importInlineData({
        rootPath: input.workspaceId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        bytesBase64: attachment.bytesBase64,
        source: "clipboard_paste"
      });
    });

    const attachmentPromptSummary =
      buildAttachmentPromptSummary(attachments, {
        label: "Attachments"
      }) ?? "";
    const userPromptForRuntime =
      [content, attachmentPromptSummary].filter((value) => value.trim().length > 0).join("\n\n");

    if (
      effectiveSession.titleSource !== "manual" &&
      effectiveSession.messageCount === 0
    ) {
      const autoTitleSeed =
        content ||
        attachments.map((attachment) => attachment.name).join(", ");
      const autoTitledSession = this.sessionStore.updateSession(input.workspaceId, input.sessionId, {
        title: deriveAutoSessionTitle(autoTitleSeed),
        titleSource: "auto"
      });
      effectiveSession = autoTitledSession;
      this.upsertCachedSession(input.workspaceId, autoTitledSession);
      this.emitEvent({
        eventType: "session.updated",
        workspaceId: input.workspaceId,
        payload: { session: autoTitledSession }
      });
    }

    const queuedSession = this.sessionStore.updateSession(input.workspaceId, input.sessionId, {
      status: session.status === "waiting_user" ? "retrying" : "querying_model"
    });
    this.emitEvent({
      eventType: "session.updated",
      workspaceId: input.workspaceId,
      payload: { session: queuedSession }
    });

    const message = this.transcriptStore.appendMessage(input.workspaceId, input.sessionId, {
      role: "user",
      kind: "text",
      contentText: content,
      attachments,
      isSidechain: effectiveSession.kind === "sidechain",
      taskId: effectiveSession.taskId,
      promptId: createId("prompt")
    });
    const updatedSession = this.sessionStore.updateSession(input.workspaceId, input.sessionId, {
      latestUserPrompt: userPromptForRuntime,
      latestPromptId: message.promptId ?? null,
      lastMessageAt: message.createdAt,
      messageCount: message.sequenceNo
    });
    this.upsertCachedSession(input.workspaceId, updatedSession);
    this.emitEvent({
      eventType: "session.updated",
      workspaceId: input.workspaceId,
      payload: { session: updatedSession }
    });
    this.emitEvent({
      eventType: "session.message.created",
      workspaceId: input.workspaceId,
      payload: {
        sessionId: input.sessionId,
        message
      }
    });

    const runPromise = this.runSession({
      workspace: this.getWorkspaceSnapshot(input.workspaceId, workspaceRoot),
      sessionId: input.sessionId,
      initialUserPrompt: userPromptForRuntime,
      promptId: message.promptId ?? createId("prompt"),
      resumeReason: "fresh_user_message"
    });
    if (input.awaitCompletion) {
      await runPromise;
    } else {
      void runPromise;
    }

    return {
      session: updatedSession,
      message
    };
  }

  private resolveAttachmentOrThrow(
    workspaceId: string,
    sessionId: string,
    assetId: string
  ): AttachmentAssetSnapshot {
    const attachment = this.attachmentStore.readAttachment(workspaceId, sessionId, assetId);
    if (!attachment) {
      throw new Error(`Attachment not found: ${assetId}`);
    }
    return attachment;
  }

  private getWorkspaceRoot(workspaceId: string): string {
    const cachedRoot = this.workspaceRoots.get(workspaceId);
    if (cachedRoot !== undefined) {
      return cachedRoot;
    }

    const workspace = this.sessionStore.getWorkspace(workspaceId);
    if (workspace) {
      const root = workspace.rootPath || (workspace.folders?.[0]?.path ?? "");
      this.workspaceRoots.set(workspaceId, root);
      return root;
    }

    const registryWorkspace = this.workspaceRegistryStore.read().workspaces[workspaceId];
    if (registryWorkspace) {
      const root = registryWorkspace.rootPath ?? "";
      this.workspaceRoots.set(workspaceId, root);
      return root;
    }

    throw new Error(`Workspace is not open: ${workspaceId}`);
  }

  private sortSessions(sessions: SessionSnapshot[]): SessionSnapshot[] {
    return [...sessions].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  private sortTasks(tasks: TaskSnapshot[]): TaskSnapshot[] {
    return [...tasks].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  private shouldExposeTask(task: TaskSnapshot): boolean {
    return task.kind !== "subagent" || task.subagent?.agentType !== "memory-extractor";
  }

  private isInternalMemoryExtractionSession(rootPath: string, session: SessionSnapshot): boolean {
    if (session.sessionOrigin === "internal") {
      return true;
    }
    if (session.kind !== "sidechain" || !session.parentSessionId) {
      return false;
    }

    const metadata = this.subagentStore.readMetadata(rootPath, session.parentSessionId, session.id);
    if (metadata?.agentType === "memory-extractor") {
      return true;
    }
    // 向后兼容：已遗留在磁盘上的历史孤儿 memory-extractor 会话（父目录已被删导致 metadata 丢失）
    if (
      !metadata &&
      !this.sessionStore.getSession(rootPath, session.parentSessionId) &&
      session.title.startsWith("Memory extraction:")
    ) {
      return true;
    }
    return false;
  }

  private collectDescendantSidechainSessions(rootPath: string, rootSessionId: string): SessionSnapshot[] {
    const allSessions = this.sessionStore.listSessions(rootPath);
    const childrenByParentId = new Map<string, SessionSnapshot[]>();
    for (const candidate of allSessions) {
      if (candidate.kind !== "sidechain" || !candidate.parentSessionId) {
        continue;
      }
      const siblings = childrenByParentId.get(candidate.parentSessionId) ?? [];
      siblings.push(candidate);
      childrenByParentId.set(candidate.parentSessionId, siblings);
    }

    const visited = new Set<string>([rootSessionId]);
    const queue: string[] = [rootSessionId];
    const discovered: SessionSnapshot[] = [];

    while (queue.length > 0) {
      const currentParentId = queue.shift()!;
      const children = childrenByParentId.get(currentParentId) ?? [];
      for (const child of children) {
        if (visited.has(child.id)) {
          continue;
        }
        visited.add(child.id);
        discovered.push(child);
        queue.push(child.id);
      }
    }

    // 反转确保深层后代先被删除，避免先删中间父节点导致子元数据提前丢失
    return discovered.reverse();
  }

  private shouldExposeSession(rootPath: string, session: SessionSnapshot): boolean {
    return !this.isInternalMemoryExtractionSession(rootPath, session);
  }

  private buildSubagentTaskSnapshot(metadata: SubagentMetadata | null): SubagentTaskSnapshot | null {
    if (!metadata) {
      return null;
    }

    const handoff = metadata.handoff
      ? {
          summary: metadata.handoff.summary,
          status: metadata.handoff.status,
          changedFiles: metadata.handoff.changedFiles,
          verification: metadata.handoff.verification,
          riskLevel: metadata.handoff.riskLevel,
          riskNotes: metadata.handoff.errors.length > 0 ? metadata.handoff.errors.join("\n") : null,
          requiresAction: metadata.handoff.status === "requires_action"
        }
      : null;

    return {
      agentType: metadata.agentType,
      description: metadata.description ?? null,
      reason: metadata.reason ?? null,
      expectedOutput: metadata.expectedOutput ?? null,
      acceptanceCriteria: metadata.acceptanceCriteria ?? [],
      outputContract: metadata.outputContract ?? [],
      readOnly: metadata.readOnly ?? false,
      contextMode: metadata.contextMode ?? null,
      executionMode: metadata.executionMode ?? null,
      lifecycleStatus: metadata.status ?? null,
      startedAt: metadata.startedAt ?? null,
      completedAt: metadata.completedAt ?? null,
      parentNotifiedAt: metadata.parentNotifiedAt ?? null,
      allowedTools: metadata.allowedTools ?? [],
      handoff
    };
  }

  private enrichTaskForSnapshot(rootPath: string, task: TaskSnapshot): TaskSnapshot {
    if (task.kind !== "subagent" || !task.childSessionId) {
      return task.subagent === undefined ? task : { ...task, subagent: null };
    }

    const metadata = this.subagentStore.readMetadata(rootPath, task.sessionId, task.childSessionId);
    return {
      ...task,
      subagent: this.buildSubagentTaskSnapshot(metadata)
    };
  }

  private enrichTaskForEvent(workspaceId: string, task: TaskSnapshot): TaskSnapshot {
    return this.enrichTaskForSnapshot(workspaceId, task);
  }

  private listWorkspaceTasks(rootPath: string, visibleOnly = false): TaskSnapshot[] {
    const tasks = this.taskStore
      .listTasks(rootPath)
      .map((task) => this.enrichTaskForSnapshot(rootPath, task));
    return this.sortTasks(visibleOnly ? tasks.filter((task) => this.shouldExposeTask(task)) : tasks);
  }

  private listWorkspaceSessions(rootPath: string, visibleOnly = false): SessionSnapshot[] {
    const sessions = this.sessionStore.listSessions(rootPath);
    return this.sortSessions(
      visibleOnly ? sessions.filter((session) => this.shouldExposeSession(rootPath, session)) : sessions
    );
  }

  private resolveWorkspaceRoot(workspaceId: string): string | null {
    const cachedRoot = this.workspaceRoots.get(workspaceId);
    if (cachedRoot !== undefined) {
      return cachedRoot;
    }

    const workspace = this.sessionStore.getWorkspace(workspaceId);
    if (workspace) {
      const root = workspace.rootPath || (workspace.folders?.[0]?.path ?? "");
      this.workspaceRoots.set(workspaceId, root);
      return root;
    }

    const registryWorkspace = this.workspaceRegistryStore.read().workspaces[workspaceId];
    if (registryWorkspace) {
      const root = registryWorkspace.rootPath ?? "";
      this.workspaceRoots.set(workspaceId, root);
      return root;
    }

    return null;
  }

  private ensureWorkspaceCache(rootPath: string): WorkspaceCache {
    const workspaceId = workspaceIdFromRoot(rootPath);
    const cached = this.workspaceCache.get(workspaceId);
    if (cached) {
      this.workspaceRoots.set(workspaceId, cached.rootPath);
      return cached;
    }

    const workspace = this.sessionStore.upsertWorkspace(rootPath);
    const currentSession = this.sessionStore.getOrCreateLatestSession(workspace);
    const sessions = this.listWorkspaceSessions(rootPath, true);
    const cache: WorkspaceCache = {
      rootPath: workspace.rootPath,
      workspace,
      currentSessionId: this.sessionStore.getCurrentSessionId(rootPath) ?? currentSession.id,
      sessions,
      tasks: this.listWorkspaceTasks(rootPath, true)
    };

    this.workspaceRoots.set(workspace.id, workspace.rootPath);
    this.workspaceCache.set(workspace.id, cache);
    return cache;
  }

  private ensureWorkspaceCacheById(workspaceId: string): WorkspaceCache {
    const cached = this.workspaceCache.get(workspaceId);
    if (cached) {
      return cached;
    }

    const workspace = this.sessionStore.getWorkspace(workspaceId);
    if (workspace) {
      const currentSession = this.sessionStore.getOrCreateLatestSession(workspace);
      const sessions = this.listWorkspaceSessions(workspace.id, true);
      const cache: WorkspaceCache = {
        rootPath: workspace.rootPath,
        workspace,
        currentSessionId: this.sessionStore.getCurrentSessionId(workspace.id) ?? currentSession.id,
        sessions,
        tasks: this.listWorkspaceTasks(workspace.id, true)
      };
      this.workspaceRoots.set(workspace.id, workspace.rootPath);
      this.workspaceCache.set(workspace.id, cache);
      return cache;
    }

    const rootPath = this.resolveWorkspaceRoot(workspaceId);
    if (!rootPath) {
      throw new Error("Workspace is not open.");
    }

    return this.ensureWorkspaceCache(rootPath);
  }

  private refreshWorkspaceCache(workspaceId: string): WorkspaceCache {
    const cached = this.ensureWorkspaceCacheById(workspaceId);
    const currentSession =
      this.sessionStore.getOrCreateLatestSession(cached.workspace) ??
      cached.sessions[0];
    const nextSessions = this.listWorkspaceSessions(workspaceId, true);
    const nextCache: WorkspaceCache = {
      ...cached,
      currentSessionId: this.sessionStore.getCurrentSessionId(workspaceId) ?? currentSession.id,
      sessions: nextSessions,
      tasks: this.listWorkspaceTasks(workspaceId, true)
    };

    this.workspaceCache.set(workspaceId, nextCache);
    return nextCache;
  }

  private replaceCachedWorkspace(workspace: WorkspaceSnapshot): void {
    const cached = this.workspaceCache.get(workspace.id);
    if (!cached) {
      this.workspaceCache.set(workspace.id, {
        rootPath: workspace.rootPath,
        workspace,
        currentSessionId: null,
        sessions: [],
        tasks: []
      });
    } else {
      this.workspaceCache.set(workspace.id, {
        ...cached,
        rootPath: workspace.rootPath,
        workspace
      });
    }
    this.workspaceRoots.set(workspace.id, workspace.rootPath);
  }

  private setCachedCurrentSessionId(workspaceId: string, sessionId: string | null): void {
    const cached = this.ensureWorkspaceCacheById(workspaceId);
    this.workspaceCache.set(workspaceId, {
      ...cached,
      currentSessionId: sessionId
    });
  }

  private upsertCachedSession(workspaceId: string, session: SessionSnapshot): void {
    const cached = this.ensureWorkspaceCacheById(workspaceId);
    if (!this.shouldExposeSession(workspaceId, session)) {
      this.workspaceCache.set(workspaceId, {
        ...cached,
        sessions: cached.sessions.filter((candidate) => candidate.id !== session.id)
      });
      return;
    }
    const existingIndex = cached.sessions.findIndex((candidate) => candidate.id === session.id);
    const sessions =
      existingIndex === -1
        ? this.sortSessions([session, ...cached.sessions])
        : this.sortSessions(
            cached.sessions.map((candidate, index) => (index === existingIndex ? session : candidate))
          );

    this.workspaceCache.set(workspaceId, {
      ...cached,
      sessions,
      currentSessionId: cached.currentSessionId === null ? session.id : cached.currentSessionId
    });
  }

  private removeCachedSession(workspaceId: string, sessionId: string): void {
    const cached = this.ensureWorkspaceCacheById(workspaceId);
    this.workspaceCache.set(workspaceId, {
      ...cached,
      currentSessionId: cached.currentSessionId === sessionId ? null : cached.currentSessionId,
      sessions: cached.sessions.filter((session) => session.id !== sessionId),
      tasks: cached.tasks.map((task) =>
        task.childSessionId === sessionId ? { ...task, childSessionId: null } : task
      )
    });
  }

  private upsertCachedTask(workspaceId: string, task: TaskSnapshot): void {
    const cached = this.ensureWorkspaceCacheById(workspaceId);
    const taskSnapshot = this.enrichTaskForEvent(workspaceId, task);
    const existingIndex = cached.tasks.findIndex((candidate) => candidate.id === taskSnapshot.id);
    const tasks = this.shouldExposeTask(taskSnapshot)
      ? (
          existingIndex === -1
            ? this.sortTasks([taskSnapshot, ...cached.tasks])
            : this.sortTasks(cached.tasks.map((candidate, index) => (index === existingIndex ? taskSnapshot : candidate)))
        )
      : cached.tasks.filter((candidate) => candidate.id !== taskSnapshot.id);

    this.workspaceCache.set(workspaceId, {
      ...cached,
      tasks
    });
  }

  private getCachedMessages(workspaceId: string, sessionId: string): TranscriptMessageSnapshot[] {
    this.ensureWorkspaceCacheById(workspaceId);
    return [...this.transcriptStore.listMessages(workspaceId, sessionId)];
  }

  private dropWorkspaceCache(workspaceId: string): void {
    this.workspaceCache.delete(workspaceId);
    this.workspaceRoots.delete(workspaceId);
  }

  private getSkillLibrarySnapshot(
    workspaceRoot: string | null
  ): SkillLibrarySnapshot {
    return this.skillCatalogService.readLibrarySnapshot(workspaceRoot);
  }

  private emitSkillLibraryUpdated(
    workspaceRoot: string | null,
    workspaceId: string | null
  ): void {
    this.emitEvent({
      eventType: "skill.library.updated",
      workspaceId,
      payload: {
        skillLibrary: this.getSkillLibrarySnapshot(workspaceRoot)
      }
    });
  }

  private getBrowserSessionSnapshot(
    workspaceRoot: string | null,
    workspaceId: string | null,
    sessionId: string | null
  ): BrowserSessionSnapshot | null {
    if (!workspaceId || !sessionId) {
      return null;
    }

    return this.browserSessionManager.readSession(workspaceId, workspaceId, sessionId);
  }

  private emitBrowserSessionUpdated(
    workspaceId: string,
    sessionId: string,
    browserSession: BrowserSessionSnapshot | null
  ): void {
    this.emitEvent({
      eventType: "browser.session.updated",
      workspaceId,
      payload: {
        sessionId,
        browserSession
      }
    });
  }

  private buildAppStateSnapshot(registryState = this.workspaceRegistryStore.read()): AppStateSnapshot {
    const groups: WorkspaceSidebarGroup[] = [];
    const invalidWorkspaceIds: string[] = [];

    for (const workspaceId of registryState.openWorkspaceIds) {
      const registryWorkspace = registryState.workspaces[workspaceId];
      if (!registryWorkspace) {
        invalidWorkspaceIds.push(workspaceId);
        continue;
      }
      const workspace = this.sessionStore.getWorkspace(workspaceId);
      if (!workspace) {
        invalidWorkspaceIds.push(workspaceId);
        continue;
      }
      const workspaceCache = this.ensureWorkspaceCacheById(workspaceId);

      groups.push({
        workspace: workspaceCache.workspace,
        sessions: workspaceCache.sessions,
        currentSessionId: workspaceCache.currentSessionId,
        isCollapsed: registryWorkspace.isCollapsed,
        isOverflowExpanded: registryWorkspace.isOverflowExpanded,
        sessionListMode: registryWorkspace.sessionListMode
      });
    }

    let nextRegistryState = registryState;
    for (const workspaceId of invalidWorkspaceIds) {
      this.dropWorkspaceCache(workspaceId);
      nextRegistryState = this.workspaceRegistryStore.closeWorkspace(workspaceId);
    }

    const activeWorkspaceId =
      groups.some((group) => group.workspace.id === nextRegistryState.lastActiveWorkspaceId)
        ? nextRegistryState.lastActiveWorkspaceId
        : groups[0]?.workspace.id ?? null;
    const activeGroup = groups.find((group) => group.workspace.id === activeWorkspaceId) ?? null;
    const preferredActiveSessionId =
      activeGroup
        ? nextRegistryState.workspaces[activeGroup.workspace.id]?.lastActiveSessionId ??
          activeGroup.currentSessionId ??
          activeGroup.sessions[0]?.id ??
          null
        : null;

    const resolvedActiveSessionId =
      activeGroup?.sessions.some((session) => session.id === preferredActiveSessionId)
        ? preferredActiveSessionId
        : activeGroup?.currentSessionId ?? activeGroup?.sessions[0]?.id ?? null;

    if (
      activeGroup &&
      (nextRegistryState.lastActiveWorkspaceId !== activeGroup.workspace.id ||
        nextRegistryState.lastActiveSessionId !== resolvedActiveSessionId)
    ) {
      nextRegistryState = this.workspaceRegistryStore.setActive(
        activeGroup.workspace.id,
        resolvedActiveSessionId
      );
    }

    const workspace = activeGroup?.workspace ?? null;
    const session = activeGroup
      ? activeGroup.sessions.find(
          (candidate) => candidate.id === resolvedActiveSessionId
        ) ?? activeGroup.sessions[0] ?? null
      : null;
    const skillLibrary = this.getSkillLibrarySnapshot(workspace?.rootPath ?? null);
    const browserSession = this.getBrowserSessionSnapshot(
      workspace?.rootPath ?? null,
      workspace?.id ?? null,
      session?.id ?? null
    );

    return {
      sidebar: {
        groups,
        activeWorkspaceId: workspace?.id ?? null,
        activeSessionId: session?.id ?? null
      } satisfies SidebarSnapshot,
      workspace,
      session,
      sessions: activeGroup?.sessions ?? [],
      tasks: workspace ? this.ensureWorkspaceCacheById(workspace.id).tasks : [],
      messages: workspace && session ? this.getCachedMessages(workspace.id, session.id) : [],
      skillLibrary,
      browserSession
    };
  }

  private maybeResumeWorkspaceSession(
    workspace: WorkspaceSnapshot,
    currentSession: {
      id: string;
      status: string;
      latestUserPrompt?: string | null;
      latestPromptId?: string | null;
    }
  ): void {
    if (!this.runningSessions.has(currentSession.id) && this.shouldResumeSession(currentSession)) {
      void this.runSession({
        workspace,
        sessionId: currentSession.id,
        initialUserPrompt:
          currentSession.latestUserPrompt ?? this.inferLatestUserPrompt(workspace.id, currentSession.id),
        promptId: currentSession.latestPromptId ?? createId("prompt"),
        resumeReason: "workspace_reopen"
      });
    }
  }

  private shouldResumeSession(session: {
    status: string;
  }): boolean {
    return !["idle", "waiting_user", "requires_action", "error"].includes(session.status);
  }

  private async runSkillScript(input: {
    workspaceRoot: string;
    sessionId: string;
    skillId: string;
    scriptPath: string;
    args?: string[];
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
    command: string;
    cwd: string;
  }> {
    const skill = this.skillCatalogService.getSkill(input.workspaceRoot, input.skillId);
    if (!skill) {
      throw new Error(`Skill not found: ${input.skillId}`);
    }

    const normalizedRelativePath = input.scriptPath.replace(/\\/g, "/");
    if (!normalizedRelativePath.startsWith("scripts/")) {
      throw new Error("Only scripts/ resources can be executed.");
    }

    const script = skill.resourceIndex.find(
      (resource) => resource.relativePath === normalizedRelativePath && resource.kind === "script"
    );
    if (!script) {
      throw new Error(`Skill script not found: ${input.scriptPath}`);
    }

    const extension = path.extname(script.absolutePath).toLowerCase();
    const args = input.args ?? [];
    const sessionWorkingDirectories = this.getSessionWorkingDirectories({
      workspaceRoot: input.workspaceRoot,
      sessionId: input.sessionId
    });
    const cwd = sessionWorkingDirectories.sessionScratchDir;
    let command: string;
    let commandArgs: string[];

    if (extension === ".sh") {
      command = "bash";
      commandArgs = [script.absolutePath, ...args];
    } else if (extension === ".py") {
      command = "python3";
      commandArgs = [script.absolutePath, ...args];
    } else if (extension === ".js" || extension === ".mjs" || extension === ".cjs") {
      command = "node";
      commandArgs = [script.absolutePath, ...args];
    } else {
      throw new Error(`Unsupported skill script type: ${extension || "(no extension)"}`);
    }

    const allowedEnvKeys = [
      "PATH",
      "HOME",
      "USERPROFILE",
      "LANG",
      "LC_ALL",
      "TERM",
      "TMPDIR",
      "TEMP",
      "TMP",
      "USER",
      "SHELL",
      "ComSpec",
      "SystemRoot"
    ];
    const sanitizedEnv: Record<string, string> = {};
    for (const key of allowedEnvKeys) {
      const value = process.env[key];
      if (typeof value === "string" && value.length > 0) {
        sanitizedEnv[key] = value;
      }
    }

    try {
      const { stdout, stderr } = await execFileAsync(command, commandArgs, {
        cwd,
        timeout: input.timeoutMs ?? 60_000,
        signal: input.signal,
        env: {
          ...sanitizedEnv,
          PAOPAO_WORKSPACE_ROOT: input.workspaceRoot,
          PAOPAO_SESSION_ID: input.sessionId,
          PAOPAO_SESSION_OUTPUT_DIR: sessionWorkingDirectories.sessionOutputDir,
          PAOPAO_SESSION_SCRATCH_DIR: sessionWorkingDirectories.sessionScratchDir,
          PAOPAO_SESSION_DATA_DIR: sessionWorkingDirectories.sessionDataDir,
          PAOPAO_SESSION_DIR: sessionWorkingDirectories.sessionDataDir,
          PAOPAO_SKILL_ID: input.skillId
        },
        maxBuffer: 1024 * 1024
      });
      return {
        stdout,
        stderr,
        exitCode: 0,
        command: [command, ...commandArgs].join(" "),
        cwd
      };
    } catch (error) {
      const executionError = error as {
        stdout?: string;
        stderr?: string;
        code?: number;
      };
      return {
        stdout: executionError.stdout ?? "",
        stderr: executionError.stderr ?? "",
        exitCode: typeof executionError.code === "number" ? executionError.code : 1,
        command: [command, ...commandArgs].join(" "),
        cwd
      };
    }
  }

  private getSessionWorkingDirectories(input: {
    workspaceRoot: string;
    sessionId: string;
    toolWorkspaceRoot?: string;
  }): SessionWorkingDirectories {
    const toolWorkspaceRoot = path.resolve(input.toolWorkspaceRoot ?? input.workspaceRoot);
    const sessionDataDir = path.resolve(
      this.storageLayout.getSessionDir(input.workspaceRoot, input.sessionId)
    );
    const sessionOutputDir = path.resolve(
      this.storageLayout.getSessionOutputDir(input.workspaceRoot, input.sessionId)
    );
    const sessionScratchDir = path.resolve(
      this.storageLayout.getSessionScratchDir(input.workspaceRoot, input.sessionId)
    );
    const dirKey = `${sessionDataDir}|${sessionOutputDir}|${sessionScratchDir}`;
    const now = Date.now();
    const lastEnsuredAt = this.ensuredSessionDirs.get(dirKey);
    if (lastEnsuredAt === undefined || now - lastEnsuredAt > PaopaoRuntime.ENSURED_SESSION_DIR_TTL_MS) {
      for (const dirPath of [sessionDataDir, sessionOutputDir, sessionScratchDir]) {
        fs.mkdirSync(dirPath, { recursive: true });
      }
      this.ensuredSessionDirs.set(dirKey, now);
    }

    return {
      allowedRoots: [...new Set([toolWorkspaceRoot, sessionDataDir, sessionScratchDir])],
      sessionDataDir,
      sessionOutputDir,
      sessionScratchDir
    };
  }

  private consumeCancellationRequest(sessionId: string): string | null {
    const reason = this.cancelledSessions.get(sessionId) ?? null;
    if (reason) {
      this.cancelledSessions.delete(sessionId);
    }
    return reason;
  }

  private requestSessionCancellation(sessionId: string, reason: string): void {
    this.cancelledSessions.set(sessionId, reason);
    const controller = this.runningSessionControllers.get(sessionId);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
  }

  private listRunningSubagentTasksForParent(
    workspaceRoot: string,
    parentSessionId: string
  ): TaskSnapshot[] {
    return this.taskStore.listTasks(workspaceRoot).filter(
      (task) =>
        task.kind === "subagent" &&
        task.sessionId === parentSessionId &&
        Boolean(task.childSessionId) &&
        task.status === "running"
    );
  }

  private createExplicitTask(input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    parentTaskId?: string | null;
    title: string;
    input: string;
    plan?: import("@paopao/shared").TaskPlanStepSnapshot[];
  }): TaskSnapshot {
    const task = this.taskStore.createTask(input.workspaceId, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      parentTaskId: input.parentTaskId ?? null,
      kind: "user_request",
      title: input.title,
      input: input.input,
      plan: input.plan
    });
    this.emitTaskUpdated(input.workspaceId, task);
    return task;
  }

  private updateExplicitTask(input: {
    workspaceRoot: string;
    taskId: string;
    title?: string;
    status?: TaskSnapshot["status"];
    plan?: import("@paopao/shared").TaskPlanStepSnapshot[];
    latestSummary?: string | null;
    errorText?: string | null;
    resolution?: import("@paopao/shared").TaskResolutionSnapshot | null;
  }): TaskSnapshot {
    const task = this.taskStore.getTask(input.workspaceRoot, input.taskId);
    if (!task) {
      throw new Error(`Task not found: ${input.taskId}`);
    }

    const workspaceRef = task.workspaceId || input.workspaceRoot;
    const nextStatus = input.status ?? task.status;
    const nextTask = this.taskStore.updateTask(workspaceRef, task.id, {
      title: input.title,
      status: nextStatus,
      plan: input.plan,
      latestSummary: input.latestSummary === undefined ? task.latestSummary : input.latestSummary,
      errorText: input.errorText === undefined ? task.errorText : input.errorText,
      resolution: input.resolution === undefined ? task.resolution : input.resolution
    });

    this.emitTaskUpdated(task.workspaceId, nextTask);
    return nextTask;
  }

  cancelTask(input: {
    workspaceRoot: string;
    taskId: string;
    reason?: string;
  }): TaskSnapshot {
    const task = this.taskStore.getTask(input.workspaceRoot, input.taskId);
    if (!task) {
      throw new Error(`Task not found: ${input.taskId}`);
    }
    if (task.status === "completed" || task.status === "failed" || task.status === "blocked") {
      return task;
    }

    const workspaceRef = task.workspaceId || input.workspaceRoot;
    const reason = input.reason?.trim() || (task.kind === "subagent" ? "Background subagent cancelled." : "Task cancelled.");
    if (task.kind !== "subagent") {
      const cancelledTask = this.taskStore.updateTask(workspaceRef, task.id, {
        status: "blocked",
        latestSummary: reason,
        errorText: reason
      });
      this.emitTaskUpdated(task.workspaceId, cancelledTask);
      return cancelledTask;
    }
    if (task.childSessionId) {
      for (const childTask of this.listRunningSubagentTasksForParent(workspaceRef, task.childSessionId)) {
        this.cancelTask({
          workspaceRoot: workspaceRef,
          taskId: childTask.id,
          reason
        });
      }
      if (this.runningSessions.has(task.childSessionId)) {
        this.requestSessionCancellation(task.childSessionId, reason);
      }
      this.denyPendingToolApprovalsForSession(task.childSessionId);
      bashProcessManager.killAllForSession(task.childSessionId);
    }

    const cancelledTask = this.taskStore.updateTask(workspaceRef, task.id, {
      status: "blocked",
      latestSummary: reason,
      errorText: reason
    });
    this.emitTaskUpdated(task.workspaceId, cancelledTask);

    if (task.childSessionId) {
      const childSession = this.sessionStore.getSession(workspaceRef, task.childSessionId);
      if (childSession && !this.runningSessions.has(task.childSessionId)) {
        const idleSession = this.sessionStore.updateSession(workspaceRef, childSession.id, {
          status: "idle"
        });
        this.emitEvent({
          eventType: "session.updated",
          workspaceId: task.workspaceId,
          payload: { session: idleSession }
        });
      }

      this.subagentStore.updateMetadata(workspaceRef, task.sessionId, task.childSessionId, {
        status: "killed",
        completedAt: nowIso(),
        summary: reason,
        errorText: reason
      });
    }

    return cancelledTask;
  }

  private markSubagentTaskTerminal(input: {
    workspace: WorkspaceSnapshot;
    task: TaskSnapshot;
    childSessionId: string;
    parentSessionId: string;
    status: TaskStatus;
    summary: string;
    errorText?: string | null;
  }): void {
    const nextTask = this.taskStore.updateTask(input.workspace.id, input.task.id, {
      status: input.status,
      latestSummary: input.summary,
      errorText: input.errorText ?? null
    });
    this.emitTaskUpdated(input.workspace.id, nextTask);
    this.subagentStore.updateMetadata(
      input.workspace.id,
      input.parentSessionId,
      input.childSessionId,
      {
        status: input.status === "blocked" ? "killed" : input.status === "failed" ? "failed" : "completed",
        completedAt: nowIso(),
        summary: input.summary,
        errorText: input.errorText ?? undefined
      }
    );
    this.notifyParentSessionOfBackgroundSubagent({
      workspace: input.workspace,
      parentSessionId: input.parentSessionId,
      childSessionId: input.childSessionId,
      taskId: input.task.id,
      summary: input.summary,
      status: input.status === "blocked" ? "cancelled" : input.status === "failed" ? "failed" : "completed"
    });
  }

  private appendRuntimeMessage(input: {
    workspace: WorkspaceSnapshot;
    sessionId: string;
    role: TranscriptMessageSnapshot["role"];
    kind: TranscriptMessageSnapshot["kind"];
    contentText: string;
    contentJson?: Record<string, unknown>;
    taskId?: string | null;
    promptId?: string | null;
    isSidechain?: boolean;
  }): TranscriptMessageSnapshot | null {
    const session = this.sessionStore.getSession(input.workspace.id, input.sessionId);
    if (!session) {
      return null;
    }

    const message = this.transcriptStore.appendMessage(input.workspace.id, input.sessionId, {
      role: input.role,
      kind: input.kind,
      contentText: input.contentText,
      contentJson: input.contentJson,
      taskId: input.taskId ?? session.taskId,
      promptId: input.promptId,
      isSidechain: input.isSidechain ?? session.kind === "sidechain"
    });
    const updatedSession = this.sessionStore.updateSession(input.workspace.id, input.sessionId, {
      lastMessageAt: message.createdAt,
      messageCount: message.sequenceNo
    });
    this.upsertCachedSession(input.workspace.id, updatedSession);
    this.emitEvent({
      eventType: "session.updated",
      workspaceId: input.workspace.id,
      payload: { session: updatedSession }
    });
    this.emitEvent({
      eventType: "session.message.created",
      workspaceId: input.workspace.id,
      payload: {
        sessionId: input.sessionId,
        message
      }
    });
    return message;
  }

  private notifyParentSessionOfBackgroundSubagent(input: {
    workspace: WorkspaceSnapshot;
    parentSessionId: string;
    childSessionId: string;
    taskId: string;
    summary: string;
    status: "completed" | "failed" | "cancelled";
    handoff?: ReturnType<typeof buildSubagentHandoff>;
  }): void {
    const metadata = this.subagentStore.readMetadata(
      input.workspace.id,
      input.parentSessionId,
      input.childSessionId
    );
    if (
      !metadata ||
      metadata.executionMode !== "background" ||
      metadata.parentNotificationMessageId ||
      metadata.agentType === "memory-extractor" ||
      Boolean(metadata.memoryExtraction)
    ) {
      return;
    }

    const parentSession = this.sessionStore.getSession(input.workspace.id, input.parentSessionId);
    if (!parentSession) {
      return;
    }

    const handoff = input.handoff ?? metadata.handoff;
    const detailLines = [
      "## Background Subagent Update",
      `agent_type: ${metadata.agentType}`,
      `status: ${input.status}`,
      `task_id: ${input.taskId}`,
      `child_session_id: ${input.childSessionId}`,
      `summary: ${input.summary}`,
      handoff?.changedFiles?.length ? `changed_files: ${handoff.changedFiles.join(", ")}` : null,
      handoff?.verification?.length ? `verification: ${handoff.verification.join(" | ")}` : null,
      handoff?.riskLevel ? `risk_level: ${handoff.riskLevel}` : null
    ].filter(Boolean);
    const notificationMessage = this.appendRuntimeMessage({
      workspace: input.workspace,
      sessionId: parentSession.id,
      role: "system",
      kind: "attachment",
      contentText: detailLines.join("\n"),
      contentJson: {
        source: "subagent_completion",
        agentType: metadata.agentType,
        childSessionId: input.childSessionId,
        taskId: input.taskId,
        status: input.status,
        summary: input.summary,
        handoff: handoff ?? null
      },
      taskId: parentSession.taskId,
      isSidechain: false
    });
    if (!notificationMessage) {
      return;
    }

    this.subagentStore.updateMetadata(input.workspace.id, input.parentSessionId, input.childSessionId, {
      parentNotificationMessageId: notificationMessage.id,
      parentNotifiedAt: notificationMessage.createdAt
    });

    // 若父会话当前处于空闲等待态，自动反应式唤醒一轮以消费后台子代理交付的 handoff
    if (
      parentSession.status === "idle" &&
      !this.runningSessions.has(parentSession.id) &&
      !this.cancelledSessions.has(parentSession.id)
    ) {
      const wakePrompt = `Background subagent "${metadata.agentType}" (${input.taskId}) finished with status "${input.status}". Review the subagent update above and report or continue.`;
      const wakePromptId = createId("prompt");
      queueMicrotask(() => {
        if (this.runningSessions.has(parentSession.id)) {
          return;
        }
        void this.runSession({
          workspace: input.workspace,
          sessionId: parentSession.id,
          initialUserPrompt: wakePrompt,
          promptId: wakePromptId,
          resumeReason: "subagent_completion"
        }).catch((error) => {
          this.logger.warn(
            { err: error, parentSessionId: parentSession.id, childSessionId: input.childSessionId },
            "Failed to reactively wake parent session after background subagent completion"
          );
        });
      });
    }
  }

  private finalizeSubagentRun(input: {
    workspace: WorkspaceSnapshot;
    parentSessionId: string;
    childSessionId: string;
    taskId: string;
    agentType: string;
  }): {
    childSessionId: string;
    taskId: string;
    summary: string;
    status: "completed" | "failed" | "cancelled";
    handoff: ReturnType<typeof buildSubagentHandoff>;
  } {
    const completedChildSession = this.sessionStore.getSession(input.workspace.id, input.childSessionId);
    const parentSessionExists = Boolean(this.sessionStore.getSession(input.workspace.id, input.parentSessionId));
    if (!completedChildSession || !parentSessionExists) {
      const summary = "Parent or child session was deleted.";
      return {
        childSessionId: input.childSessionId,
        taskId: input.taskId,
        summary,
        status: "cancelled",
        handoff: buildSubagentHandoff({
          summary,
          agentType: input.agentType,
          childSessionId: input.childSessionId,
          taskId: input.taskId,
          messages: [],
          failed: false,
          requiresAction: false,
          cancelled: true
        })
      };
    }
    const childMessages = this.transcriptStore.listMessages(input.workspace.id, input.childSessionId);
    const task = this.taskStore.getTask(input.workspace.id, input.taskId);
    const metadata = this.subagentStore.readMetadata(
      input.workspace.id,
      input.parentSessionId,
      input.childSessionId
    );
    const cancelled = task?.status === "blocked" || metadata?.status === "killed";
    const failed = !cancelled && completedChildSession?.status === "error";
    const requiresAction = !cancelled && (
      completedChildSession?.status === "requires_action" ||
      completedChildSession?.status === "waiting_user"
    );
    const summary = cancelled
      ? task?.latestSummary ?? metadata?.summary ?? "Background subagent cancelled."
      : (
        [...childMessages]
          .reverse()
          .find((entry) => entry.role === "assistant" && ["text", "status", "error"].includes(entry.kind))?.contentText ??
        "Subagent completed without a final text summary."
      );
    const handoff = buildSubagentHandoff({
      summary,
      agentType: input.agentType,
      childSessionId: input.childSessionId,
      taskId: input.taskId,
      messages: childMessages,
      failed,
      requiresAction,
      cancelled
    });

    if (cancelled) {
      this.subagentStore.updateMetadata(input.workspace.id, input.parentSessionId, input.childSessionId, {
        completedAt: metadata?.completedAt ?? nowIso(),
        summary,
        errorText: metadata?.errorText ?? summary,
        handoff
      });
      this.notifyParentSessionOfBackgroundSubagent({
        workspace: input.workspace,
        parentSessionId: input.parentSessionId,
        childSessionId: input.childSessionId,
        taskId: input.taskId,
        summary,
        status: "cancelled",
        handoff
      });
      return {
        childSessionId: input.childSessionId,
        taskId: input.taskId,
        summary,
        status: "cancelled",
        handoff
      };
    }

    const taskTerminalStatus: TaskStatus = failed
      ? "failed"
      : requiresAction
        ? "blocked"
        : "completed";
    const subagentMetadataStatus = failed ? "failed" : "completed";
    this.subagentStore.updateMetadata(input.workspace.id, input.parentSessionId, input.childSessionId, {
      status: subagentMetadataStatus,
      completedAt: nowIso(),
      summary,
      errorText: failed ? summary : undefined,
      handoff
    });

    const nextPlan = task?.plan.map((step) => ({
      ...step,
      status: failed
        ? ("failed" as const)
        : requiresAction
          ? ("blocked" as const)
          : ("completed" as const)
    }));
    const completedTask = this.taskStore.updateTask(input.workspace.id, input.taskId, {
      latestSummary: summary,
      status: taskTerminalStatus,
      ...(nextPlan ? { plan: nextPlan } : {}),
      errorText: failed ? summary : null
    });
    this.emitTaskUpdated(input.workspace.id, completedTask);
    this.notifyParentSessionOfBackgroundSubagent({
      workspace: input.workspace,
      parentSessionId: input.parentSessionId,
      childSessionId: input.childSessionId,
      taskId: input.taskId,
      summary,
      status: failed ? "failed" : "completed",
      handoff
    });
    return {
      childSessionId: input.childSessionId,
      taskId: input.taskId,
      summary,
      status: failed ? "failed" : "completed",
      handoff
    };
  }

  private recoverBackgroundSubagents(workspace: WorkspaceSnapshot, tasks: TaskSnapshot[]): void {
    for (const task of tasks) {
      if (task.kind !== "subagent" || task.status !== "running" || !task.childSessionId) {
        continue;
      }
      void this.resumeBackgroundSubagent(workspace, task);
    }
  }

  private async resumeBackgroundSubagent(
    workspace: WorkspaceSnapshot,
    task: TaskSnapshot
  ): Promise<void> {
    const childSessionId = task.childSessionId;
    if (!childSessionId || this.runningSessions.has(childSessionId)) {
      return;
    }

    const parentSession = this.sessionStore.getSession(workspace.id, task.sessionId);
    if (!parentSession) {
      this.markSubagentTaskTerminal({
        workspace,
        task,
        childSessionId,
        parentSessionId: task.sessionId,
        status: "blocked",
        summary: "Background subagent could not be recovered because the parent session is missing.",
        errorText: "Parent session missing."
      });
      return;
    }

    const metadata = this.subagentStore.readMetadata(workspace.id, parentSession.id, childSessionId);
    if (!metadata || metadata.executionMode !== "background" || metadata.status !== "running") {
      return;
    }

    const childSession = this.sessionStore.getSession(workspace.id, childSessionId);
    if (!childSession) {
      this.markSubagentTaskTerminal({
        workspace,
        task,
        childSessionId,
        parentSessionId: parentSession.id,
        status: "blocked",
        summary: "Background subagent could not be recovered because the child session is missing.",
        errorText: "Child session missing."
      });
      return;
    }

    if (!this.shouldResumeSession(childSession)) {
      this.finalizeSubagentRun({
        workspace,
        parentSessionId: parentSession.id,
        childSessionId,
        taskId: task.id,
        agentType: getAgentDefinition(metadata.agentType).agentType
      });
      return;
    }

    try {
      await this.runSession({
        workspace,
        sessionId: childSession.id,
        initialUserPrompt:
          childSession.latestUserPrompt ??
          this.inferLatestUserPrompt(workspace.id, childSession.id),
        promptId: childSession.latestPromptId ?? createId("prompt"),
        resumeReason: "workspace_reopen"
      });
    } catch (error) {
      const errorText = error instanceof Error ? error.message : "Background subagent recovery failed.";
      this.markSubagentTaskTerminal({
        workspace,
        task,
        childSessionId,
        parentSessionId: parentSession.id,
        status: "failed",
        summary: errorText,
        errorText
      });
      return;
    }

    this.finalizeSubagentRun({
      workspace,
      parentSessionId: parentSession.id,
      childSessionId,
      taskId: task.id,
      agentType: getAgentDefinition(metadata.agentType).agentType
    });
  }

  private inferLatestUserPrompt(workspaceId: string, sessionId: string): string {
    const messages = this.getCachedMessages(workspaceId, sessionId);
    const latestUserMessage = [...messages]
      .reverse()
      .find(
        (message) =>
          message.role === "user" &&
          message.kind === "text" &&
          getTranscriptMessagePromptText(message).trim()
      );
    return getTranscriptMessagePromptText(latestUserMessage) || "Continue the existing session.";
  }

  private emitTaskUpdated(workspaceId: string, task: TaskSnapshot): void {
    const taskSnapshot = this.enrichTaskForEvent(workspaceId, task);
    this.upsertCachedTask(workspaceId, taskSnapshot);
    this.emitEvent({
      eventType: "task.updated",
      workspaceId,
      payload: { task: taskSnapshot }
    });
  }

  private async runSession(input: {
    workspace: WorkspaceSnapshot;
    sessionId: string;
    initialUserPrompt: string;
    promptId: string;
    resumeReason: "fresh_user_message" | "workspace_reopen" | "subagent_completion";
  }): Promise<void> {
    if (this.runningSessions.has(input.sessionId)) {
      return;
    }

    const controller = new AbortController();
    this.runningSessions.add(input.sessionId);
    this.runningSessionControllers.set(input.sessionId, controller);
    try {
      await this.queryLoop.run({
        ...input,
        signal: controller.signal
      });
    } finally {
      this.runningSessions.delete(input.sessionId);
      this.runningSessionControllers.delete(input.sessionId);
      this.cancelledSessions.delete(input.sessionId);
    }
  }

  async runDueAutomations(referenceIso = nowIso()): Promise<AutomationRunSnapshot[]> {
    const dueAutomations = this.automationStore
      .listDueAutomations(referenceIso)
      .filter((automation) => !this.runningAutomationIds.has(automation.id));
    if (dueAutomations.length === 0) {
      return [];
    }

    const concurrencyLimit = 3;
    const runs: AutomationRunSnapshot[] = [];
    for (let i = 0; i < dueAutomations.length; i += concurrencyLimit) {
      const batch = dueAutomations.slice(i, i + concurrencyLimit);
      const batchRuns = await Promise.all(
        batch.map((automation) => this.executeAutomation(automation, "scheduled", referenceIso))
      );
      runs.push(...batchRuns);
    }
    return runs;
  }

  private async executeAutomation(
    automation: AutomationSnapshot,
    trigger: AutomationRunSnapshot["trigger"],
    referenceIso = nowIso()
  ): Promise<AutomationRunSnapshot> {
    this.runningAutomationIds.add(automation.id);
    this.automationStore.markAutomationRunScheduled(automation.id, referenceIso);
    let run = this.automationStore.createRun({
      automationId: automation.id,
      workspaceId: automation.workspaceId,
      workspaceRoot: automation.workspaceRoot,
      trigger
    });
    try {
      run = this.automationStore.updateRun(automation.id, run.id, {
        status: "running",
        startedAt: nowIso()
      });

      const workspace = this.sessionStore.upsertWorkspace(automation.workspaceRoot);
      this.ensureWorkspaceCache(automation.workspaceRoot);
      const defaultModel = resolveDefaultModel(this.getAppSettings());
      const defaultEffort = defaultModel
        ? resolveThinkingEffortForModel(defaultModel, defaultModel.thinking?.defaultEffort)
        : null;
      let session = this.sessionStore.createSession(workspace, {
        title: `Automation: ${automation.name}`,
        sessionOrigin: "automation",
        modelId: defaultModel?.id ?? null,
        thinkingEffort: defaultEffort,
        makeCurrent: false
      });

      this.upsertCachedSession(workspace.id, session);

      const sendResult = await this.appendUserMessageAndRun({
        workspaceId: workspace.id,
        sessionId: session.id,
        content: automation.prompt,
        awaitCompletion: true
      });
      session = this.sessionStore.getSession(workspace.id, session.id) ?? session;
      const task = session.taskId ? this.taskStore.getTask(workspace.id, session.taskId) : null;
      const messages = this.transcriptStore.listMessages(workspace.id, session.id);
      const summary =
        task?.latestSummary ??
        [...messages]
          .reverse()
          .find((message) => message.role === "assistant" && ["text", "status", "error"].includes(message.kind))
          ?.contentText ??
        sendResult.message.contentText;

      const runStatus: AutomationRunSnapshot["status"] =
        session.status === "error"
          ? "failed"
          : session.status === "requires_action" || session.status === "waiting_user"
            ? "waiting_approval"
            : "completed";

      run = this.automationStore.updateRun(automation.id, run.id, {
        sessionId: session.id,
        taskId: task?.id ?? null,
        status: runStatus,
        summary,
        errorText: session.status === "error" ? summary : null,
        completedAt: runStatus === "waiting_approval" ? null : nowIso()
      });
      this.emitEvent({
        eventType: "automation.run.updated",
        workspaceId: automation.workspaceId,
        payload: { automationId: automation.id, run }
      });
      return run;
    } catch (error) {
      const errorText = error instanceof Error ? error.message : "Automation run failed.";
      run = this.automationStore.updateRun(automation.id, run.id, {
        status: "failed",
        errorText,
        summary: errorText,
        completedAt: nowIso()
      });
      this.emitEvent({
        eventType: "automation.run.updated",
        workspaceId: automation.workspaceId,
        payload: { automationId: automation.id, run }
      });
      return run;
    } finally {
      this.runningAutomationIds.delete(automation.id);
    }
  }

  private getWorkspaceSnapshot(workspaceId: string, workspaceRoot: string): WorkspaceSnapshot {
    const existing = this.sessionStore.getWorkspace(workspaceId);
    if (existing) {
      return existing;
    }
    const folderId = createId("ws-folder");
    const now = nowIso();
    return {
      id: workspaceId,
      name: path.basename(workspaceRoot),
      rootPath: workspaceRoot,
      folders: [
        {
          id: folderId,
          name: path.basename(workspaceRoot),
          path: workspaceRoot,
          isDefaultCwd: true,
          addedAt: now
        }
      ],
      defaultFolderId: folderId,
      createdAt: now,
      lastOpenedAt: now
    };
  }

  private resolveMcpContext(workspaceId?: string | null): {
    workspaceId: string | null;
    workspaceRoot: string | null;
  } {
    const activeWorkspaceId =
      workspaceId !== undefined ? workspaceId : (this.workspaceRegistryStore.read().lastActiveWorkspaceId ?? null);
    const workspaceRoot = activeWorkspaceId ? this.resolveWorkspaceRoot(activeWorkspaceId) : null;
    return {
      workspaceId: activeWorkspaceId ?? null,
      workspaceRoot
    };
  }

  private pruneActivatedDynamicTools(removedToolNames: readonly string[]): void {
    if (removedToolNames.length === 0) {
      return;
    }
    const removedSet = new Set(removedToolNames);
    for (const activeSet of this.sessionActivatedDynamicTools.values()) {
      for (const toolName of removedSet) {
        activeSet.delete(toolName);
      }
    }
  }

  private emitMcpServersUpdatedByRoot(workspaceRoot: string | null): void {
    const activeWorkspaceId = this.workspaceRegistryStore.read().lastActiveWorkspaceId ?? null;
    const activeWorkspaceRoot = activeWorkspaceId ? this.resolveWorkspaceRoot(activeWorkspaceId) : null;
    const normalizedActive = activeWorkspaceRoot ? path.resolve(activeWorkspaceRoot) : null;
    const normalizedEventRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;

    // 仅当状态变更属于当前活跃工作区（或无工作区上下文的全局加载）时推送给前端，防止后台跨工作区任务污染前台列表
    if (normalizedEventRoot !== null && normalizedActive !== null && normalizedEventRoot !== normalizedActive) {
      return;
    }

    const targetWorkspaceId = normalizedEventRoot === normalizedActive ? activeWorkspaceId : null;
    const mcpServers = this.mcpClientHost.getSnapshot(normalizedEventRoot, targetWorkspaceId);
    this.emitEvent({
      eventType: "mcp.servers.updated",
      workspaceId: targetWorkspaceId,
      payload: {
        mcpServers
      }
    });
  }

  async getMcpServersForApp(workspaceId?: string | null): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(workspaceId);
    await this.mcpClientHost.ensureLoaded(context.workspaceRoot);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  async upsertMcpServerForApp(input: UpsertMcpServerInput): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(input.workspaceId);
    const { removedToolNames } = await this.mcpClientHost.upsertServerConfig({
      scope: input.scope,
      workspaceRoot: context.workspaceRoot,
      serverName: input.serverName,
      previousServerName: input.previousServerName,
      config: input.config
    });
    this.pruneActivatedDynamicTools(removedToolNames);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  async deleteMcpServerForApp(input: McpServerActionInput): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(input.workspaceId);
    const { removedToolNames } = await this.mcpClientHost.deleteServerConfig({
      scope: input.scope,
      workspaceRoot: context.workspaceRoot,
      serverName: input.serverName
    });
    this.pruneActivatedDynamicTools(removedToolNames);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  async toggleMcpServerForApp(input: ToggleMcpServerInput): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(input.workspaceId);
    const { removedToolNames } = await this.mcpClientHost.setServerEnabled({
      scope: input.scope,
      workspaceRoot: context.workspaceRoot,
      serverName: input.serverName,
      enabled: input.enabled
    });
    this.pruneActivatedDynamicTools(removedToolNames);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  async trustMcpServerForApp(input: McpServerActionInput): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(input.workspaceId);
    const { removedToolNames } = await this.mcpClientHost.trustWorkspaceServer({
      workspaceRoot: context.workspaceRoot,
      serverName: input.serverName
    });
    this.pruneActivatedDynamicTools(removedToolNames);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  async authenticateMcpServerForApp(
    input: McpServerActionInput & {
      openBrowser: (authUrl: string) => Promise<void> | void;
    }
  ): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(input.workspaceId);
    const { removedToolNames } = await this.mcpClientHost.authenticateServer({
      scope: input.scope,
      workspaceRoot: context.workspaceRoot,
      serverName: input.serverName,
      openBrowser: input.openBrowser
    });
    this.pruneActivatedDynamicTools(removedToolNames);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  async clearMcpServerAuthForApp(input: McpServerActionInput): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(input.workspaceId);
    const { removedToolNames } = await this.mcpClientHost.clearServerAuth({
      scope: input.scope,
      workspaceRoot: context.workspaceRoot,
      serverName: input.serverName
    });
    this.pruneActivatedDynamicTools(removedToolNames);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  async reloadMcpServerForApp(input: McpServerActionInput): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(input.workspaceId);
    const { removedToolNames } = await this.mcpClientHost.reloadServer({
      workspaceRoot: context.workspaceRoot,
      serverName: input.serverName
    });
    this.pruneActivatedDynamicTools(removedToolNames);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  async reloadAllMcpServersForApp(workspaceId?: string | null): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(workspaceId);
    const { removedToolNames } = await this.mcpClientHost.reloadAll(context.workspaceRoot);
    this.pruneActivatedDynamicTools(removedToolNames);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  async importMcpServersJsonForApp(input: ImportMcpServersJsonInput): Promise<McpServersSnapshot> {
    const context = this.resolveMcpContext(input.workspaceId);
    const { removedToolNames } = await this.mcpClientHost.importServersFromJson({
      scope: input.scope,
      workspaceRoot: context.workspaceRoot,
      rawJson: input.rawJson
    });
    this.pruneActivatedDynamicTools(removedToolNames);
    return this.mcpClientHost.getSnapshot(context.workspaceRoot, context.workspaceId);
  }

  private emitEvent(event: Omit<RuntimeEvent, "eventId" | "occurredAt">): void {
    const runtimeEvent = {
      ...event,
      eventId: createId("evt"),
      occurredAt: nowIso()
    } as RuntimeEvent;

    this.events.emit("runtime-event", runtimeEvent);
  }

  async dispose(): Promise<void> {
    if (this.automationTicker) {
      clearInterval(this.automationTicker);
      this.automationTicker = null;
    }
    bashProcessManager.killAll();
    await Promise.all([
      this.browserSessionManager.dispose(),
      this.mcpClientHost.disposeAll()
    ]);
  }
}

export function createPaopaoRuntime(options?: RuntimeOptions): PaopaoRuntime {
  return new PaopaoRuntime(options);
}

export * from "./skills/index.ts";
export { syncProcessShellEnvironment, getSyncedEnvironment } from "./tooling/shellEnvironment.ts";
export { interpretCommandResult, extractBaseCommand } from "./tooling/tools/bashCommandSemantics.ts";
