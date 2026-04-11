export type SkillScope = "builtin" | "user";

export type SkillStatus = "enabled" | "disabled" | "shadowed" | "invalid";

export type SkillLoadLevel = "metadata" | "overview" | "full" | "resource";

export type SkillResourceKind = "reference" | "example" | "template" | "script" | "asset" | "other";

export type SkillTriggerMode = "explicit" | "suggested" | "auto" | "manual";

export type SkillSectionName =
  | "use_when"
  | "avoid_when"
  | "quick_start"
  | "workflow"
  | "validation"
  | "resources"
  | "full";

export type SkillCompatibilitySnapshot = {
  preferredAgents: string[];
  recommendedTools: string[];
  requiredTools: string[];
  filePatterns: string[];
};

export type SkillFrontmatterSnapshot = {
  name: string;
  title: string | null;
  description: string;
  version: string | null;
  tags: string[];
  preferredAgents: string[];
  recommendedTools: string[];
  requiredTools: string[];
  filePatterns: string[];
};

export type SkillResourceEntrySnapshot = {
  relativePath: string;
  absolutePath: string;
  kind: SkillResourceKind;
  sizeBytes: number | null;
};

export type SkillDocumentSectionSnapshot = {
  section: SkillSectionName;
  title: string;
  content: string;
  truncated: boolean;
};

export type SkillSnapshot = {
  id: string;
  name: string;
  title: string;
  description: string;
  schemaVersion: number;
  version: string | null;
  scope: SkillScope;
  status: SkillStatus;
  rootDir: string;
  entryPath: string;
  tags: string[];
  compatibility: SkillCompatibilitySnapshot;
  useWhen: string[];
  avoidWhen: string[];
  quickStart: string[];
  overviewSectionsAvailable: SkillSectionName[];
  resourceIndex: SkillResourceEntrySnapshot[];
  shadowedBySkillId: string | null;
  updatedAt: string | null;
  lastIndexedAt: string | null;
  lastUsedAt: string | null;
  helpfulCount: number;
  unhelpfulCount: number;
  qualityScore: number;
  conditional: boolean;
};

export type SkillContentSnapshot = {
  skillId: string;
  loadLevel: SkillLoadLevel;
  entryPath: string;
  sections: SkillDocumentSectionSnapshot[];
  resources: SkillResourceEntrySnapshot[];
  rawContent: string | null;
};

export type SkillSelectionCandidateSnapshot = {
  skillId: string;
  score: number;
  reasons: string[];
  suggestedLoadLevel: Exclude<SkillLoadLevel, "resource">;
  signals: {
    explicitMention: boolean;
    filePatternMatched: boolean;
    alreadyActive: boolean;
    recentlyUsed: boolean;
    preferredAgentMatched: boolean;
  };
};

export type ActiveSkillSnapshot = {
  skillId: string;
  workspaceId: string;
  sessionId: string;
  triggerMode: SkillTriggerMode;
  loadLevel: SkillLoadLevel;
  selectionReasons: string[];
  loadedSections: SkillSectionName[];
  loadedResourcePaths: string[];
  activatedAt: string;
  lastLoadedAt: string;
};

export type SkillLibrarySnapshot = {
  skills: SkillSnapshot[];
  activeSkills: ActiveSkillSnapshot[];
};

export type SkillListFilterInput = {
  query?: string;
  scopes?: SkillScope[];
  tags?: string[];
  enabledOnly?: boolean;
};

export type SkillLoadInput = {
  skillId: string;
  mode: SkillLoadLevel;
  resourcePath?: string;
};

export type SkillFeedbackRating = "helpful" | "unhelpful";

export type SubmitSkillFeedbackInput = {
  workspaceId: string;
  sessionId: string;
  skillId: string;
  rating: SkillFeedbackRating;
  note?: string;
};

export type ReloadSkillsInput = {
  workspaceId?: string;
};

export type ImportSkillInput = {
  workspaceId?: string;
  sourcePath?: string;
  scope?: Extract<SkillScope, "user">;
};

export type ExportSkillInput = {
  workspaceId?: string;
  skillId: string;
  destinationPath?: string;
};
