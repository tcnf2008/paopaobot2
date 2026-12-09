import type { SessionSnapshot, WorkspaceSnapshot } from "@paopao/shared";
import type { Logger } from "pino";
import { ModelGateway } from "../model/gateway.ts";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import type { MemoryConsolidationPipeline } from "./MemoryConsolidationPipeline.ts";
import type { MemoryLocation } from "./types.ts";
import {
  buildMemoryDreamPrompt,
  parseMemoryDreamProposals
} from "../planning/memoryDreamPrompt.ts";

type AutoDreamPipelineOptions = {
  modelGateway: ModelGateway;
  memoryStore: MemoryStore;
  memoryConsolidationPipeline: MemoryConsolidationPipeline;
  logger: Logger;
  nowIso: () => string;
};

// 极低频纯维护阈值：避免无谓的后台 LLM 调用，仅在目录确实膨胀或长期累计多次变更时整理去重
const DREAM_MIN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1_000;
const DREAM_CHANGE_THRESHOLD = 8;
const DREAM_TOPIC_COUNT_THRESHOLD = 20;
const DREAM_INDEX_LINE_THRESHOLD = 160;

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
    action === "tool_delete" ||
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
      await this.runLocation(input.workspace.id, location, { force: input.force });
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
      // 1. 零成本确定性清理：优先清扫已过 expiresAt 的记忆
      const prunedSlugs = this.options.memoryStore.pruneExpiredMemories(rootPath, location);
      const memories = this.options.memoryStore.listMemories(rootPath, location);
      if (memories.length < 2) {
        return {
          status: prunedSlugs.length > 0 ? "consolidated" : "skipped",
          proposalCount: prunedSlugs.length,
          evidenceCount: 0
        };
      }

      const existingManifest = this.options.memoryStore.readIndex(rootPath, location) ?? "";
      if (!input?.force && !this.shouldRunDream(rootPath, location, memories.length, existingManifest)) {
        return {
          status: prunedSlugs.length > 0 ? "consolidated" : "skipped",
          proposalCount: prunedSlugs.length,
          evidenceCount: 0
        };
      }

      // 2. 极低频纯维护整理：仅整理现有 topic 文件（合并重复/清理过时冲突/精简索引），不从对话抽新记忆
      const raw = await this.options.modelGateway.generateText({
        workspaceRoot: rootPath,
        purpose: "memory_dream",
        messages: [
          ...buildMemoryDreamPrompt({
            location,
            existingManifest,
            memories,
            sessionMemories: []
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
          prunedExpiredCount: prunedSlugs.length,
          memoryCount: memories.length,
          evidenceCount: 0,
          force: Boolean(input?.force)
        });
        await this.options.memoryConsolidationPipeline.refreshManifest(rootPath, location);
        return {
          status: prunedSlugs.length > 0 ? "consolidated" : "noop",
          proposalCount: prunedSlugs.length,
          evidenceCount: 0
        };
      }

      this.options.memoryStore.applyConsolidationProposals(rootPath, proposals, location, {
        source: "dream"
      });
      this.options.memoryStore.recordConsolidationEvent(rootPath, location, {
        action: "dream_completed",
        proposalCount: actionableProposalCount + prunedSlugs.length,
        prunedExpiredCount: prunedSlugs.length,
        memoryCount: memories.length,
        evidenceCount: 0,
        force: Boolean(input?.force)
      });
      await this.options.memoryConsolidationPipeline.refreshManifest(rootPath, location);
      return {
        status: "consolidated",
        proposalCount: actionableProposalCount + prunedSlugs.length,
        evidenceCount: 0
      };
    } catch (error) {
      this.options.memoryStore.recordConsolidationEvent(rootPath, location, {
        action: "dream_failed",
        error: error instanceof Error ? error.message : "unknown error"
      });
      this.options.logger.warn(
        { err: error, rootPath, scope: location.scope, agentType: location.agentType ?? null },
        "Low-frequency memory hygiene failed"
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

  private shouldRunDream(
    rootPath: string,
    location: MemoryLocation,
    topicCount: number,
    existingManifest: string
  ): boolean {
    const manifestLineCount = existingManifest ? existingManifest.split("\n").length : 0;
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

    // 目录膨胀保护：topic 数量或索引行数逼近上限时，只要有新变更就触发整理
    if (
      changesSinceDream.length > 0 &&
      (topicCount >= DREAM_TOPIC_COUNT_THRESHOLD || manifestLineCount >= DREAM_INDEX_LINE_THRESHOLD)
    ) {
      return true;
    }

    if (lastDreamIndex < 0) {
      return changesSinceDream.length >= DREAM_CHANGE_THRESHOLD;
    }

    const lastDreamAt = parseTimestamp(events[lastDreamIndex]?.createdAt);
    if (!Number.isFinite(lastDreamAt)) {
      return changesSinceDream.length >= DREAM_CHANGE_THRESHOLD;
    }
    const elapsed = Date.parse(this.options.nowIso()) - lastDreamAt;
    return elapsed >= DREAM_MIN_INTERVAL_MS && changesSinceDream.length >= DREAM_CHANGE_THRESHOLD;
  }
}
