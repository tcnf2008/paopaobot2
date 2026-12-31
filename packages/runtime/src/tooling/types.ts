import type { TranscriptContentBlock, TranscriptMessageSnapshot } from "@paopao/shared";
import type {
  BrowserSessionSnapshot,
  ActiveSkillSnapshot,
  AppAccessPermission,
  ArtifactKind,
  SessionSnapshot,
  SkillContentLoadRequest,
  TaskResolutionSnapshot,
  SkillContentSnapshot,
  SkillListFilterInput,
  SkillSnapshot,
  ToolName,
  TranscriptDisplayPayload,
  WorkspaceSnapshot
} from "@paopao/shared";
import type {
  SubagentContextMode,
  SubagentExecutionMode,
  SubagentHandoff
} from "../agents/SubagentTypes.ts";
import type { MemoryStore } from "../persistence/MemoryStore.ts";
import type { SubagentStore } from "../persistence/SubagentStore.ts";
import type { TaskStore } from "../persistence/TaskStore.ts";
import type { MemoryConsolidationPipeline } from "../memory/MemoryConsolidationPipeline.ts";
import type { TaskSnapshot } from "@paopao/shared";
import type { SkillUsageStore } from "../skills/SkillUsageStore.ts";
import type { WebFetchServiceLike } from "../capabilities/webFetch/types.ts";

export type JsonSchema =
  | {
      type: "object";
      properties?: Record<string, JsonSchema>;
      required?: string[];
      additionalProperties?: boolean;
      description?: string;
    }
  | {
      type: "array";
      items?: JsonSchema;
      description?: string;
      minItems?: number;
    }
  | {
      type: "string" | "integer" | "number" | "boolean";
      enum?: Array<string | number | boolean>;
      description?: string;
      minimum?: number;
      maximum?: number;
    };

export type ModelToolDefinition = {
  name: ToolName;
  description: string;
  input_schema: JsonSchema;
};

export type ToolPathScope = {
  allowedRoots?: string[];
  sessionDataDir?: string;
  sessionOutputDir?: string;
  sessionScratchDir?: string;
};

export type SessionWorkingDirectories = {
  allowedRoots: string[];
  sessionDataDir: string;
  sessionOutputDir: string;
  sessionScratchDir: string;
};

export type ToolCommandParseContext = {
  workspaceRoot: string;
  accessPermission: AppAccessPermission;
} & ToolPathScope;

export type ToolExecutionContext = {
  promptId?: string | null;
  workspaceRoot: string;
  workspaceRoots?: string[];
  defaultCwd?: string;
  accessPermission: AppAccessPermission;
  appSettings: import("@paopao/shared").AppSettings;
  sessionId?: string;
  workspaceId?: string;
  signal?: AbortSignal;
  transcriptMessages?: TranscriptMessageSnapshot[];
  webSearchBrowserFactory?: () => Promise<{
    newPage(): Promise<{
      goto(
        url: string,
        options?: {
          waitUntil?: "domcontentloaded" | "load" | "networkidle0" | "networkidle2";
          timeout?: number;
        }
      ): Promise<unknown>;
      waitForSelector(
        selector: string,
        options?: {
          timeout?: number;
        }
      ): Promise<unknown>;
      evaluate<T>(pageFunction: (...args: any[]) => unknown, ...args: any[]): Promise<T>;
      close(): Promise<void>;
    }>;
    close(): Promise<void>;
  }>;
  memoryStore?: MemoryStore;
  memoryConsolidationPipeline?: MemoryConsolidationPipeline;
  taskStore?: TaskStore;
  subagentStore?: SubagentStore;
  agentType?: string | null;
  webFetchService?: WebFetchServiceLike;
  skillUsageStore?: SkillUsageStore;
  listSkills?: (workspaceRoot: string, input?: SkillListFilterInput) => SkillSnapshot[];
  loadSkill?: (workspaceRoot: string, input: SkillContentLoadRequest) => SkillContentSnapshot | null;
  runSkillScript?: (input: {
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
  getBrowserSession?: (workspaceRoot: string, workspaceId: string, sessionId: string) => BrowserSessionSnapshot | null;
  openBrowserPage?: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    url: string;
  }) => Promise<BrowserSessionSnapshot>;
  inspectBrowserPage?: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    selector?: string;
    maxChars?: number;
  }) => Promise<BrowserSessionSnapshot>;
  actOnBrowserPage?: (input: {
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
  screenshotBrowserPage?: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
  }) => Promise<BrowserSessionSnapshot>;
  activateSkill?: (input: {
    rootPath: string;
    workspaceId: string;
    sessionId: string;
    skillId: string;
    triggerMode: "explicit" | "suggested" | "auto" | "manual";
    selectionReasons: string[];
  }) => ActiveSkillSnapshot;
  recordSkillLoad?: (input: {
    rootPath: string;
    sessionId: string;
    skillId: string;
    loadLevel: import("@paopao/shared").SkillLoadLevel;
    loadedSections?: import("@paopao/shared").SkillSectionName[];
    loadedResourcePaths?: string[];
  }) => ActiveSkillSnapshot | null;
  cancelTask?: (input: {
    workspaceRoot: string;
    taskId: string;
    reason?: string;
  }) => TaskSnapshot;
  createTask?: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    parentTaskId?: string | null;
    title: string;
    input: string;
    plan?: import("@paopao/shared").TaskPlanStepSnapshot[];
  }) => TaskSnapshot;
  listTasks?: (input: {
    workspaceRoot: string;
    visibleOnly?: boolean;
  }) => TaskSnapshot[];
  updateTask?: (input: {
    workspaceRoot: string;
    taskId: string;
    title?: string;
    status?: TaskSnapshot["status"];
    plan?: import("@paopao/shared").TaskPlanStepSnapshot[];
    latestSummary?: string | null;
    errorText?: string | null;
    resolution?: TaskResolutionSnapshot | null;
  }) => TaskSnapshot;
  attachFile?: (input: {
    workspaceRoot: string;
    workspaceId: string;
    sessionId: string;
    filePath: string;
    source: import("@paopao/shared").AttachmentSource;
  }) => import("@paopao/shared").AttachmentAssetSnapshot;
  workspace?: WorkspaceSnapshot;
  session?: SessionSnapshot;
  onTaskUpdated?: (workspaceId: string, task: TaskSnapshot) => void;
  spawnSubagent?: (input: {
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
} & ToolPathScope;

export type ToolValidationResult =
  | {
      result: true;
    }
  | {
      result: false;
      message: string;
      code?: string;
      llmContent?: Record<string, unknown>;
    };

export type PersistedToolResultRef = {
  artifactId: string;
  storageUri: string;
  sizeBytes: number;
  preview: string;
  previewSizeBytes: number;
};

export type ToolExecutionOutput = {
  rawOutputText: string;
  preview: string;
  mimeType: string;
  artifactKind?: ArtifactKind;
  display?: TranscriptDisplayPayload | null;
  llmContent: Record<string, unknown>;
  buildPersistedLlmContent?: (persisted: PersistedToolResultRef) => Record<string, unknown>;
  newMessages?: Array<{
    role: TranscriptMessageSnapshot["role"];
    kind: TranscriptMessageSnapshot["kind"];
    content?: TranscriptContentBlock[];
    metadata?: Record<string, unknown>;
    contentText?: string;
    contentJson?: Record<string, unknown>;
    attachments?: import("@paopao/shared").AttachmentAssetSnapshot[] | null;
  }>;
  contextModifier?: {
    requiresAction?: boolean;
    latestSummary?: string | null;
  };
};

export class ToolExecutionError extends Error {
  readonly code: string;

  readonly llmContent?: Record<string, unknown>;

  constructor(message: string, options: { code: string; llmContent?: Record<string, unknown> }) {
    super(message);
    this.name = "ToolExecutionError";
    this.code = options.code;
    this.llmContent = options.llmContent;
  }
}

export type RuntimeTool<Name extends ToolName, Input extends Record<string, unknown>> = {
  name: Name;
  aliases: string[];
  description: string;
  inputSchema: JsonSchema;
  maxResultSizeChars: number;
  isReadOnly: boolean;
  isDestructive: boolean;
  isConcurrencySafe: boolean;
  hiddenFromModel?: boolean;
  parseCommand: (argsText: string, context: ToolCommandParseContext) => Input | null;
  normalizeInput: (input: Record<string, unknown>, context: ToolCommandParseContext) => Input;
  validateInput?: (
    input: Input,
    context: ToolExecutionContext
  ) => Promise<ToolValidationResult | void> | ToolValidationResult | void;
  getInputSummary: (input: Input) => string;
  getStepTitle: (input: Input) => string;
  execute: (input: Input, context: ToolExecutionContext) => Promise<ToolExecutionOutput>;
};

export type RuntimeToolAny = RuntimeTool<ToolName, any>;

export type ToolCallPlan<Name extends ToolName = ToolName, Input extends Record<string, unknown> = Record<string, unknown>> = {
  toolName: Name;
  input: Input;
  inputJson: string;
  inputSummary: string;
  stepTitle: string;
};
