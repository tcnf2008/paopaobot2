import fs from "node:fs";
import type { Logger } from "pino";
import type { SessionSnapshot, TranscriptMessageSnapshot, WorkspaceSnapshot } from "@paopao/shared";
import { ModelGateway } from "../model/gateway.ts";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import { normalizeTranscriptForModel } from "../session/messageProtocol.ts";
import { repairTranscriptForRuntime } from "../session/transcriptProtocol.ts";
import { buildMemoryExtractionPrompt, parseMemoryProposals } from "../planning/memoryExtractionPrompt.ts";
import { StorageLayout } from "../persistence/storageLayout.ts";

type MemoryExtractionPipelineOptions = {
  modelGateway: ModelGateway;
  memoryStore: MemoryStore;
  storageLayout: StorageLayout;
  logger: Logger;
};

export class MemoryExtractionPipeline {
  constructor(private readonly options: MemoryExtractionPipelineOptions) {}

  async extractFromSession(input: {
    workspace: WorkspaceSnapshot;
    session: SessionSnapshot;
    messages: TranscriptMessageSnapshot[];
  }): Promise<void> {
    if (input.session.kind !== "primary" || input.messages.length < 4) {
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
    const manifestPath = this.options.storageLayout.getMemoryIndexPath(input.workspace.rootPath);
    const existingManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : "";

    try {
      const raw = await this.options.modelGateway.generateText({
        workspaceRoot: input.workspace.rootPath,
        messages: buildMemoryExtractionPrompt({
          messages: normalized.messages,
          existingManifest
        }),
        maxOutputTokens: 2_048
      });
      const proposals = parseMemoryProposals(raw);
      if (proposals.length === 0) {
        return;
      }
      this.options.memoryStore.applyProposals(input.workspace.rootPath, proposals, { scope: "project" });
      this.options.memoryStore.consolidateIndex(input.workspace.rootPath, { scope: "project" });
    } catch (error) {
      this.options.logger.warn(
        { err: error, sessionId: input.session.id },
        "Memory extraction failed"
      );
    }
  }
}
