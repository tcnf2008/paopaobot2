import type { SessionSnapshot, WorkspaceSnapshot } from "@paopao/shared";
import type { Logger } from "pino";
import { ModelGateway } from "../model/gateway.ts";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import { SessionStore } from "../persistence/SessionStore.ts";
import { SessionMemoryStore } from "../persistence/SessionMemoryStore.ts";
import { SubagentStore } from "../persistence/SubagentStore.ts";
import type { MemoryConsolidationPipeline } from "./MemoryConsolidationPipeline.ts";
import type { MemoryLocation } from "./types.ts";
import {
  buildMemoryDreamPrompt,
  parseMemoryDreamProposals,
  type DreamSessionMemoryEvidence
} from "../planning/memoryDreamPrompt.ts";

type AutoDreamPipelineOptions = {
  modelGateway: ModelGateway;
  memoryStore: MemoryStore;
  memoryConsolidationPipeline: MemoryConsolidationPipeline;
  sessionStore: SessionStore;
  sessionMemoryStore: SessionMemoryStore;
  subagentStore: SubagentStore;
  logger: Logger;
  nowIso: () => string;
};

const DREAM_MIN_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const DREAM_CHANGE_THRESHOLD = 5;
const DREAM_IDLE_CHANGE_THRESHOLD = 2;
const DREAM_SESSION_MEMORY_LIMIT = 4;

function getLocationKey(rootPath: string, location: MemoryLocation): string {
  return `${rootPath}::${location.scope}::${location.agentType ?? ""}`;
}

function parseTimestamp(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : Number.NaN;
}

function isDreamTerminalAction(action: unknown): boolean {
  return action === "dream_completed" || action === "dream_noop" || action === "dream_failed";
}

function isDreamMutationAction(action: unknown): boolean {
  return action === "create" ||
    action === "update" ||
    action === "semantic_rewrite" ||
    action === "semantic_merge" ||
    action === "semantic_delete";
}

export class AutoDreamPipeline {
  private readonly inFlight = new Set<string>();

  constructor(private readonly options: AutoDreamPipelineOptions) {}

  async runForSession(input: {
    workspace: WorkspaceSnapshot;
    session: SessionSnapshot;
    agentType?: string | null;
    force?: boolean;
  }): Promise<void> {
    for (const location of this.resolveLocations(input.session, input.agentType)) {
      await this.runLocation(input.workspace.rootPath, location, { force: input.force });
    }
  }

  async runLocation(
    rootPath: string,
    location: MemoryLocation,
    input?: { force?: boolean }
  ): Promise<{
      status: "skipped" | "noop" | "consolidated";
      proposalCount: number;
      evidenceCount: number;
    }> {
    if (location.scope === "global") {
      return { status: "skipped", proposalCount: 0, evidenceCount: 0 };
    }

    const key = getLocationKey(rootPath, location);
    if (this.inFlight.has(key)) {
      return { status: "skipped", proposalCount: 0, evidenceCount: 0 };
    }
    this.inFlight.add(key);

    try {
      const memories = this.options.memoryStore.listMemories(rootPath, location);
      if (memories.length === 0) {
        return { status: "skipped", proposalCount: 0, evidenceCount: 0 };
      }
      if (!input?.force && !this.shouldRunDream(rootPath, location)) {
        return { status: "skipped", proposalCount: 0, evidenceCount: 0 };
      }

      const sessionMemories = this.collectSessionMemories(rootPath, location);
      const existingManifest = this.options.memoryStore.readIndex(rootPath, location) ?? "";
      const raw = await this.options.modelGateway.generateText({
        workspaceRoot: rootPath,
        purpose: "memory_dream",
        messages: [
          ...buildMemoryDreamPrompt({
            location,
            existingManifest,
            memories,
            sessionMemories
          })
        ],
        maxOutputTokens: 4_096
      });
      const proposals = parseMemoryDreamProposals(raw);
      const actionableProposalCount = proposals.filter((proposal) => proposal.action !== "keep").length;
      if (actionableProposalCount === 0) {
        this.options.memoryStore.recordConsolidationEvent(rootPath, location, {
          action: "dream_noop",
          proposalCount: proposals.length,
          memoryCount: memories.length,
          evidenceCount: sessionMemories.length,
          force: Boolean(input?.force)
        });
        await this.options.memoryConsolidationPipeline.refreshManifest(rootPath, location);
        return { status: "noop", proposalCount: 0, evidenceCount: sessionMemories.length };
      }

      this.options.memoryStore.applyConsolidationProposals(rootPath, proposals, location, {
        source: "dream"
      });
      this.options.memoryStore.recordConsolidationEvent(rootPath, location, {
        action: "dream_completed",
        proposalCount: actionableProposalCount,
        memoryCount: memories.length,
        evidenceCount: sessionMemories.length,
        force: Boolean(input?.force)
      });
      await this.options.memoryConsolidationPipeline.refreshManifest(rootPath, location);
      return {
        status: "consolidated",
        proposalCount: actionableProposalCount,
        evidenceCount: sessionMemories.length
      };
    } catch (error) {
      this.options.memoryStore.recordConsolidationEvent(rootPath, location, {
        action: "dream_failed",
        error: error instanceof Error ? error.message : "unknown error"
      });
      this.options.logger.warn(
        { err: error, rootPath, scope: location.scope, agentType: location.agentType ?? null },
        "Low-frequency memory dream failed"
      );
      return { status: "skipped", proposalCount: 0, evidenceCount: 0 };
    } finally {
      this.inFlight.delete(key);
    }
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
    return [{ scope: "agent", agentType }];
  }

  private shouldRunDream(rootPath: string, location: MemoryLocation): boolean {
    const events = this.options.memoryStore.readConsolidationEvents(rootPath, location);
    let lastDreamIndex = -1;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (isDreamTerminalAction(events[index]?.action)) {
        lastDreamIndex = index;
        break;
      }
    }

    const changesSinceDream = events
      .slice(lastDreamIndex + 1)
      .filter((entry) => isDreamMutationAction(entry.action));

    if (lastDreamIndex < 0) {
      return changesSinceDream.length >= DREAM_CHANGE_THRESHOLD;
    }

    if (changesSinceDream.length >= DREAM_CHANGE_THRESHOLD) {
      return true;
    }

    const lastDreamAt = parseTimestamp(events[lastDreamIndex]?.createdAt);
    if (!Number.isFinite(lastDreamAt)) {
      return changesSinceDream.length >= DREAM_IDLE_CHANGE_THRESHOLD;
    }
    const elapsed = Date.parse(this.options.nowIso()) - lastDreamAt;
    return elapsed >= DREAM_MIN_INTERVAL_MS && changesSinceDream.length >= DREAM_IDLE_CHANGE_THRESHOLD;
  }

  private collectSessionMemories(rootPath: string, location: MemoryLocation): DreamSessionMemoryEvidence[] {
    return this.options.sessionStore
      .listSessions(rootPath)
      .filter((session) => this.matchesLocation(rootPath, location, session))
      .slice(0, DREAM_SESSION_MEMORY_LIMIT * 2)
      .map((session) => {
        const memory = this.options.sessionMemoryStore.readMemory(rootPath, session.id);
        if (!memory?.content) {
          return null;
        }
        return {
          sessionId: session.id,
          title: session.title,
          kind: session.kind,
          updatedAt: memory.updatedAt || session.updatedAt,
          content: memory.content
        } satisfies DreamSessionMemoryEvidence;
      })
      .filter((entry): entry is DreamSessionMemoryEvidence => Boolean(entry))
      .slice(0, DREAM_SESSION_MEMORY_LIMIT);
  }

  private matchesLocation(
    rootPath: string,
    location: MemoryLocation,
    session: SessionSnapshot
  ): boolean {
    if (location.scope === "project") {
      return session.kind === "primary";
    }

    const targetAgentType = location.agentType ?? "";
    if (targetAgentType === "primary") {
      return session.kind === "primary";
    }

    return session.kind === "sidechain" && this.getSessionAgentType(rootPath, session) === targetAgentType;
  }

  private getSessionAgentType(rootPath: string, session: SessionSnapshot): string {
    if (session.kind !== "sidechain" || !session.parentSessionId) {
      return "primary";
    }
    return this.options.subagentStore.readMetadata(rootPath, session.parentSessionId, session.id)?.agentType
      ?? "general-purpose";
  }
}
