import type {
  ActiveSkillSnapshot,
  SkillContentSnapshot,
  SkillFeedbackRating,
  SkillLibrarySnapshot,
  SkillListFilterInput,
  SkillLoadInput,
  SkillLoadLevel,
  SkillScope,
  SkillSectionName,
  SkillSelectionCandidateSnapshot,
  SkillSnapshot
} from "@paopao/shared";
import type { StorageLayout } from "../persistence/storageLayout.ts";

export type SkillCatalogRoot = {
  scope: SkillScope;
  rootPath: string;
  priority: number;
};

export type SkillParsedDocument = {
  frontmatter: {
    name: string;
    title: string | null;
    description: string;
    schemaVersion: number;
    version: string | null;
    tags: string[];
    preferredAgents: string[];
    recommendedTools: string[];
    requiredTools: string[];
    filePatterns: string[];
  };
  rawContent: string;
  sections: SkillContentSnapshot["sections"];
  useWhen: string[];
  avoidWhen: string[];
  quickStart: string[];
};

export type SkillIndexRecord = {
  skill: SkillSnapshot;
  sourceHash: string | null;
  sourceMtimeMs: number | null;
  lastScanAt: string;
};

export type SkillIndexSnapshot = {
  version: 1;
  records: SkillIndexRecord[];
};

export type SkillSelectionContext = {
  workspaceId: string;
  workspaceRoot: string;
  sessionId: string;
  agentType: string | null;
  latestUserPrompt: string;
  activeTaskText: string | null;
  activeFilePaths: string[];
  matchedFilePatternSkillIds: string[];
  activeSkillIds: string[];
  maxCandidates: number;
};

export type SkillSelectionResult = {
  candidates: SkillSelectionCandidateSnapshot[];
  autoActivatedSkillIds: string[];
};

export type ConditionalSkillActivationResult = {
  activatedSkillIds: string[];
  matchedSkillIds: string[];
};

export type SkillUsageRecord = ActiveSkillSnapshot & {
  deactivatedAt: string | null;
};

export type SkillFeedbackEntry = {
  skillId: string;
  rating: SkillFeedbackRating;
  note: string | null;
  workspaceId: string | null;
  sessionId: string | null;
  createdAt: string;
};

export type SkillFeedbackSummary = {
  helpfulCount: number;
  unhelpfulCount: number;
  qualityScore: number;
  latestRating: SkillFeedbackRating | null;
  latestCreatedAt: string | null;
};

export interface SkillCatalogReader {
  listSkills(workspaceRoot: string | null, input?: SkillListFilterInput): SkillSnapshot[];
  getSkill(workspaceRoot: string | null, skillId: string): SkillSnapshot | null;
}

export interface SkillContentReader {
  load(workspaceRoot: string | null, input: SkillLoadInput): SkillContentSnapshot | null;
}

export interface SkillUsageReader {
  listActiveForSession(rootPath: string, sessionId: string): ActiveSkillSnapshot[];
}

export type SkillCatalogServiceOptions = {
  builtinRoots?: string[];
  userRoot?: string | null;
  legacyUserRoots?: string[];
  storageLayout?: StorageLayout;
  readFeedbackSummary?: (skillId: string) => SkillFeedbackSummary;
  readLastUsedAt?: (skillId: string) => string | null;
  nowIso?: () => string;
};

export type SkillLoaderOptions = {
  maxOverviewSections?: number;
  maxFullSections?: number;
};

export type SkillUsageStoreOptions = {
  nowIso?: () => string;
  storageLayout: StorageLayout;
};

export type SkillSelectorOptions = {
  defaultMaxCandidates?: number;
  explicitMentionBoost?: number;
  recentUseBoost?: number;
  qualityScoreWeight?: number;
};

export type SkillFeedbackStoreOptions = {
  nowIso?: () => string;
  storageLayout: StorageLayout;
};

export function buildSkillId(scope: SkillScope, name: string): string {
  return `skill:${scope}:${name}`;
}

export function sanitizeSkillName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function normalizeSectionName(title: string): SkillSectionName | null {
  const normalized = title.trim().toLowerCase().replace(/\s+/g, "_");
  if (
    normalized === "use_when" ||
    normalized === "avoid_when" ||
    normalized === "quick_start" ||
    normalized === "workflow" ||
    normalized === "validation" ||
    normalized === "resources"
  ) {
    return normalized;
  }

  return null;
}

export function isSkillOverviewLoadLevel(
  value: SkillLoadLevel
): value is Exclude<SkillLoadLevel, "resource"> {
  return value === "metadata" || value === "overview" || value === "full";
}

export function createEmptySkillLibrarySnapshot(): SkillLibrarySnapshot {
  return {
    skills: [],
    activeSkills: []
  };
}
