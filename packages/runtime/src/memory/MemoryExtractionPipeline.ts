import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import { getTranscriptToolInput, getTranscriptToolName } from "@paopao/shared";
import type { SessionSnapshot, TranscriptMessageSnapshot, WorkspaceSnapshot } from "@paopao/shared";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import { MemoryExtractionCursorStore } from "./MemoryExtractionCursorStore.ts";
import { buildMemoryExtractionTaskPrompt } from "../planning/memoryExtractionPrompt.ts";
import { buildWorkspaceMemoryV2ExtractionPrompt } from "../planning/workspaceMemoryV2Prompt.ts";
import { normalizeTranscriptForModel } from "../session/messageProtocol.ts";
import { repairTranscriptForRuntime } from "../session/transcriptProtocol.ts";
import { getAgentDefinition } from "../agents/AgentRegistry.ts";
import type { MemoryLocation, MemoryTopic } from "./types.ts";
import type { TaskStore } from "../persistence/TaskStore.ts";
import type { SubagentStore } from "../persistence/SubagentStore.ts";
import type { StorageLayout } from "../persistence/storageLayout.ts";

type SpawnSubagentInput = {
  workspace: WorkspaceSnapshot;
  parentSession: SessionSnapshot;
  delegationPrompt: string;
  taskPrompt: string;
  title?: string;
  agentType: string;
  contextMode: "none" | "summary" | "recent" | "fork";
  executionMode: "sync" | "background";
  reason?: string;
  expectedOutput?: string;
  acceptanceCriteria?: string[];
  metadata?: {
    memoryExtraction?: {
      sourceSessionId: string;
      location: MemoryLocation;
      latestSequenceNo: number;
      memoryRoot: string;
    };
  };
};

type SpawnSubagentResult = {
  childSessionId: string;
  taskId: string;
  summary: string;
  status: "running" | "completed" | "failed" | "cancelled";
};

type MemoryExtractionPipelineOptions = {
  memoryStore: MemoryStore;
  memoryExtractionCursorStore: MemoryExtractionCursorStore;
  taskStore: TaskStore;
  subagentStore: SubagentStore;
  storageLayout: StorageLayout;
  logger: Logger;
};

function getLocationKey(rootPath: string, location: MemoryLocation): string {
  return `${rootPath}::${location.scope}::${location.agentType ?? ""}`;
}

function renderTargetLabel(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return `agent:${location.agentType ?? "unknown"}`;
  }
  return location.scope;
}

function resolveMemoryRoot(
  storageLayout: StorageLayout,
  workspaceRoot: string,
  location: MemoryLocation
): string {
  if (location.scope === "agent") {
    return storageLayout.getAgentMemoryDir(workspaceRoot, location.agentType ?? "default");
  }
  if (location.scope === "global") {
    return storageLayout.getGlobalMemoryDir();
  }
  return storageLayout.getMemoryDir(workspaceRoot);
}

function buildWorkspaceMemoryFileManifest(memories: MemoryTopic[]): string {
  if (memories.length === 0) {
    return "";
  }

  return memories
    .slice(0, 64)
    .map((memory) => [
      `- file: ${memory.slug}.md`,
      `  title: ${memory.title}`,
      `  type: ${memory.type}`,
      memory.description ? `  description: ${memory.description}` : null,
      memory.updatedAt ? `  updatedAt: ${memory.updatedAt}` : null
    ].filter(Boolean).join("\n"))
    .join("\n");
}

export class MemoryExtractionPipeline {
  constructor(private readonly options: MemoryExtractionPipelineOptions) {}

  async extractFromSession(input: {
    workspace: WorkspaceSnapshot;
    session: SessionSnapshot;
    messages: TranscriptMessageSnapshot[];
    agentType?: string | null;
    spawnSubagent: (input: SpawnSubagentInput) => Promise<SpawnSubagentResult>;
  }): Promise<void> {
    const minMessages = input.session.kind === "sidechain" ? 2 : 4;
    const locations = this.resolveLocations(input.session, input.agentType);
    for (const location of locations) {
      const memoryRoot = resolveMemoryRoot(this.options.storageLayout, input.workspace.rootPath, location);
      fs.mkdirSync(memoryRoot, { recursive: true });
      const cursor = this.options.memoryExtractionCursorStore.getCursor(
        input.workspace.rootPath,
        input.session.id,
        location
      );
      const messagesSinceCursor = input.messages.filter((message) => message.sequenceNo > cursor);
      if (messagesSinceCursor.length === 0) {
        continue;
      }

      const latestSequenceNo = messagesSinceCursor.at(-1)?.sequenceNo ?? 0;
      if (latestSequenceNo <= cursor) {
        continue;
      }

      if (this.containsExplicitMemoryWrite(messagesSinceCursor, memoryRoot)) {
        this.options.memoryExtractionCursorStore.setCursor(
          input.workspace.rootPath,
          input.session.id,
          location,
          latestSequenceNo
        );
        continue;
      }

      const repaired = repairTranscriptForRuntime({
        sessionId: input.session.id,
        messages: messagesSinceCursor
      });
      const normalized = normalizeTranscriptForModel(repaired.runtimeMessages, {
        issues: repaired.issues,
        recentToolResultCount: 2,
        toolResultCharBudget: 800,
        includeImages: false
      });

      if (normalized.messages.length < minMessages) {
        continue;
      }

      if (this.hasRunningExtraction(input.workspace.rootPath, input.session.id, location)) {
        continue;
      }

      const existingManifest = this.options.memoryStore.readIndex(input.workspace.rootPath, location) ?? "";
      const existingMemories = this.options.memoryStore.listMemories(input.workspace.rootPath, location);
      const agentDefinition = location.scope === "agent" && location.agentType
        ? getAgentDefinition(location.agentType)
        : null;

      const taskPrompt = location.scope === "project"
        ? buildWorkspaceMemoryV2ExtractionPrompt({
            newMessageCount: normalized.messages.length,
            existingMemoriesManifest: buildWorkspaceMemoryFileManifest(existingMemories)
          })
        : buildMemoryExtractionTaskPrompt({
            sessionId: input.session.id,
            latestSequenceNo,
            memoryRoot,
            existingManifest,
            existingMemories,
            messages: normalized.messages,
            target: location.scope === "agent"
              ? {
                  scope: "agent",
                  agentType: agentDefinition?.agentType ?? location.agentType ?? "unknown",
                  whenToUse: agentDefinition?.whenToUse
                }
              : { scope: "global" }
          });

      // Note: Do NOT advance the cursor here. The cursor must advance only after the extraction
      // subagent finishes successfully (in finishSubagentExecution), so a failed or crashed
      // extraction can be retried on subsequent session updates without losing conversational signal.

      try {
        const result = await input.spawnSubagent({
          workspace: input.workspace,
          parentSession: input.session,
          delegationPrompt: location.scope === "project"
            ? "Extract durable workspace memory from the recent conversation."
            : `Extract durable ${renderTargetLabel(location)} memory.`,
          taskPrompt,
          title: location.scope === "agent"
            ? `Memory extraction: ${renderTargetLabel(location)}`
            : "Memory extraction: project",
          agentType: "memory-extractor",
          contextMode: location.scope === "project" ? "fork" : "none",
          executionMode: "background",
          reason: "Background durable memory extraction after the session finished.",
          expectedOutput: "Write or update only durable memory topic files and MEMORY.md, or no-op if nothing is durable.",
          acceptanceCriteria: [
            "Use Read, Grep, Glob, Write, and Edit against the memory directory only.",
            "Write durable memory as topic files and keep MEMORY.md as the index.",
            "Do not write temporary progress, one-off command output, or short-lived errors.",
            "Do not call MemoryConsolidate."
          ],
          metadata: {
            memoryExtraction: {
              sourceSessionId: input.session.id,
              location,
              latestSequenceNo,
              memoryRoot
            }
          }
        });
        this.options.logger.info(
          {
            sessionId: input.session.id,
            workspaceId: input.workspace.id,
            childSessionId: result.childSessionId,
            taskId: result.taskId,
            scope: location.scope,
            agentType: location.agentType ?? null,
            status: result.status
          },
          "Memory extraction subagent spawned"
        );
      } catch (error) {
        this.options.logger.warn(
          {
            err: error,
            sessionId: input.session.id,
            workspaceId: input.workspace.id,
            scope: location.scope,
            agentType: location.agentType ?? null
          },
          "Memory extraction subagent failed to start"
        );
      }
    }
  }

  private hasRunningExtraction(
    rootPath: string,
    sourceSessionId: string,
    location: MemoryLocation
  ): boolean {
    return this.options.taskStore.listTasks(rootPath).some((task) => {
      if (task.kind !== "subagent" || task.status !== "running" || task.sessionId !== sourceSessionId) {
        return false;
      }
      if (!task.childSessionId) {
        return false;
      }
      const metadata = this.options.subagentStore.readMetadata(rootPath, task.sessionId, task.childSessionId);
      const extraction = metadata?.memoryExtraction;
      if (!extraction) {
        return false;
      }
      if (extraction.sourceSessionId !== sourceSessionId) {
        return false;
      }
      return extraction.location.scope === location.scope &&
        (extraction.location.agentType ?? null) === (location.agentType ?? null);
    });
  }

  private resolveLocations(
    session: SessionSnapshot,
    agentType: string | null | undefined
  ): MemoryLocation[] {
    if (session.kind === "primary") {
      return [{ scope: "project" }, { scope: "agent", agentType: "primary" }];
    }
    if (!agentType) {
      return [];
    }

    return [{
      scope: "agent",
      agentType: getAgentDefinition(agentType).agentType
    }];
  }

  private containsExplicitMemoryWrite(messages: TranscriptMessageSnapshot[], memoryRoot: string): boolean {
    return messages.some((message) => {
      const toolName = getTranscriptToolName(message);
      if (toolName === "MemoryWrite") {
        return true;
      }
      if (message.role !== "assistant" || message.kind !== "tool_use") {
        return false;
      }
      if (toolName !== "Write" && toolName !== "Edit") {
        return false;
      }

      const input = getTranscriptToolInput(message);
      if (!input || typeof input !== "object") {
        return false;
      }
      const filePath = input.file_path;
      if (typeof filePath !== "string" || !filePath.trim()) {
        return false;
      }

      return this.isPathWithinMemoryRoot(filePath, memoryRoot);
    });
  }

  private isPathWithinMemoryRoot(filePath: string, memoryRoot: string): boolean {
    const resolvedMemoryRoot = path.resolve(memoryRoot);
    const resolvedFilePath = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(resolvedMemoryRoot, filePath);
    const relative = path.relative(resolvedMemoryRoot, resolvedFilePath);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  }
}
