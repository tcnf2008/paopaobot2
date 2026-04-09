import type {
  ActiveSkillSnapshot,
  SkillContentSnapshot,
  SkillLibrarySnapshot,
  SkillListFilterInput,
  SkillLoadInput,
  SkillLoadLevel,
  SkillScope,
  SkillSelectionCandidateSnapshot,
  SkillSnapshot
} from "@paopao/shared";

export type SkillCatalogRoot = {
  scope: SkillScope;
  rootPath: string;
  priority: number;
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
  activeSkillIds: string[];
  maxCandidates: number;
};

export type SkillSelectionResult = {
  candidates: SkillSelectionCandidateSnapshot[];
  autoActivatedSkillIds: string[];
};

export type SkillUsageRecord = ActiveSkillSnapshot & {
  deactivatedAt: string | null;
};

export interface SkillCatalogReader {
  listSkills(input?: SkillListFilterInput): SkillSnapshot[];
  getSkill(skillId: string): SkillSnapshot | null;
}

export interface SkillContentReader {
  load(input: SkillLoadInput): SkillContentSnapshot | null;
}

export interface SkillUsageReader {
  listActiveForSession(sessionId: string): ActiveSkillSnapshot[];
}

export type SkillCatalogServiceOptions = {
  builtinRoots?: string[];
  userRoot?: string | null;
  nowIso?: () => string;
};

export type SkillLoaderOptions = {
  maxOverviewSections?: number;
  maxFullSections?: number;
};

export type SkillUsageStoreOptions = {
  nowIso?: () => string;
};

export type SkillSelectorOptions = {
  defaultMaxCandidates?: number;
  explicitMentionBoost?: number;
  recentUseBoost?: number;
};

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
