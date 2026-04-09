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
import type { CoreMemoryRewritePipeline } from "./CoreMemoryRewritePipeline.ts";
import type { MemoryLocation } from "./types.ts";
import type { ModelTextGenerationPurpose } from "../model/gateway.ts";

type MemoryExtractionPipelineOptions = {
  modelGateway: ModelGateway;
  memoryStore: MemoryStore;
  memoryConsolidationPipeline: MemoryConsolidationPipeline;
  coreMemoryRewritePipeline: CoreMemoryRewritePipeline;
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
    if (input.messages.length < minMessages) {
      return;
    }

    const repaired = repairTranscriptForRuntime({
      sessionId: input.session.id,
      messages: input.messages.slice(-24)
    });
    const normalized = normalizeTranscriptForModel(repaired.runtimeMessages, {
      issues: repaired.issues,
      recentToolResultCount: 2,
      toolResultCharBudget: 800
    });

    const locations = this.resolveLocations(input.session, input.agentType);
    for (const location of locations) {
      await this.extractToLocation(input.workspace, input.session, normalized.messages, location);
    }
  }

  private async extractToLocation(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    messages: ReturnType<typeof normalizeTranscriptForModel>["messages"],
    location: MemoryLocation
  ): Promise<void> {
    const targetAgentType = location.scope === "agent" ? location.agentType : null;
    if (location.scope === "agent" && !targetAgentType) {
      return;
    }

    const currentAgentType =
      location.scope === "agent"
        ? (targetAgentType ?? "general-purpose")
        : session.kind === "sidechain"
          ? "general-purpose"
          : "primary";

    if (location.scope === "user" || location.scope === "agent" || location.scope === "global") {
      await this.options.coreMemoryRewritePipeline.rewriteFromTranscript({
        rootPath: workspace.rootPath,
        location,
        sessionId: session.id,
        currentAgentType,
        transcriptMessages: messages
      });
      return;
    }

    const manifestPath = this.getManifestPath(workspace.rootPath, location, targetAgentType);
    const existingManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : "";

    try {
      const agentDefinition = targetAgentType
        ? getAgentDefinition(targetAgentType)
        : null;
      const coreMemoryNotes = await this.options.coreMemoryRewritePipeline.getContextNotes(
        workspace.rootPath,
        currentAgentType
      );
      const raw = await this.options.modelGateway.generateText({
        workspaceRoot: workspace.rootPath,
        sessionId: session.id,
        purpose: this.getGenerationPurpose(location),
        messages: [
          ...coreMemoryNotes.map((note) => ({ role: "system" as const, content: note })),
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
        return;
      }
      this.options.memoryStore.applyProposals(workspace.rootPath, proposals, location);
      this.options.memoryStore.consolidateIndex(workspace.rootPath, location);
      await this.options.memoryConsolidationPipeline.consolidateLocation(workspace.rootPath, location);
    } catch (error) {
      this.options.logger.warn(
        { err: error, sessionId: session.id, memoryScope: location.scope },
        "Memory extraction failed"
      );
    }
  }

  private getGenerationPurpose(location: MemoryLocation): ModelTextGenerationPurpose | undefined {
    if (location.scope === "project") {
      return "project_memory";
    }
    if (location.scope === "user") {
      return "user_memory";
    }

    return undefined;
  }

  private resolveLocations(
    session: SessionSnapshot,
    agentType: string | null | undefined
  ): MemoryLocation[] {
    if (session.kind === "primary") {
      return [{ scope: "project" }, { scope: "user" }];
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
    if (location.scope === "user") {
      return this.options.storageLayout.getUserMemoryIndexPath();
    }
    if (location.scope === "global") {
      return this.options.storageLayout.getGlobalMemoryIndexPath();
    }
    return this.options.storageLayout.getMemoryIndexPath(rootPath);
  }

  private getNonAgentTarget(location: MemoryLocation):
    | { scope: "project" }
    | { scope: "user" }
    | { scope: "global" } {
    if (location.scope === "user") {
      return { scope: "user" };
    }
    if (location.scope === "global") {
      return { scope: "global" };
    }
    return { scope: "project" };
  }
}
