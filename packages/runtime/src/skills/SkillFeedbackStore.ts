import fs from "node:fs";
import type { SkillFeedbackRating } from "@paopao/shared";
import type {
  SkillFeedbackEntry,
  SkillFeedbackStoreOptions,
  SkillFeedbackSummary
} from "./types.ts";

type SkillFeedbackSnapshot = {
  version: 1;
  entries: SkillFeedbackEntry[];
};

function createEmptySnapshot(): SkillFeedbackSnapshot {
  return {
    version: 1,
    entries: []
  };
}

function computeSummary(entries: SkillFeedbackEntry[]): SkillFeedbackSummary {
  const helpfulCount = entries.filter((entry) => entry.rating === "helpful").length;
  const unhelpfulCount = entries.filter((entry) => entry.rating === "unhelpful").length;
  const total = helpfulCount + unhelpfulCount;
  const latest = entries.at(-1) ?? null;

  return {
    helpfulCount,
    unhelpfulCount,
    qualityScore: total === 0 ? 0 : (helpfulCount - unhelpfulCount) / total,
    latestRating: latest?.rating ?? null,
    latestCreatedAt: latest?.createdAt ?? null
  };
}

export class SkillFeedbackStore {
  private readonly nowIso: () => string;

  private snapshot: SkillFeedbackSnapshot;

  constructor(private readonly options: SkillFeedbackStoreOptions) {
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.snapshot = this.readFromDisk();
  }

  private readFromDisk(): SkillFeedbackSnapshot {
    const feedbackPath = this.options.storageLayout.getSkillFeedbackPath();
    if (!fs.existsSync(feedbackPath)) {
      return createEmptySnapshot();
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(feedbackPath, "utf8")) as SkillFeedbackSnapshot;
      if (parsed.version === 1 && Array.isArray(parsed.entries)) {
        return parsed;
      }
    } catch {
      return createEmptySnapshot();
    }

    return createEmptySnapshot();
  }

  private persist(): void {
    const feedbackPath = this.options.storageLayout.getSkillFeedbackPath();
    this.options.storageLayout.ensureDir(feedbackPath);
    fs.writeFileSync(feedbackPath, JSON.stringify(this.snapshot, null, 2));
  }

  submit(input: {
    skillId: string;
    rating: SkillFeedbackRating;
    note?: string;
    workspaceId?: string | null;
    sessionId?: string | null;
  }): SkillFeedbackEntry {
    const entry: SkillFeedbackEntry = {
      skillId: input.skillId,
      rating: input.rating,
      note: input.note?.trim() || null,
      workspaceId: input.workspaceId ?? null,
      sessionId: input.sessionId ?? null,
      createdAt: this.nowIso()
    };
    this.snapshot = {
      ...this.snapshot,
      entries: [...this.snapshot.entries, entry]
    };
    this.persist();
    return entry;
  }

  list(skillId: string): SkillFeedbackEntry[] {
    return this.snapshot.entries.filter((entry) => entry.skillId === skillId);
  }

  readSummary(skillId: string): SkillFeedbackSummary {
    return computeSummary(this.list(skillId));
  }
}
