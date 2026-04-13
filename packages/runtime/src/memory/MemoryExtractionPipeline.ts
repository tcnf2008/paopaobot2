import fs from "node:fs";
import type { Logger } from "pino";
import type { SessionSnapshot, TranscriptMessageSnapshot, WorkspaceSnapshot } from "@paopao/shared";
import { ModelGateway } from "../model/gateway.ts";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import { normalizeTranscriptForModel } from "../session/messageProtocol.ts";
import { repairTranscriptForRuntime } from "../session/transcriptProtocol.ts";
import { buildMemoryExtractionPrompt, parseMemoryProposals } from "../planning/memoryExtractionPrompt.ts";
import { StorageLayout } from "../persistence/storageLayout.ts";
import { getAgentDefinition } from "../agents/AgentRegistry.ts";
import type { MemoryConsolidationPipeline } from "./MemoryConsolidationPipeline.ts";
import type { MemoryLocation } from "./types.ts";
import type { ModelTextGenerationPurpose } from "../model/gateway.ts";
import { MemoryExtractionCursorStore } from "./MemoryExtractionCursorStore.ts";

type MemoryExtractionPipelineOptions = {
  modelGateway: ModelGateway;
  memoryStore: MemoryStore;
  memoryExtractionCursorStore: MemoryExtractionCursorStore;
  memoryConsolidationPipeline: MemoryConsolidationPipeline;
  storageLayout: StorageLayout;
  logger: Logger;
};

export class MemoryExtractionPipeline {
  constructor(private readonly options: MemoryExtractionPipelineOptions) {}

  async extractFromSession(input: {
    workspace: WorkspaceSnapshot;
    session: SessionSnapshot;
    messages: TranscriptMessageSnapshot[];
    agentType?: string | null;
  }): Promise<void> {
    const minMessages = input.session.kind === "sidechain" ? 2 : 4;
    const locations = this.resolveLocations(input.session, input.agentType);
    for (const location of locations) {
      const cursor = this.options.memoryExtractionCursorStore.getCursor(
        input.workspace.rootPath,
        input.session.id,
        location
      );
      const messagesSinceCursor = input.messages.filter((message) => message.sequenceNo > cursor);
      if (messagesSinceCursor.length < minMessages) {
        continue;
      }
      const latestSequenceNo = messagesSinceCursor.at(-1)?.sequenceNo ?? 0;
      if (latestSequenceNo <= cursor) {
        continue;
      }
      if (this.containsExplicitMemoryWrite(messagesSinceCursor)) {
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
        toolResultCharBudget: 800
      });
      const extracted = await this.extractToLocation(
        input.workspace,
        input.session,
        normalized.messages,
        location
      );
      if (extracted) {
        this.options.memoryExtractionCursorStore.setCursor(
          input.workspace.rootPath,
          input.session.id,
          location,
          latestSequenceNo
        );
      }
    }
  }

  private async extractToLocation(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    messages: ReturnType<typeof normalizeTranscriptForModel>["messages"],
    location: MemoryLocation
  ): Promise<boolean> {
    const targetAgentType = location.scope === "agent" ? location.agentType : null;
    if (location.scope === "agent" && !targetAgentType) {
      return true;
    }

    const manifestPath = this.getManifestPath(workspace.rootPath, location, targetAgentType);
    const existingManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : "";

    try {
      const agentDefinition = targetAgentType
        ? getAgentDefinition(targetAgentType)
        : null;
      const raw = await this.options.modelGateway.generateText({
        workspaceRoot: workspace.rootPath,
        sessionId: session.id,
        purpose: this.getGenerationPurpose(location),
        messages: [
          ...buildMemoryExtractionPrompt({
            messages,
            existingManifest,
            target: targetAgentType
              ? {
                  scope: "agent",
                  agentType: agentDefinition?.agentType ?? targetAgentType,
                  whenToUse: agentDefinition?.whenToUse
                }
              : this.getNonAgentTarget(location)
          })
        ],
        maxOutputTokens: 2_048
      });
      const proposals = parseMemoryProposals(raw);
      if (proposals.length === 0) {
        return true;
      }
      this.options.memoryStore.applyProposals(workspace.rootPath, proposals, location);
      this.options.memoryStore.consolidateIndex(workspace.rootPath, location);
      await this.options.memoryConsolidationPipeline.consolidateLocation(workspace.rootPath, location);
      return true;
    } catch (error) {
      this.options.logger.warn(
        { err: error, sessionId: session.id, memoryScope: location.scope },
        "Memory extraction failed"
      );
      return false;
    }
  }

  private getGenerationPurpose(location: MemoryLocation): ModelTextGenerationPurpose | undefined {
    void location;
    return "memory_extract";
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

  private getManifestPath(
    rootPath: string,
    location: MemoryLocation,
    targetAgentType: string | undefined | null
  ): string {
    if (targetAgentType) {
      return this.options.storageLayout.getAgentMemoryIndexPath(rootPath, targetAgentType);
    }
    if (location.scope === "global") {
      return this.options.storageLayout.getGlobalMemoryIndexPath();
    }
    return this.options.storageLayout.getMemoryIndexPath(rootPath);
  }

  private getNonAgentTarget(location: MemoryLocation):
    | { scope: "project" }
    | { scope: "global" } {
    if (location.scope === "global") {
      return { scope: "global" };
    }
    return { scope: "project" };
  }

  private containsExplicitMemoryWrite(messages: TranscriptMessageSnapshot[]): boolean {
    return messages.some(
      (message) =>
        message.role === "tool" &&
        message.kind === "tool_result" &&
        message.contentJson?.toolName === "MemoryWrite"
    );
  }
}
