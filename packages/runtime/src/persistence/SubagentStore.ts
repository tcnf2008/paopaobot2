import fs from "node:fs";
import type { ToolName } from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout } from "./storageLayout.ts";
import type { MemoryLocation } from "../memory/types.ts";
import type {
  SubagentContextMode,
  SubagentExecutionMode,
  SubagentHandoff
} from "../agents/SubagentTypes.ts";

export type SubagentLifecycleStatus =
  | "running"
  | "completed"
  | "failed"
  | "killed"
  | "abandoned";

export type SubagentMetadata = {
  agentType: string;
  description?: string;
  reason?: string;
  expectedOutput?: string;
  acceptanceCriteria?: string[];
  outputContract?: string[];
  readOnly?: boolean;
  worktreePath?: string;
  status?: SubagentLifecycleStatus;
  allowedTools?: ToolName[];
  startedAt?: string;
  completedAt?: string;
  parentNotificationMessageId?: string;
  parentNotifiedAt?: string;
  summary?: string;
  errorText?: string;
  contextMode?: SubagentContextMode;
  executionMode?: SubagentExecutionMode;
  handoff?: SubagentHandoff;
  memoryExtraction?: {
    sourceSessionId: string;
    location: MemoryLocation;
    latestSequenceNo: number;
    memoryRoot: string;
  };
};

type SubagentStoreOptions = {
  storageLayout: StorageLayout;
};

export class SubagentStore {
  constructor(private readonly options: SubagentStoreOptions) {}

  writeMetadata(
    rootPath: string,
    parentSessionId: string,
    agentId: string,
    metadata: SubagentMetadata
  ): void {
    const metadataPath = this.options.storageLayout.getSubagentMetaPath(
      rootPath,
      parentSessionId,
      agentId
    );
    this.options.storageLayout.ensureDir(metadataPath);
    writeJsonAtomic(metadataPath, metadata);
  }

  updateMetadata(
    rootPath: string,
    parentSessionId: string,
    agentId: string,
    update: Partial<SubagentMetadata>
  ): SubagentMetadata {
    const current = this.readMetadata(rootPath, parentSessionId, agentId) ?? {};
    const next = {
      ...current,
      ...update
    };
    const agentType = next.agentType;
    if (!agentType) {
      throw new Error(`Subagent metadata agentType is required: ${agentId}`);
    }
    const metadata: SubagentMetadata = { ...next, agentType };
    this.writeMetadata(rootPath, parentSessionId, agentId, metadata);
    return metadata;
  }

  readMetadata(
    rootPath: string,
    parentSessionId: string,
    agentId: string
  ): SubagentMetadata | null {
    const metadataPath = this.options.storageLayout.getSubagentMetaPath(
      rootPath,
      parentSessionId,
      agentId
    );
    if (!fs.existsSync(metadataPath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(metadataPath, "utf8")) as SubagentMetadata;
  }
}
