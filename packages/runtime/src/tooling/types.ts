import type { TranscriptMessageSnapshot } from "@paopao/shared";
import type {
  AppAccessPermission,
  ArtifactKind,
  ToolName,
  TranscriptDisplayPayload
} from "@paopao/shared";
import type { MemoryStore } from "../persistence/MemoryStore.ts";
import type { SubagentStore } from "../persistence/SubagentStore.ts";
import type { TaskStore } from "../persistence/TaskStore.ts";
import type { MemoryConsolidationPipeline } from "../memory/MemoryConsolidationPipeline.ts";
import type { CoreMemoryRewritePipeline } from "../memory/CoreMemoryRewritePipeline.ts";
import type { TaskSnapshot } from "@paopao/shared";
import type { PythonSidecarClientLike } from "../integrations/pythonSidecar/types.ts";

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

export type ToolCommandParseContext = {
  workspaceRoot: string;
  accessPermission: AppAccessPermission;
};

export type ToolExecutionContext = {
  workspaceRoot: string;
  accessPermission: AppAccessPermission;
  sessionId?: string;
  transcriptMessages?: TranscriptMessageSnapshot[];
  memoryStore?: MemoryStore;
  memoryConsolidationPipeline?: MemoryConsolidationPipeline;
  coreMemoryRewritePipeline?: CoreMemoryRewritePipeline;
  taskStore?: TaskStore;
  subagentStore?: SubagentStore;
  agentType?: string | null;
  pythonSidecarClient?: PythonSidecarClientLike;
  cancelTask?: (input: {
    workspaceRoot: string;
    taskId: string;
    reason?: string;
  }) => TaskSnapshot;
};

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
    contentText: string;
    contentJson?: Record<string, unknown>;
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
