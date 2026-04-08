import fs from "node:fs";
import type { Logger } from "pino";
import { ModelGateway } from "../model/gateway.ts";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import type { MemoryLocation } from "./types.ts";
import type { CoreMemoryRewritePipeline } from "./CoreMemoryRewritePipeline.ts";
import {
  buildMemoryConsolidationPrompt,
  parseMemoryConsolidationProposals
} from "../planning/memoryConsolidationPrompt.ts";
import {
  buildProjectManifestRewritePrompt,
  parseProjectManifestCore
} from "../planning/projectManifestPrompt.ts";
import { isCoreMemoryLocation } from "./coreMemory.ts";

type MemoryConsolidationPipelineOptions = {
  modelGateway: ModelGateway;
  memoryStore: MemoryStore;
  coreMemoryRewritePipeline: CoreMemoryRewritePipeline;
  logger: Logger;
};

const SEMANTIC_WRITE_THRESHOLD = 3;

function getLocationKey(rootPath: string, location: MemoryLocation): string {
  return `${rootPath}::${location.scope}::${location.agentType ?? ""}`;
}

export class MemoryConsolidationPipeline {
  private readonly inFlight = new Set<string>();

  constructor(private readonly options: MemoryConsolidationPipelineOptions) {}

  async consolidateLocation(
    rootPath: string,
    location: MemoryLocation,
    input?: { force?: boolean }
  ): Promise<{
    status: "skipped" | "noop" | "consolidated";
    proposalCount: number;
  }> {
    if (isCoreMemoryLocation(location)) {
      this.options.memoryStore.consolidateIndex(rootPath, location);
      return { status: "noop", proposalCount: 0 };
    }

    const key = getLocationKey(rootPath, location);
    if (this.inFlight.has(key)) {
      return { status: "skipped", proposalCount: 0 };
    }
    this.inFlight.add(key);

    try {
      const memories = this.options.memoryStore.listMemories(rootPath, location);
      let result: {
        status: "skipped" | "noop" | "consolidated";
        proposalCount: number;
      } = { status: "skipped", proposalCount: 0 };

      if (memories.length >= 2 && (input?.force || this.shouldRunSemanticConsolidation(rootPath, location))) {
        const manifestPath = this.options.memoryStore.getIndexPath(rootPath, location);
        const existingManifest = fs.existsSync(manifestPath)
          ? fs.readFileSync(manifestPath, "utf8")
          : "";
        const coreMemoryNotes = await this.options.coreMemoryRewritePipeline.getContextNotes(
          rootPath,
          location.scope === "agent" ? location.agentType ?? "general-purpose" : "primary"
        );
        const raw = await this.options.modelGateway.generateText({
          workspaceRoot: rootPath,
          messages: [
            ...coreMemoryNotes.map((note) => ({ role: "system" as const, content: note })),
            ...buildMemoryConsolidationPrompt({
              location,
              existingManifest,
              memories
            })
          ],
          maxOutputTokens: 4_096
        });
        const proposals = parseMemoryConsolidationProposals(raw);
        if (proposals.length === 0) {
          this.options.memoryStore.recordConsolidationEvent(rootPath, location, {
            action: "semantic_consolidation_noop",
            memoryCount: memories.length,
            force: Boolean(input?.force)
          });
          result = { status: "noop", proposalCount: 0 };
        } else {
          this.options.memoryStore.applyConsolidationProposals(rootPath, proposals, location);
          this.options.memoryStore.recordConsolidationEvent(rootPath, location, {
            action: "semantic_consolidation_completed",
            proposalCount: proposals.length,
            memoryCount: memories.length,
            force: Boolean(input?.force)
          });
          result = { status: "consolidated", proposalCount: proposals.length };
        }
      }

      await this.refreshProjectManifest(rootPath, location);
      return result;
    } catch (error) {
      this.options.memoryStore.recordConsolidationEvent(rootPath, location, {
        action: "semantic_consolidation_failed",
        error: error instanceof Error ? error.message : "unknown error"
      });
      this.options.logger.warn(
        { err: error, rootPath, scope: location.scope, agentType: location.agentType ?? null },
        "Semantic memory consolidation failed"
      );
      return { status: "skipped", proposalCount: 0 };
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async refreshProjectManifest(
    rootPath: string,
    location: MemoryLocation
  ): Promise<void> {
    if (location.scope !== "project") {
      return;
    }

    const existingManifest = this.options.memoryStore.readIndex(rootPath, location) ?? "";
    const memories = this.options.memoryStore.listMemories(rootPath, location);
    if (memories.length === 0) {
      this.options.memoryStore.rewriteProjectManifest(rootPath, {
        action: "refresh_project_manifest_fallback"
      });
      return;
    }

    try {
      const coreMemoryNotes = await this.options.coreMemoryRewritePipeline.getContextNotes(
        rootPath,
        location.scope === "agent" ? location.agentType ?? "general-purpose" : "primary"
      );
      const raw = await this.options.modelGateway.generateText({
        workspaceRoot: rootPath,
        purpose: "project_manifest",
        messages: [
          ...coreMemoryNotes.map((note) => ({ role: "system" as const, content: note })),
          ...buildProjectManifestRewritePrompt({
            existingManifest,
            memories
          })
        ],
        maxOutputTokens: 2_048
      });
      const coreBody = parseProjectManifestCore(raw);
      if (!coreBody) {
        this.options.memoryStore.rewriteProjectManifest(rootPath, {
          action: "refresh_project_manifest_fallback"
        });
        return;
      }
      this.options.memoryStore.rewriteProjectManifest(rootPath, {
        coreBody,
        action: "rewrite_project_manifest_core"
      });
    } catch (error) {
      this.options.memoryStore.recordConsolidationEvent(rootPath, location, {
        action: "rewrite_project_manifest_failed",
        error: error instanceof Error ? error.message : "unknown error"
      });
      this.options.logger.warn(
        { err: error, rootPath },
        "Project manifest rewrite failed"
      );
    }
  }

  private shouldRunSemanticConsolidation(
    rootPath: string,
    location: MemoryLocation
  ): boolean {
    if (location.scope === "global") {
      return false;
    }

    const events = this.options.memoryStore.readConsolidationEvents(rootPath, location);
    let lastSemanticIndex = -1;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const action = events[index]?.action;
      if (
        action === "semantic_consolidation_completed" ||
        action === "semantic_consolidation_noop" ||
        action === "semantic_consolidation_failed"
      ) {
        lastSemanticIndex = index;
        break;
      }
    }
    const recentWrites = events
      .slice(lastSemanticIndex + 1)
      .filter((entry) => entry.action === "create" || entry.action === "update");
    return recentWrites.length >= SEMANTIC_WRITE_THRESHOLD;
  }
}
