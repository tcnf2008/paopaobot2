import type {
  ExportSkillInput,
  ImportSkillInput,
  ReloadSkillsInput,
  SkillLibrarySnapshot
} from "./skills.ts";
import type { BrowserSessionSnapshot } from "./browser.ts";

export type ToolName =
  | "Read"
  | "Edit"
  | "Write"
  | "Bash"
  | "Grep"
  | "Glob"
  | "MemoryRead"
  | "MemorySearch"
  | "MemoryWrite"
  | "MemoryConsolidate"
  | "Subagent"
  | "TaskCreate"
  | "TaskList"
  | "TaskRead"
  | "TaskUpdate"
  | "TaskCancel"
  | "SkillList"
  | "SkillLoad"
  | "SkillRun"
  | "BrowserOpen"
  | "BrowserInspect"
  | "BrowserAction"
  | "BrowserScreenshot"
  | "AttachFile"
  | "WebFetch"
  | "WebSearch";

export const KNOWN_TOOL_NAMES: ToolName[] = [
  "Read",
  "Edit",
  "Write",
  "Bash",
  "Grep",
  "Glob",
  "MemoryRead",
  "MemorySearch",
  "MemoryWrite",
  "MemoryConsolidate",
  "Subagent",
  "TaskCreate",
  "TaskList",
  "TaskRead",
  "TaskUpdate",
  "TaskCancel",
  "SkillList",
  "SkillLoad",
  "SkillRun",
  "BrowserOpen",
  "BrowserInspect",
  "BrowserAction",
  "BrowserScreenshot",
  "AttachFile",
  "WebFetch",
  "WebSearch"
];

export type ArtifactKind =
  | "diff"
  | "file"
  | "screenshot"
  | "web_extract"
  | "report"
  | "log"
  | "task"
  | "tool_result"
  | "transcript";

export type AttachmentSource =
  | "user_upload"
  | "clipboard_paste"
  | "agent_generated"
  | "tool_result"
  | "imported";

export type AttachmentPreviewKind =
  | "image"
  | "pdf"
  | "markdown"
  | "text"
  | "audio"
  | "office"
  | "binary"
  | "unknown";

export type AttachmentLocationType = "local_file" | "remote_file";

export type AttachmentAssetSnapshot = {
  assetId: string;
  workspaceId: string;
  sessionId: string;
  name: string;
  originalName: string;
  attachmentType: AttachmentLocationType;
  attachmentUri: string;
  mimeType: string;
  extension: string | null;
  sizeBytes: number;
  sha256: string | null;
  source: AttachmentSource;
  previewKind: AttachmentPreviewKind;
  storagePath: string;
  textPreview: string | null;
  createdAt: string;
};

function normalizeAttachmentName(attachment: AttachmentAssetSnapshot): string {
  const normalized = attachment.name.trim() || attachment.originalName.trim();
  return normalized || "attachment";
}

export function summarizeAttachmentNames(
  attachments: AttachmentAssetSnapshot[] | null | undefined,
  options?: {
    maxNames?: number;
  }
): string | null {
  const normalized = (attachments ?? [])
    .map((attachment) => normalizeAttachmentName(attachment))
    .filter((name) => name.length > 0);
  if (normalized.length === 0) {
    return null;
  }

  const maxNames = Math.max(1, options?.maxNames ?? 3);
  if (normalized.length <= maxNames) {
    return normalized.join(", ");
  }

  const remaining = normalized.length - maxNames;
  return `${normalized.slice(0, maxNames).join(", ")} +${remaining} more`;
}

export function buildAttachmentPromptSummary(
  attachments: AttachmentAssetSnapshot[] | null | undefined,
  options?: {
    label?: string;
    maxNames?: number;
  }
): string | null {
  const summary = summarizeAttachmentNames(attachments, options);
  if (!summary) {
    return null;
  }

  return `${options?.label ?? "Attachments"}: ${summary}`;
}

export type WorkspaceFolderSnapshot = {
  id: string;
  name: string;
  path: string;
  isDefaultCwd: boolean;
  addedAt: string;
};

export type WorkspaceSnapshot = {
  id: string;
  name: string;
  folders: WorkspaceFolderSnapshot[];
  defaultFolderId: string | null;
  createdAt: string;
  lastOpenedAt: string | null;
  /** 兼容性字段：指向默认执行目录或首个文件夹路径，若无文件夹则为空字符串 */
  rootPath: string;
};

export function getWorkspaceRoots(workspace: WorkspaceSnapshot | Partial<WorkspaceSnapshot> | null | undefined): string[] {
  if (!workspace || !Array.isArray(workspace.folders)) {
    return workspace?.rootPath ? [workspace.rootPath] : [];
  }
  return workspace.folders.map((folder) => folder.path);
}

export function getWorkspaceDefaultCwd(workspace: WorkspaceSnapshot | Partial<WorkspaceSnapshot> | null | undefined): string | null {
  if (!workspace || !Array.isArray(workspace.folders) || workspace.folders.length === 0) {
    return workspace?.rootPath || null;
  }
  const target = workspace.folders.find((f) => f.id === workspace.defaultFolderId);
  return target?.path ?? workspace.folders[0].path;
}

export function findWorkspaceFolderByPath(
  workspace: WorkspaceSnapshot | Partial<WorkspaceSnapshot> | null | undefined,
  targetPath: string
): WorkspaceFolderSnapshot | null {
  if (!workspace || !Array.isArray(workspace.folders)) {
    return null;
  }
  const normalizedTarget = targetPath.replace(/\\/g, "/");
  return (
    workspace.folders.find((folder) => {
      const normalizedFolder = folder.path.replace(/\\/g, "/");
      return (
        normalizedTarget === normalizedFolder ||
        normalizedTarget.startsWith(normalizedFolder.endsWith("/") ? normalizedFolder : `${normalizedFolder}/`)
      );
    }) ?? null
  );
}

export type AppAccessPermission = "workspace_only" | "full_disk_access";

export type AppSettings = {
  accessPermission: AppAccessPermission;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  llmContextWindowTokens: number;
  llmMaxOutputTokens: number;
  maxToolIterations: number;
  isTaskPanelCollapsed: boolean;
};

export type CustomInstructionsPreviewSnapshot = {
  content: string;
  effectivePath: string;
  exists: boolean;
  characterCount: number;
};

export function isAppSettingsConfigured(settings: AppSettings): boolean {
  return (
    settings.llmBaseUrl.trim().length > 0 &&
    settings.llmApiKey.trim().length > 0 &&
    settings.llmModel.trim().length > 0
  );
}

export type SessionContextUsageSnapshot = {
  usedTokens: number;
  limitTokens: number;
  usagePercent: number;
  reservedOutputTokens: number;
  effectiveWindowTokens: number;
};

export type SessionStatus =
  | "idle"
  | "resuming"
  | "querying_model"
  | "executing_tool"
  | "waiting_user"
  | "requires_action"
  | "compacting"
  | "retrying"
  | "error";

export type SessionKind = "primary" | "sidechain";

export type SessionTitleSource = "default" | "auto" | "manual";

export type SessionOrigin = "user" | "automation";

export type TaskStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "blocked";

export type TaskKind = "user_request" | "subagent";

export type TaskPlanStepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "blocked";

export type TaskPlanStepSnapshot = {
  id: string;
  title: string;
  description: string | null;
  status: TaskPlanStepStatus;
  acceptanceCriteria: string[];
  notes: string | null;
  updatedAt: string;
};

export type SubagentTaskSnapshot = {
  agentType: string;
  description: string | null;
  reason: string | null;
  expectedOutput: string | null;
  acceptanceCriteria: string[];
  outputContract: string[];
  readOnly: boolean;
  contextMode: string | null;
  executionMode: string | null;
  lifecycleStatus: string | null;
  startedAt: string | null;
  completedAt: string | null;
  parentNotifiedAt: string | null;
  allowedTools: string[];
  handoff: {
    summary: string;
    status: string;
    changedFiles: string[];
    verification: string[];
    riskLevel: string;
    riskNotes: string | null;
    requiresAction: boolean;
  } | null;
};

export type TaskVerificationKind =
  | "command"
  | "browser"
  | "web"
  | "subagent"
  | "manual";

export type TaskVerificationStatus = "passed" | "failed" | "not_run";

export type TaskVerificationSnapshot = {
  kind: TaskVerificationKind;
  label: string;
  status: TaskVerificationStatus;
  summary: string;
  command: string | null;
};

export type TaskResolutionSnapshot = {
  outcome: string;
  changedFiles: string[];
  verification: TaskVerificationSnapshot[];
  risks: string[];
  requiresUserAction: boolean;
};

export type TaskSnapshot = {
  id: string;
  workspaceId: string;
  sessionId: string;
  parentTaskId: string | null;
  childSessionId: string | null;
  kind: TaskKind;
  title: string;
  input: string;
  plan: TaskPlanStepSnapshot[];
  latestSummary: string | null;
  status: TaskStatus;
  errorText: string | null;
  resolution: TaskResolutionSnapshot | null;
  subagent?: SubagentTaskSnapshot | null;
  createdAt: string;
  updatedAt: string;
};

export type AutomationKind = "cron" | "heartbeat";

export type AutomationStatus = "active" | "paused";

export type AutomationSessionStrategy = "new_session" | "reuse_latest";

export type AutomationSchedulePreset = "hourly" | "daily" | "weekdays" | "weekly" | "custom";

export type AutomationScheduleSnapshot =
  | {
      preset: "hourly";
      kind: "heartbeat";
      intervalMinutes: number;
    }
  | {
      preset: "daily";
      kind: "heartbeat";
      hour: number;
      minute: number;
    }
  | {
      preset: "weekdays";
      kind: "heartbeat";
      hour: number;
      minute: number;
    }
  | {
      preset: "weekly";
      kind: "heartbeat";
      weekday: 0 | 1 | 2 | 3 | 4 | 5 | 6;
      hour: number;
      minute: number;
    }
  | {
      preset: "custom";
      kind: "heartbeat";
      intervalMinutes: number;
    };

export type AutomationSnapshot = {
  id: string;
  workspaceId: string;
  workspaceRoot: string;
  name: string;
  prompt: string;
  kind: AutomationKind;
  status: AutomationStatus;
  sessionStrategy: AutomationSessionStrategy;
  schedule: AutomationScheduleSnapshot;
  lastRunAt: string | null;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AutomationRunStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type AutomationRunSnapshot = {
  id: string;
  automationId: string;
  workspaceId: string;
  workspaceRoot: string;
  sessionId: string | null;
  taskId: string | null;
  trigger: "scheduled" | "manual";
  status: AutomationRunStatus;
  summary: string | null;
  errorText: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SessionSnapshot = {
  id: string;
  workspaceId: string;
  title: string;
  titleSource: SessionTitleSource;
  kind: SessionKind;
  sessionOrigin?: SessionOrigin;
  status: SessionStatus;
  parentSessionId: string | null;
  taskId: string | null;
  latestUserPrompt: string | null;
  latestPromptId?: string | null;
  latestToolCallId: string | null;
  latestToolName: ToolName | null;
  lastMessageAt: string | null;
  messageCount: number;
  compactedMessageCount: number;
  contextUsage?: SessionContextUsageSnapshot | null;
  createdAt: string;
  updatedAt: string;
};

export type TranscriptMessageRole = "user" | "assistant" | "system" | "tool" | "attachment";

export type TranscriptMessageKind =
  | "text"
  | "tool_use"
  | "tool_result"
  | "status"
  | "error"
  | "summary"
  | "progress"
  | "attachment"
  | "interrupted";

export type TranscriptTextContentBlock = {
  type: "text";
  text: string;
};

export type TranscriptThinkingContentBlock = {
  type: "thinking";
  thinking: string;
  redacted?: boolean;
};

export type TranscriptToolUseContentBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
};

export type TranscriptToolResultContentBlock = {
  type: "tool_result";
  tool_use_id: string;
  tool_name?: string | null;
  content:
    | string
    | Array<{
        type: "text";
        text: string;
      }>
    | Record<string, unknown>;
  is_error?: boolean;
};

export type TranscriptContentBlock =
  | TranscriptTextContentBlock
  | TranscriptThinkingContentBlock
  | TranscriptToolUseContentBlock
  | TranscriptToolResultContentBlock;

export type TranscriptMessageSnapshot = {
  id: string;
  sessionId: string;
  sequenceNo: number;
  role: TranscriptMessageRole;
  kind: TranscriptMessageKind;
  parentMessageId?: string | null;
  logicalParentMessageId?: string | null;
  isSidechain?: boolean;
  agentId?: string | null;
  taskId?: string | null;
  promptId?: string | null;
  subtype?: string | null;
  content?: TranscriptContentBlock[] | null;
  metadata?: Record<string, unknown> | null;
  thought?: string | null;
  contentText: string;
  contentJson?: Record<string, unknown> | null;
  attachments?: AttachmentAssetSnapshot[] | null;
  createdAt: string;
};

export type TranscriptDisplayDiffLine = {
  type: "context" | "add" | "remove";
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
};

export type TranscriptDisplayDiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: TranscriptDisplayDiffLine[];
  truncated?: boolean;
};

export type TranscriptFileChangeDisplay = {
  kind: "file_change";
  action: "created" | "edited";
  path: string;
  displayPath: string;
  additions: number;
  deletions: number;
  hunks: TranscriptDisplayDiffHunk[];
  truncated?: boolean;
};

export type TranscriptDisplayPayload = TranscriptFileChangeDisplay;

export type SessionCompactionSnapshot = {
  sessionId: string;
  upToSequenceNo: number;
  summaryText: string;
  summaryVersion: number;
  structuredSummary: {
    facts: string[];
    completedActions: string[];
    openQuestions: string[];
    filesTouched: string[];
    taskState: string[];
    skillsUsed: string[];
    skillConstraints: string[];
    skillResourcesLoaded: string[];
  };
  createdAt: string;
};

export type OpenWorkspaceResult = {
  workspace: WorkspaceSnapshot;
  currentSession: SessionSnapshot;
  sessions: SessionSnapshot[];
  tasks: TaskSnapshot[];
  messages: TranscriptMessageSnapshot[];
};

export type WorkspaceSidebarGroup = {
  workspace: WorkspaceSnapshot;
  sessions: SessionSnapshot[];
  currentSessionId: string | null;
  isCollapsed: boolean;
  isOverflowExpanded: boolean;
  sessionListMode?: "default" | "automation";
};

export type SidebarSnapshot = {
  groups: WorkspaceSidebarGroup[];
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
};

export type AppStateSnapshot = {
  sidebar: SidebarSnapshot;
  workspace: WorkspaceSnapshot | null;
  session: SessionSnapshot | null;
  sessions: SessionSnapshot[];
  tasks: TaskSnapshot[];
  messages: TranscriptMessageSnapshot[];
  skillLibrary: SkillLibrarySnapshot;
  browserSession: BrowserSessionSnapshot | null;
};

export type PendingAttachmentInput =
  | {
      kind: "local_file";
      localPath: string;
      originalName?: string;
      mimeType?: string;
    }
  | {
      kind: "inline_data";
      fileName: string;
      mimeType: string;
      bytesBase64: string;
    };

export type SendMessageInput = {
  workspaceId: string;
  sessionId: string;
  content: string;
  attachments?: PendingAttachmentInput[];
};

export type SendMessageResult = {
  session: SessionSnapshot;
  message: TranscriptMessageSnapshot;
};

export type ContinueSessionInput = SendMessageInput;

export type ContinueSessionResult = SendMessageResult;

export type CreateSessionInput = {
  workspaceId: string;
  title?: string;
  parentSessionId?: string | null;
  kind?: SessionKind;
  taskId?: string | null;
};

export type CreateSessionResult = {
  session: SessionSnapshot;
  sessions: SessionSnapshot[];
  messages: TranscriptMessageSnapshot[];
};

export type SelectSessionInput = {
  workspaceId: string;
  sessionId: string;
};

export type SelectSessionResult = {
  session: SessionSnapshot;
  sessions: SessionSnapshot[];
  messages: TranscriptMessageSnapshot[];
};

export type DeleteSessionInput = {
  workspaceId: string;
  sessionId: string;
};

export type RenameSessionInput = {
  workspaceId: string;
  sessionId: string;
  title: string;
};

export type CancelSessionInput = {
  workspaceId: string;
  sessionId: string;
  reason?: string;
};

export type CreateWorkspaceInput = {
  name?: string;
  folderPaths?: string[];
  folders?: Array<{ name?: string; path: string }>;
};

export type AddWorkspaceFoldersInput = {
  workspaceId: string;
  folderPaths: string[];
};

export type RemoveWorkspaceFolderInput = {
  workspaceId: string;
  folderId: string;
};

export type SetWorkspaceDefaultFolderInput = {
  workspaceId: string;
  folderId: string;
};

export type RenameWorkspaceInput = {
  workspaceId: string;
  name: string;
};

export type CloseWorkspaceInput = {
  workspaceId: string;
};

export type OpenWorkspaceInFinderInput = {
  workspaceId: string;
  folderId?: string;
  folderPath?: string;
};

export type ReorderWorkspacesInput = {
  workspaceIds: string[];
};

export type SetWorkspaceCollapsedInput = {
  workspaceId: string;
  isCollapsed: boolean;
};

export type SetWorkspaceOverflowExpandedInput = {
  workspaceId: string;
  isOverflowExpanded: boolean;
};

export type SetWorkspaceSessionListModeInput = {
  workspaceId: string;
  sessionListMode: "default" | "automation";
};

export type ListAutomationsInput = {
  workspaceId?: string | null;
};

export type GetAutomationInput = {
  automationId: string;
};

export type CreateAutomationInput = {
  workspaceId: string;
  name: string;
  prompt: string;
  schedule: AutomationScheduleSnapshot;
  status?: AutomationStatus;
};

export type UpdateAutomationInput = {
  automationId: string;
  name?: string;
  prompt?: string;
  schedule?: AutomationScheduleSnapshot;
  status?: AutomationStatus;
};

export type DeleteAutomationInput = {
  automationId: string;
};

export type TriggerAutomationInput = {
  automationId: string;
};

export type OpenAttachmentInput = {
  workspaceId: string;
  sessionId: string;
  assetId: string;
};

export type SaveAttachmentInput = {
  workspaceId: string;
  sessionId: string;
  assetId: string;
};

export type RuntimeStreamBlock =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "thinking";
      thinking: string;
    }
  | {
      type: "tool_call";
      toolCallIndex: number;
      toolCallId: string | null;
      toolName: string;
      argumentsJson: string;
    };

export type RuntimeStreamDelta =
  | {
      type: "text_delta";
      textDelta: string;
    }
  | {
      type: "thought_delta";
      thoughtDelta: string;
    }
  | {
      type: "tool_call_delta";
      toolCallIndex: number;
      toolCallId: string | null;
      toolName: string | null;
      argumentsDelta: string;
    }
  | {
      type: "block_snapshot";
      blocks: RuntimeStreamBlock[];
    }
  | {
      type: "completed";
      finishReason: string | null;
    };

export type RuntimeEvent =
  | {
      eventId: string;
      eventType: "workspace.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        workspace: WorkspaceSnapshot;
        currentSession: SessionSnapshot;
        sessions: SessionSnapshot[];
        tasks: TaskSnapshot[];
        skillLibrary: SkillLibrarySnapshot;
        browserSession: BrowserSessionSnapshot | null;
      };
    }
  | {
      eventId: string;
      eventType: "session.created";
      workspaceId: string;
      occurredAt: string;
      payload: {
        session: SessionSnapshot;
        sessions: SessionSnapshot[];
        skillLibrary?: SkillLibrarySnapshot;
        browserSession?: BrowserSessionSnapshot | null;
      };
    }
  | {
      eventId: string;
      eventType: "session.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        session: SessionSnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "session.selected";
      workspaceId: string;
      occurredAt: string;
      payload: {
        session: SessionSnapshot;
        sessions: SessionSnapshot[];
        messages: TranscriptMessageSnapshot[];
        skillLibrary: SkillLibrarySnapshot;
        browserSession: BrowserSessionSnapshot | null;
      };
    }
  | {
      eventId: string;
      eventType: "session.message.created";
      workspaceId: string;
      occurredAt: string;
      payload: {
        sessionId: string;
        message: TranscriptMessageSnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "session.stream.delta";
      workspaceId: string;
      occurredAt: string;
      payload: {
        sessionId: string;
        delta: RuntimeStreamDelta;
      };
    }
  | {
      eventId: string;
      eventType: "task.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        task: TaskSnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "skill.library.updated";
      workspaceId: string | null;
      occurredAt: string;
      payload: {
        skillLibrary: SkillLibrarySnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "browser.session.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        sessionId: string;
        browserSession: BrowserSessionSnapshot | null;
      };
    };

export type WorkspaceEntrySnapshot = {
  name: string;
  path: string;
  isDirectory: boolean;
};

export type ListWorkspaceDirectoryInput = {
  workspaceId: string;
  dirPath?: string;
};

export type ListWorkspaceDirectoryResult = {
  entries: WorkspaceEntrySnapshot[];
};

export interface DesktopApi {
  bootstrapApp(): Promise<AppStateSnapshot>;
  openWorkspace(rootPath?: string): Promise<AppStateSnapshot | null>;
  createWorkspace(input?: CreateWorkspaceInput): Promise<AppStateSnapshot>;
  addWorkspaceFolders(input: AddWorkspaceFoldersInput): Promise<AppStateSnapshot>;
  removeWorkspaceFolder(input: RemoveWorkspaceFolderInput): Promise<AppStateSnapshot>;
  setWorkspaceDefaultFolder(input: SetWorkspaceDefaultFolderInput): Promise<AppStateSnapshot>;
  renameWorkspace(input: RenameWorkspaceInput): Promise<AppStateSnapshot>;
  closeWorkspace(input: CloseWorkspaceInput): Promise<AppStateSnapshot>;
  openWorkspaceInFinder(input: OpenWorkspaceInFinderInput): Promise<void>;
  openAttachment(input: OpenAttachmentInput): Promise<void>;
  saveAttachment(input: SaveAttachmentInput): Promise<void>;
  getAppSettings(): Promise<AppSettings>;
  updateAppSettings(input: Partial<AppSettings>): Promise<AppSettings>;
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>;
  continueSession(input: ContinueSessionInput): Promise<ContinueSessionResult>;
  createSession(input: CreateSessionInput): Promise<AppStateSnapshot>;
  selectSession(input: SelectSessionInput): Promise<AppStateSnapshot>;
  renameSession(input: RenameSessionInput): Promise<AppStateSnapshot>;
  deleteSession(input: DeleteSessionInput): Promise<AppStateSnapshot>;
  cancelSession(input: CancelSessionInput): Promise<AppStateSnapshot>;
  truncateSession(input: {
    workspaceId: string;
    sessionId: string;
    upToSequenceNo: number;
    newPrompt?: string;
    attachments?: PendingAttachmentInput[];
  }): Promise<SendMessageResult | null>;
  reorderWorkspaces(input: ReorderWorkspacesInput): Promise<AppStateSnapshot>;
  setWorkspaceCollapsed(input: SetWorkspaceCollapsedInput): Promise<AppStateSnapshot>;
  setWorkspaceOverflowExpanded(input: SetWorkspaceOverflowExpandedInput): Promise<AppStateSnapshot>;
  setWorkspaceSessionListMode(input: SetWorkspaceSessionListModeInput): Promise<AppStateSnapshot>;
  listAutomations(input?: ListAutomationsInput): Promise<AutomationSnapshot[]>;
  getAutomation(input: GetAutomationInput): Promise<AutomationSnapshot | null>;
  createAutomation(input: CreateAutomationInput): Promise<AutomationSnapshot>;
  updateAutomation(input: UpdateAutomationInput): Promise<AutomationSnapshot>;
  deleteAutomation(input: DeleteAutomationInput): Promise<void>;
  listAutomationRuns(input: GetAutomationInput): Promise<AutomationRunSnapshot[]>;
  triggerAutomationNow(input: TriggerAutomationInput): Promise<AutomationRunSnapshot>;
  reloadSkills(input?: ReloadSkillsInput): Promise<AppStateSnapshot>;
  importSkill(input: ImportSkillInput): Promise<AppStateSnapshot>;
  exportSkill(input: ExportSkillInput): Promise<AppStateSnapshot>;
  listWorkspaceDirectory(input: ListWorkspaceDirectoryInput): Promise<ListWorkspaceDirectoryResult>;
  openExternalPath(filePath: string): Promise<void>;
  openInstructionsFile(): Promise<void>;
  readCustomInstructionsPreview(): Promise<CustomInstructionsPreviewSnapshot>;
  onRuntimeEvent(listener: (event: RuntimeEvent) => void): () => void;
}

export function getTranscriptMessageMetadata(
  message: TranscriptMessageSnapshot
): Record<string, unknown> | null {
  return message.metadata ?? message.contentJson ?? null;
}

export function getTranscriptMessageText(message: TranscriptMessageSnapshot): string {
  const textBlocks = (message.content ?? [])
    .filter((block): block is TranscriptTextContentBlock => block.type === "text")
    .map((block) => block.text);
  if (textBlocks.length > 0) {
    return textBlocks.join("\n");
  }

  return message.contentText ?? "";
}

export function getTranscriptMessagePromptText(
  message: TranscriptMessageSnapshot | null | undefined,
  options?: {
    attachmentLabel?: string;
    maxAttachmentNames?: number;
  }
): string {
  if (!message) {
    return "";
  }

  const text = getTranscriptMessageText(message).trim();
  const attachmentSummary = buildAttachmentPromptSummary(message.attachments, {
    label: options?.attachmentLabel,
    maxNames: options?.maxAttachmentNames
  });
  if (text && attachmentSummary) {
    return `${text}\n\n${attachmentSummary}`;
  }

  return text || attachmentSummary || "";
}

export function getTranscriptMessageTitleText(
  message: TranscriptMessageSnapshot | null | undefined,
  options?: {
    maxAttachmentNames?: number;
  }
): string {
  if (!message) {
    return "";
  }

  const text = getTranscriptMessageText(message).trim();
  if (text) {
    return text;
  }

  return summarizeAttachmentNames(message.attachments, {
    maxNames: options?.maxAttachmentNames
  }) ?? "";
}

export function getTranscriptMessageThinking(message: TranscriptMessageSnapshot): string[] {
  return (message.content ?? [])
    .filter((block): block is TranscriptThinkingContentBlock => block.type === "thinking")
    .map((block) => block.thinking);
}

export function getTranscriptToolUseBlock(
  message: TranscriptMessageSnapshot
): TranscriptToolUseContentBlock | null {
  const blocks = message.content ?? [];
  const block = blocks.find(
    (entry): entry is TranscriptToolUseContentBlock => entry.type === "tool_use"
  );
  if (block) {
    return block;
  }

  const metadata = getTranscriptMessageMetadata(message);
  const toolCallId = typeof metadata?.toolCallId === "string" ? metadata.toolCallId : null;
  const toolName = typeof metadata?.toolName === "string" ? metadata.toolName : null;
  const input =
    metadata?.input && typeof metadata.input === "object"
      ? (metadata.input as Record<string, unknown>)
      : null;
  if (!toolCallId || !toolName || !input) {
    return null;
  }

  return {
    type: "tool_use",
    id: toolCallId,
    name: toolName,
    input
  };
}

export function getTranscriptToolResultBlock(
  message: TranscriptMessageSnapshot
): TranscriptToolResultContentBlock | null {
  const blocks = message.content ?? [];
  const block = blocks.find(
    (entry): entry is TranscriptToolResultContentBlock => entry.type === "tool_result"
  );
  if (block) {
    return block;
  }

  const metadata = getTranscriptMessageMetadata(message);
  const toolCallId = typeof metadata?.toolCallId === "string" ? metadata.toolCallId : null;
  if (!toolCallId) {
    return null;
  }

  return {
    type: "tool_result",
    tool_use_id: toolCallId,
    tool_name: typeof metadata?.toolName === "string" ? metadata.toolName : null,
    content: getTranscriptMessageText(message),
    is_error: message.kind === "error"
  };
}

export function getTranscriptToolCallId(message: TranscriptMessageSnapshot): string | null {
  return getTranscriptToolUseBlock(message)?.id ?? getTranscriptToolResultBlock(message)?.tool_use_id ?? null;
}

export function getTranscriptToolName(message: TranscriptMessageSnapshot): string | null {
  return (
    getTranscriptToolUseBlock(message)?.name ??
    getTranscriptToolResultBlock(message)?.tool_name ??
    null
  );
}

export function getTranscriptToolInput(
  message: TranscriptMessageSnapshot
): Record<string, unknown> | null {
  return getTranscriptToolUseBlock(message)?.input ?? null;
}

export function getTranscriptToolResultText(message: TranscriptMessageSnapshot): string {
  const block = getTranscriptToolResultBlock(message);
  if (!block) {
    return getTranscriptMessageText(message);
  }

  if (typeof block.content === "string") {
    return block.content;
  }

  if (Array.isArray(block.content)) {
    return block.content
      .filter((entry): entry is { type: "text"; text: string } => entry.type === "text")
      .map((entry) => entry.text)
      .join("\n");
  }

  return getTranscriptMessageText(message);
}

export function containsToolCallMarkup(text: string | null | undefined): boolean {
  const value = text?.trim() ?? "";
  return /<arg_key>|<arg_value>|<tool_call>/i.test(value);
}

export function isSimulatedToolCallText(text: string | null | undefined): boolean {
  const value = text?.trim() ?? "";
  if (!value) {
    return false;
  }

  const hasCallingPrefix = /^Calling\s+[A-Za-z][A-Za-z0-9_]*\b/i.test(value);
  const hasMarkupTokens = /<arg_key>|<arg_value>|<tool_call>|<tool_name>|<\/arg_key>|<\/arg_value>|<\/tool_call>/i.test(value);
  const hasFunctionNameToken = /\bfunction\.name\b/i.test(value);
  const hasArgumentsObjectToken = /\barguments\s*:\s*\{/i.test(value);

  if (hasCallingPrefix && (hasMarkupTokens || hasFunctionNameToken || hasArgumentsObjectToken)) {
    return true;
  }

  return hasMarkupTokens && (hasFunctionNameToken || hasArgumentsObjectToken);
}

export function parseToolNameFromText(text: string | null | undefined): ToolName | null {
  const value = text?.trim() ?? "";
  if (!value) {
    return null;
  }

  const explicitNamePatterns = [
    /<tool_name>\s*([A-Za-z][A-Za-z0-9_]*)\s*<\/tool_name>/i,
    /\bCalling\s+([A-Za-z][A-Za-z0-9_]*)\b/i,
    /<arg_key>\s*([A-Za-z][A-Za-z0-9_]*)\s*<\/arg_key>/i,
    /<arg_key>\s*([A-Za-z][A-Za-z0-9_]*)\s*<arg_key>/i
  ];

  for (const pattern of explicitNamePatterns) {
    const matched = pattern.exec(value);
    const candidate = matched?.[1] ?? null;
    if (candidate && KNOWN_TOOL_NAMES.includes(candidate as ToolName)) {
      return candidate as ToolName;
    }
  }

  return null;
}

export function parseToolArgumentsFromText(
  text: string | null | undefined
): Record<string, unknown> | null {
  const value = text?.trim() ?? "";
  if (!value) {
    return null;
  }

  const args: Record<string, unknown> = {};
  const pairPattern =
    /<arg_key>\s*([^<\r\n]+?)\s*<\/arg_key>\s*<arg_value>\s*([\s\S]*?)\s*<\/arg_value>/gi;
  let matched = false;

  for (const pair of value.matchAll(pairPattern)) {
    matched = true;
    const key = pair[1]?.trim();
    const argValue = pair[2]?.trim() ?? "";
    if (!key) {
      continue;
    }
    args[key] = argValue;
  }

  if (matched) {
    return args;
  }

  const jsonBlockMatch = /<tool_call>\s*(\{[\s\S]*\})\s*<\/tool_call>/i.exec(value);
  if (!jsonBlockMatch) {
    return null;
  }

  try {
    return JSON.parse(jsonBlockMatch[1]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseTextualToolCallMarkup(
  text: string | null | undefined
): { toolName: ToolName; arguments: Record<string, unknown> } | null {
  const toolName = parseToolNameFromText(text);
  const argumentsObject = parseToolArgumentsFromText(text);
  if (!toolName || !argumentsObject) {
    return null;
  }

  return {
    toolName,
    arguments: argumentsObject
  };
}

export * from "./browser.ts";
export * from "./skills.ts";

export function sanitizeAssistantTextForDisplay(
  text: string | null | undefined,
  hasToolCalls: boolean
): string | null {
  const trimmed = text?.trim() ?? "";
  if (!trimmed) {
    return null;
  }

  if (isSimulatedToolCallText(trimmed)) {
    return null;
  }

  if (hasToolCalls && (/^Calling\s+[A-Za-z][A-Za-z0-9_]*\b/i.test(trimmed) || containsToolCallMarkup(trimmed))) {
    return null;
  }

  return trimmed;
}
