import type {
  SkillLibrarySnapshot,
  SkillListFilterInput,
  SkillScope,
  SkillSnapshot
} from "@paopao/shared";
import { SkillIndexStore } from "./SkillIndexStore.ts";
import {
  createEmptySkillLibrarySnapshot,
  type SkillCatalogRoot,
  type SkillCatalogServiceOptions
} from "./types.ts";

function normalizeQuery(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function matchesFilters(skill: SkillSnapshot, input: SkillListFilterInput | undefined): boolean {
  if (!input) {
    return true;
  }

  if (input.enabledOnly && skill.status !== "enabled") {
    return false;
  }

  if (input.scopes && input.scopes.length > 0 && !input.scopes.includes(skill.scope)) {
    return false;
  }

  if (input.tags && input.tags.length > 0) {
    const tagSet = new Set(skill.tags);
    if (!input.tags.every((tag) => tagSet.has(tag))) {
      return false;
    }
  }

  const query = normalizeQuery(input.query);
  if (!query) {
    return true;
  }

  const haystack = [
    skill.name,
    skill.title,
    skill.description,
    ...skill.tags
  ]
    .join(" ")
    .toLowerCase();

  return haystack.includes(query);
}

export class SkillCatalogService {
  private readonly indexStore = new SkillIndexStore();

  private readonly nowIso: () => string;

  private skills: SkillSnapshot[] = [];

  constructor(private readonly options: SkillCatalogServiceOptions = {}) {
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  listSkills(input?: SkillListFilterInput): SkillSnapshot[] {
    return this.skills.filter((skill) => matchesFilters(skill, input));
  }

  getSkill(skillId: string): SkillSnapshot | null {
    return this.skills.find((skill) => skill.id === skillId) ?? null;
  }

  getCatalogRoots(workspaceRoot?: string): SkillCatalogRoot[] {
    const roots: SkillCatalogRoot[] = [];

    if (workspaceRoot) {
      roots.push({
        scope: "workspace",
        rootPath: `${workspaceRoot}/.paopao/skills`,
        priority: 300
      });
    }

    if (this.options.userRoot) {
      roots.push({
        scope: "user",
        rootPath: this.options.userRoot,
        priority: 200
      });
    }

    for (const rootPath of this.options.builtinRoots ?? []) {
      roots.push({
        scope: "builtin",
        rootPath,
        priority: 100
      });
    }

    return roots;
  }

  replaceSkills(skills: SkillSnapshot[]): SkillLibrarySnapshot {
    this.skills = [...skills].sort((left, right) => left.name.localeCompare(right.name));
    this.indexStore.replace(
      this.skills.map((skill) => ({
        skill,
        sourceHash: null,
        sourceMtimeMs: null,
        lastScanAt: this.nowIso()
      }))
    );

    return {
      skills: this.listSkills(),
      activeSkills: []
    };
  }

  readLibrarySnapshot(): SkillLibrarySnapshot {
    if (this.skills.length === 0) {
      return createEmptySkillLibrarySnapshot();
    }

    return {
      skills: this.listSkills(),
      activeSkills: []
    };
  }

  listScopes(): SkillScope[] {
    return ["builtin", "user", "workspace"];
  }
}
