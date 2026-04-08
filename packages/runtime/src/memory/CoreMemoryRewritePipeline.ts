import type { Logger } from "pino";
import type { QueryProtocolMessage } from "../planning/prompt.ts";
import { ModelGateway } from "../model/gateway.ts";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import type { MemoryLocation } from "./types.ts";
import {
  buildCoreMemorySkeleton,
  getCoreMemoryNoteLabel,
  isCoreMemoryLocation,
  truncateCoreMemory
} from "./coreMemory.ts";
import {
  buildCoreMemoryRewritePrompt,
  parseCoreMemoryRewrite
} from "../planning/coreMemoryPrompt.ts";

type CoreMemoryRewritePipelineOptions = {
  modelGateway: ModelGateway;
  memoryStore: MemoryStore;
  logger: Logger;
};

function locationKey(rootPath: string, location: MemoryLocation): string {
  return `${rootPath}::${location.scope}::${location.agentType ?? ""}`;
}

export class CoreMemoryRewritePipeline {
  private readonly inFlight = new Set<string>();

  constructor(private readonly options: CoreMemoryRewritePipelineOptions) {}

  async rewriteFromTranscript(input: {
    rootPath: string;
    location: MemoryLocation;
    sessionId?: string | null;
    currentAgentType: string;
    transcriptMessages: QueryProtocolMessage[];
  }): Promise<string> {
    return this.rewrite({
      rootPath: input.rootPath,
      location: input.location,
      sessionId: input.sessionId,
      currentAgentType: input.currentAgentType,
      evidenceLabel: "Transcript evidence",
      evidenceMessages: input.transcriptMessages
    });
  }

  async rewriteFromWriteInput(input: {
    rootPath: string;
    location: MemoryLocation;
    sessionId?: string | null;
    currentAgentType: string;
    title: string;
    description?: string | null;
    content: string;
  }): Promise<string> {
    return this.rewrite({
      rootPath: input.rootPath,
      location: input.location,
      sessionId: input.sessionId,
      currentAgentType: input.currentAgentType,
      evidenceLabel: "New durable memory evidence",
      evidenceText: [
        `Title: ${input.title}`,
        input.description ? `Description: ${input.description}` : null,
        "Content:",
        input.content
      ].filter(Boolean).join("\n")
    });
  }

  async getContextNotes(rootPath: string, agentType: string): Promise<string[]> {
    const locations: MemoryLocation[] = [
      { scope: "user" },
      { scope: "agent", agentType },
      { scope: "global" }
    ];
    const notes: string[] = [];

    for (const location of locations) {
      const content = this.options.memoryStore.readCoreMemory(rootPath, location, {
        migrateLegacy: true
      }) ?? buildCoreMemorySkeleton(location);
      notes.push([
        `${getCoreMemoryNoteLabel(location)}. Treat this as durable always-on context.`,
        truncateCoreMemory(content)
      ].join("\n\n"));
    }

    return notes;
  }

  private async rewrite(input: {
    rootPath: string;
    location: MemoryLocation;
    sessionId?: string | null;
    currentAgentType: string;
    evidenceLabel: string;
    evidenceMessages?: QueryProtocolMessage[];
    evidenceText?: string;
  }): Promise<string> {
    if (!isCoreMemoryLocation(input.location)) {
      throw new Error(`Unsupported core memory scope: ${input.location.scope}`);
    }

    const key = locationKey(input.rootPath, input.location);
    if (this.inFlight.has(key)) {
      return this.options.memoryStore.readCoreMemory(input.rootPath, input.location, {
        migrateLegacy: true
      }) ?? buildCoreMemorySkeleton(input.location);
    }
    this.inFlight.add(key);

    try {
      const existingCoreMemory = this.options.memoryStore.readCoreMemory(input.rootPath, input.location, {
        migrateLegacy: true
      }) ?? buildCoreMemorySkeleton(input.location);
      const coreMemoryNotes = await this.getContextNotes(input.rootPath, input.currentAgentType);
      const evidenceMessages = input.evidenceMessages ?? [{
        role: "user" as const,
        content: input.evidenceText ?? "(none)"
      }];
      const prompt: QueryProtocolMessage[] = [
        ...coreMemoryNotes.map((note) => ({
          role: "system" as const,
          content: note
        })),
        ...buildCoreMemoryRewritePrompt({
          location: input.location,
          existingCoreMemory,
          evidenceLabel: input.evidenceLabel,
          evidenceBody: input.evidenceText ?? ""
        }),
        ...evidenceMessages
      ];

      let nextContent: string | null = null;
      try {
        const raw = await this.options.modelGateway.generateText({
          workspaceRoot: input.rootPath,
          sessionId: input.sessionId,
          purpose: "core_memory",
          messages: prompt,
          maxOutputTokens: 4_096
        });
        nextContent = parseCoreMemoryRewrite(raw, input.location);
      } catch (error) {
        this.options.logger.warn(
          { err: error, rootPath: input.rootPath, scope: input.location.scope, agentType: input.location.agentType ?? null },
          "Core memory rewrite failed"
        );
      }

      if (!nextContent) {
        nextContent = this.options.memoryStore.deriveCoreMemoryFallback(
          input.rootPath,
          input.location,
          {
            existingCoreMemory,
            evidenceText: input.evidenceText ?? evidenceMessages
              .map((message) => `${message.role}: ${"content" in message ? message.content : ""}`)
              .join("\n")
          }
        );
      }

      return this.options.memoryStore.writeCoreMemory(input.rootPath, input.location, nextContent, {
        action: "rewrite_core_memory"
      });
    } finally {
      this.inFlight.delete(key);
    }
  }
}

