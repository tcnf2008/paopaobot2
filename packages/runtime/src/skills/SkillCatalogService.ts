import fs from "node:fs";
import path from "node:path";
import type {
  SkillContentLoadRequest,
  SkillContentSnapshot,
  SkillDocumentSectionSnapshot,
  SkillLibrarySnapshot,
  SkillListFilterInput,
  SkillResourceEntrySnapshot,
  SkillResourceKind,
  SkillScope,
  SkillSnapshot
} from "@paopao/shared";
import { SkillIndexStore } from "./SkillIndexStore.ts";
import {
  buildSkillId,
  createEmptySkillLibrarySnapshot,
  normalizeSectionName,
  sanitizeSkillName,
  type SkillCatalogRoot,
  type SkillCatalogServiceOptions,
  type SkillParsedDocument
} from "./types.ts";

type SkillContextCache = {
  skills: SkillSnapshot[];
  contentBySkillId: Map<string, SkillContentSnapshot>;
};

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

function parseFrontmatterValueArray(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
      .filter(Boolean);
  }

  return trimmed
    .split(",")
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function parseFrontmatter(raw: string): { metadata: Record<string, string>; body: string } {
  if (!raw.startsWith("---\n")) {
    return {
      metadata: {},
      body: raw
    };
  }

  const endIndex = raw.indexOf("\n---", 4);
  if (endIndex === -1) {
    return {
      metadata: {},
      body: raw
    };
  }

  const frontmatterRaw = raw.slice(4, endIndex);
  const body = raw.slice(endIndex + 4).replace(/^\n/, "");
  const metadata: Record<string, string> = {};

  for (const line of frontmatterRaw.split("\n")) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!match) {
      continue;
    }
    metadata[match[1].toLowerCase()] = match[2].trim();
  }

  return { metadata, body };
}

function parseSectionItems(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^[-*]\s+/, "").replace(/^\d+\.\s+/, "").trim())
    .filter(Boolean);
}

function parseSections(body: string): SkillDocumentSectionSnapshot[] {
  const lines = body.split("\n");
  const sections: SkillDocumentSectionSnapshot[] = [];
  let currentTitle = "Full";
  let currentSectionName: SkillDocumentSectionSnapshot["section"] = "full";
  let currentLines: string[] = [];

  function flush() {
    const content = currentLines.join("\n").trim();
    if (!content) {
      return;
    }
    sections.push({
      section: currentSectionName,
      title: currentTitle,
      content,
      truncated: false
    });
  }

  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line.trim());
    if (!match) {
      currentLines.push(line);
      continue;
    }

    flush();
    currentTitle = match[1].trim();
    currentSectionName = normalizeSectionName(currentTitle) ?? "full";
    currentLines = [];
  }

  flush();
  return sections;
}

function classifyResourceKind(relativePath: string): SkillResourceKind {
  const normalized = relativePath.replace(/\\/g, "/");
  if (normalized.startsWith("reference/")) {
    return "reference";
  }
  if (normalized.startsWith("examples/")) {
    return "example";
  }
  if (normalized.startsWith("templates/")) {
    return "template";
  }
  if (normalized.startsWith("scripts/")) {
    return "script";
  }
  if (normalized.startsWith("assets/")) {
    return "asset";
  }
  return "other";
}

function simpleGlobToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[|\\{}()[\]^$+?.]/g, "\\$&")
    .replace(/\*\*\//g, "__DOUBLE_STAR_DIR__")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR_DIR__/g, "(?:.*/)?")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function matchesGlobPattern(relativePath: string, pattern: string): boolean {
  const normalizedPattern = pattern.replace(/\\/g, "/");
  const normalizedPath = relativePath.replace(/\\/g, "/");
  const basename = path.posix.basename(normalizedPath);
  const matcher = (value: string) => simpleGlobToRegExp(normalizedPattern).test(value);

  return matcher(normalizedPath) || (!normalizedPattern.includes("/") && matcher(basename));
}

function listResourceEntries(rootDir: string): SkillResourceEntrySnapshot[] {
  const entries: SkillResourceEntrySnapshot[] = [];
  const queue: Array<{ absolutePath: string; relativePath: string }> = [
    { absolutePath: rootDir, relativePath: "" }
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (!fs.existsSync(current.absolutePath)) {
      continue;
    }

    for (const entry of fs.readdirSync(current.absolutePath, { withFileTypes: true })) {
      const absolutePath = path.join(current.absolutePath, entry.name);
      const relativePath = current.relativePath
        ? `${current.relativePath}/${entry.name}`
        : entry.name;

      if (entry.isDirectory()) {
        queue.push({ absolutePath, relativePath });
        continue;
      }

      if (relativePath === "SKILL.md") {
        continue;
      }

      const stats = fs.statSync(absolutePath, { throwIfNoEntry: false });
      entries.push({
        relativePath,
        absolutePath,
        kind: classifyResourceKind(relativePath),
        sizeBytes: stats?.size ?? null
      });
    }
  }

  return entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

function buildCanonicalSkillMarkdown(document: SkillParsedDocument): string {
  const frontmatter = [
    "---",
    `name: ${document.frontmatter.name}`,
    document.frontmatter.title ? `title: ${document.frontmatter.title}` : null,
    `description: ${document.frontmatter.description}`,
    `schema_version: ${document.frontmatter.schemaVersion}`,
    document.frontmatter.version ? `version: ${document.frontmatter.version}` : null,
    `tags: [${document.frontmatter.tags.join(", ")}]`,
    `preferred_agents: [${document.frontmatter.preferredAgents.join(", ")}]`,
    `recommended_tools: [${document.frontmatter.recommendedTools.join(", ")}]`,
    `required_tools: [${document.frontmatter.requiredTools.join(", ")}]`,
    `file_patterns: [${document.frontmatter.filePatterns.join(", ")}]`,
    "---",
    "",
    document.rawContent.trim(),
    ""
  ]
    .filter((line) => line !== null)
    .join("\n");

  return frontmatter;
}

function copyDirectoryRecursive(sourcePath: string, destinationPath: string): void {
  fs.mkdirSync(destinationPath, { recursive: true });
  for (const entry of fs.readdirSync(sourcePath, { withFileTypes: true })) {
    const sourceEntryPath = path.join(sourcePath, entry.name);
    const destinationEntryPath = path.join(destinationPath, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(sourceEntryPath, destinationEntryPath);
      continue;
    }
    fs.copyFileSync(sourceEntryPath, destinationEntryPath);
  }
}

function removeDirectoryRecursive(targetPath: string): void {
  if (!fs.existsSync(targetPath)) {
    return;
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

export class SkillCatalogService {
  private readonly indexStore: SkillIndexStore;

  private readonly nowIso: () => string;

  private readonly contextCache = new Map<string, SkillContextCache>();

  constructor(private readonly options: SkillCatalogServiceOptions = {}) {
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.indexStore = new SkillIndexStore(options.storageLayout?.getSkillIndexPath());
  }

  private getContextKey(workspaceRoot: string | null): string {
    return workspaceRoot?.trim() || "__global__";
  }

  private getLegacyWorkspaceSkillsRoot(workspaceRoot: string): string {
    return this.options.storageLayout?.getLegacyWorkspaceSkillsDir(workspaceRoot)
      ?? path.join(workspaceRoot, ".paopao", "skills");
  }

  private parseSkillDocument(skillDir: string): SkillParsedDocument {
    const skillPath = path.join(skillDir, "SKILL.md");
    const raw = fs.readFileSync(skillPath, "utf8");
    const { metadata, body } = parseFrontmatter(raw);
    const name = sanitizeSkillName(metadata.name ?? path.basename(skillDir));
    if (!name) {
      throw new Error(`Invalid skill name in ${skillPath}`);
    }

    const schemaVersionRaw = metadata.schema_version ?? metadata.schemaversion ?? "1";
    const schemaVersion = Number.parseInt(schemaVersionRaw, 10);
    const normalizedSchemaVersion = Number.isFinite(schemaVersion) && schemaVersion > 0 ? schemaVersion : 1;
    const sections = parseSections(body);

    const getSectionContent = (sectionName: SkillDocumentSectionSnapshot["section"]): string =>
      sections.find((section) => section.section === sectionName)?.content ?? "";

    return {
      frontmatter: {
        name,
        title: metadata.title?.trim() || null,
        description: metadata.description?.trim() || `Skill ${name}`,
        schemaVersion: normalizedSchemaVersion,
        version: metadata.version?.trim() || null,
        tags: parseFrontmatterValueArray(metadata.tags),
        preferredAgents: parseFrontmatterValueArray(metadata.preferred_agents),
        recommendedTools: parseFrontmatterValueArray(metadata.recommended_tools),
        requiredTools: parseFrontmatterValueArray(metadata.required_tools),
        filePatterns: parseFrontmatterValueArray(metadata.file_patterns)
      },
      rawContent: body.trim(),
      sections,
      useWhen: parseSectionItems(getSectionContent("use_when")),
      avoidWhen: parseSectionItems(getSectionContent("avoid_when")),
      quickStart: parseSectionItems(getSectionContent("quick_start"))
    };
  }

  private buildSkillSnapshot(input: {
    scope: SkillScope;
    skillDir: string;
    document: SkillParsedDocument;
    lastUsedAt: string | null;
  }): SkillSnapshot {
    const skillPath = path.join(input.skillDir, "SKILL.md");
    const stats = fs.statSync(skillPath, { throwIfNoEntry: false });
    const resources = listResourceEntries(input.skillDir);

    return {
      id: buildSkillId(input.scope, input.document.frontmatter.name),
      name: input.document.frontmatter.name,
      title: input.document.frontmatter.title ?? input.document.frontmatter.name,
      description: input.document.frontmatter.description,
      schemaVersion: input.document.frontmatter.schemaVersion,
      version: input.document.frontmatter.version,
      scope: input.scope,
      status: "enabled",
      rootDir: input.skillDir,
      skillDir: input.skillDir,
      entryPath: skillPath,
      tags: input.document.frontmatter.tags,
      compatibility: {
        preferredAgents: input.document.frontmatter.preferredAgents,
        recommendedTools: input.document.frontmatter.recommendedTools,
        requiredTools: input.document.frontmatter.requiredTools,
        filePatterns: input.document.frontmatter.filePatterns
      },
      useWhen: input.document.useWhen,
      avoidWhen: input.document.avoidWhen,
      quickStart: input.document.quickStart,
      overviewSectionsAvailable: input.document.sections
        .filter((section) => section.section !== "full")
        .map((section) => section.section),
      resourceIndex: resources,
      shadowedBySkillId: null,
      updatedAt: stats?.mtime.toISOString?.() ?? null,
      lastIndexedAt: this.nowIso(),
      lastUsedAt: input.lastUsedAt,
      conditional: input.document.frontmatter.filePatterns.length > 0
    };
  }

  private migrateSkillRootToUserRoot(sourceRoot: string): void {
    const userRoot = this.options.userRoot;
    if (!userRoot) {
      return;
    }

    const normalizedSourceRoot = path.resolve(sourceRoot);
    const normalizedUserRoot = path.resolve(userRoot);
    if (normalizedSourceRoot === normalizedUserRoot) {
      return;
    }

    if (!fs.existsSync(normalizedSourceRoot)) {
      return;
    }

    fs.mkdirSync(normalizedUserRoot, { recursive: true });
    for (const entry of fs.readdirSync(normalizedSourceRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }

      const sourceSkillDir = path.join(normalizedSourceRoot, entry.name);
      const sourceSkillPath = path.join(sourceSkillDir, "SKILL.md");
      if (!fs.existsSync(sourceSkillPath)) {
        continue;
      }

      try {
        const document = this.parseSkillDocument(sourceSkillDir);
        const destinationDir = path.join(normalizedUserRoot, document.frontmatter.name);
        if (fs.existsSync(destinationDir)) {
          continue;
        }

        copyDirectoryRecursive(sourceSkillDir, destinationDir);
        fs.writeFileSync(path.join(destinationDir, "SKILL.md"), buildCanonicalSkillMarkdown(document), "utf8");
      } catch {
        continue;
      }
    }
  }

  private migrateLegacySkillRoots(workspaceRoot: string | null): void {
    for (const legacyUserRoot of this.options.legacyUserRoots ?? []) {
      this.migrateSkillRootToUserRoot(legacyUserRoot);
    }

    if (workspaceRoot) {
      this.migrateSkillRootToUserRoot(this.getLegacyWorkspaceSkillsRoot(workspaceRoot));
    }
  }

  private getCatalogRoots(): SkillCatalogRoot[] {
    const roots: SkillCatalogRoot[] = [];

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

  private scanWorkspace(workspaceRoot: string | null): SkillContextCache {
    this.migrateLegacySkillRoots(workspaceRoot);
    const roots = this.getCatalogRoots();
    const entries: Array<{
      priority: number;
      scope: SkillScope;
      skill: SkillSnapshot;
      content: SkillContentSnapshot;
    }> = [];

    for (const root of roots) {
      if (!fs.existsSync(root.rootPath)) {
        continue;
      }

      for (const entry of fs.readdirSync(root.rootPath, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const skillDir = path.join(root.rootPath, entry.name);
        const skillPath = path.join(skillDir, "SKILL.md");
        if (!fs.existsSync(skillPath)) {
          continue;
        }

        try {
          const document = this.parseSkillDocument(skillDir);
          const skillId = buildSkillId(root.scope, document.frontmatter.name);
          const lastUsedAt = this.options.readLastUsedAt?.(skillId) ?? null;
          const skill = this.buildSkillSnapshot({
            scope: root.scope,
            skillDir,
            document,
            lastUsedAt
          });
          const content: SkillContentSnapshot = {
            skillId,
            loadLevel: "full",
            skillDir: skill.skillDir,
            entryPath: skill.entryPath,
            sections: document.sections,
            resources: skill.resourceIndex,
            rawContent: document.rawContent
          };
          entries.push({
            priority: root.priority,
            scope: root.scope,
            skill,
            content
          });
        } catch {
          continue;
        }
      }
    }

    const byName = new Map<string, Array<typeof entries[number]>>();
    for (const entry of entries) {
      const bucket = byName.get(entry.skill.name) ?? [];
      bucket.push(entry);
      byName.set(entry.skill.name, bucket);
    }

    const skills: SkillSnapshot[] = [];
    const contentBySkillId = new Map<string, SkillContentSnapshot>();
    for (const [, bucket] of byName) {
      const sorted = [...bucket].sort((left, right) => right.priority - left.priority);
      const activeEntry = sorted[0]!;
      skills.push(activeEntry.skill);
      contentBySkillId.set(activeEntry.skill.id, activeEntry.content);

      for (const shadowed of sorted.slice(1)) {
        skills.push({
          ...shadowed.skill,
          status: "shadowed",
          shadowedBySkillId: activeEntry.skill.id
        });
        contentBySkillId.set(shadowed.skill.id, shadowed.content);
      }
    }

    const normalizedSkills = skills.sort((left, right) => {
      if (left.status !== right.status) {
        return left.status === "enabled" ? -1 : 1;
      }
      if (left.scope !== right.scope) {
        const order: Record<SkillScope, number> = {
          user: 0,
          builtin: 1
        };
        return order[left.scope] - order[right.scope];
      }
      return left.name.localeCompare(right.name);
    });

    this.indexStore.replace(
      normalizedSkills.map((skill) => ({
        skill,
        sourceHash: null,
        sourceMtimeMs: skill.updatedAt ? new Date(skill.updatedAt).getTime() : null,
        lastScanAt: this.nowIso()
      }))
    );

    return {
      skills: normalizedSkills,
      contentBySkillId
    };
  }

  private ensureContextCache(workspaceRoot: string | null): SkillContextCache {
    const contextKey = this.getContextKey(workspaceRoot);
    const cached = this.contextCache.get(contextKey);
    if (cached) {
      return cached;
    }

    const next = this.scanWorkspace(workspaceRoot);
    this.contextCache.set(contextKey, next);
    return next;
  }

  listSkills(workspaceRoot: string | null, input?: SkillListFilterInput): SkillSnapshot[] {
    return this.ensureContextCache(workspaceRoot).skills.filter((skill) => matchesFilters(skill, input));
  }

  listDiscoverableSkills(
    workspaceRoot: string | null,
    activeSkillIds: string[] = [],
    input?: SkillListFilterInput
  ): SkillSnapshot[] {
    const activeSkillIdSet = new Set(activeSkillIds);
    return this.listSkills(workspaceRoot, input).filter((skill) => {
      if (skill.status !== "enabled") {
        return false;
      }
      if (!skill.conditional) {
        return true;
      }
      return activeSkillIdSet.has(skill.id);
    });
  }

  listConditionalSkills(workspaceRoot: string | null, input?: SkillListFilterInput): SkillSnapshot[] {
    return this.listSkills(workspaceRoot, input).filter((skill) => skill.conditional);
  }

  getSkillsMatchingFilePaths(
    workspaceRoot: string | null,
    filePaths: string[],
    input?: SkillListFilterInput
  ): SkillSnapshot[] {
    const normalizedWorkspaceRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;
    const normalizedFilePaths = filePaths
      .map((filePath) =>
        path.isAbsolute(filePath)
          ? path.resolve(filePath)
          : normalizedWorkspaceRoot
            ? path.resolve(normalizedWorkspaceRoot, filePath)
            : path.resolve(filePath)
      )
      .filter((filePath, index, items) => items.indexOf(filePath) === index);

    return this.listConditionalSkills(workspaceRoot, input).filter((skill) =>
      normalizedFilePaths.some((filePath) => this.skillMatchesFilePath(skill, filePath, normalizedWorkspaceRoot))
    );
  }

  getSkill(workspaceRoot: string | null, skillId: string): SkillSnapshot | null {
    return this.ensureContextCache(workspaceRoot).skills.find((skill) => skill.id === skillId) ?? null;
  }

  skillMatchesFilePath(
    skill: SkillSnapshot,
    filePath: string,
    workspaceRoot: string | null = null
  ): boolean {
    if (skill.compatibility.filePatterns.length === 0) {
      return false;
    }

    const normalizedFilePath = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : workspaceRoot
        ? path.resolve(workspaceRoot, filePath)
        : path.resolve(filePath);
    const normalizedWorkspaceRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;
    const relativeToWorkspace =
      normalizedWorkspaceRoot && normalizedFilePath.startsWith(`${normalizedWorkspaceRoot}${path.sep}`)
        ? path.relative(normalizedWorkspaceRoot, normalizedFilePath)
        : null;
    const relativeToSkillRoot = path.relative(skill.rootDir, normalizedFilePath);
    const candidates = [
      normalizedFilePath,
      relativeToWorkspace,
      relativeToSkillRoot.startsWith("..") ? null : relativeToSkillRoot
    ]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.replace(/\\/g, "/"));

    return skill.compatibility.filePatterns.some((pattern) =>
      candidates.some((candidate) => matchesGlobPattern(candidate, pattern))
    );
  }

  load(workspaceRoot: string | null, input: SkillContentLoadRequest): SkillContentSnapshot | null {
    const content = this.ensureContextCache(workspaceRoot).contentBySkillId.get(input.skillId);
    if (!content) {
      return null;
    }

    if (input.mode === "resource") {
      return {
        ...content,
        loadLevel: "resource",
        sections: [],
        resources: input.resourcePath
          ? content.resources.filter((resource) => resource.relativePath === input.resourcePath)
          : content.resources,
        rawContent: null
      };
    }

    if (input.mode === "metadata") {
      return {
        ...content,
        loadLevel: "metadata",
        sections: [],
        rawContent: null
      };
    }

    const relevantSections =
      input.mode === "overview"
        ? content.sections.filter((section) => ["use_when", "avoid_when", "quick_start", "resources"].includes(section.section))
        : content.sections;

    return {
      ...content,
      loadLevel: input.mode,
      sections: relevantSections,
      rawContent: input.mode === "full" ? content.rawContent : null
    };
  }

  readLibrarySnapshot(workspaceRoot: string | null): SkillLibrarySnapshot {
    const skills = this.listSkills(workspaceRoot);
    if (skills.length === 0) {
      return createEmptySkillLibrarySnapshot();
    }

    return {
      skills
    };
  }

  reload(workspaceRoot: string | null): SkillLibrarySnapshot {
    this.contextCache.clear();
    return this.readLibrarySnapshot(workspaceRoot);
  }

  // activateSkill / recordSkillLoad only change usage state (active set +
  // lastUsedAt), never the catalog contents (which skills exist, their
  // SKILL.md). reload() clears the whole contextCache and forces a full
  // scanWorkspace re-scan -- including the O(sessions) getLastUsedAt lookup
  // for *every* skill -- on each activation. That made a turn activating N
  // skills re-scan up to N+1 times. Instead, refresh just the touched skill's
  // lastUsedAt in the existing cache. If the cache is cold the next read will
  // scan once and pick up the fresh value anyway, so this stays a no-op then.
  touchSkillLastUsedAt(workspaceRoot: string | null, skillId: string): void {
    const cached = this.contextCache.get(this.getContextKey(workspaceRoot));
    if (!cached) {
      return;
    }
    const lastUsedAt = this.options.readLastUsedAt?.(skillId) ?? null;
    cached.skills = cached.skills.map((skill) =>
      skill.id === skillId ? { ...skill, lastUsedAt } : skill
    );
  }

  importSkill(input: {
    workspaceRoot: string | null;
    sourcePath: string;
    scope?: Extract<SkillScope, "user">;
  }): SkillSnapshot {
    const targetRoot = this.options.userRoot ?? null;
    if (!targetRoot) {
      throw new Error("Target skill root is not available.");
    }

    const sourcePath = path.resolve(input.sourcePath);
    const sourceSkillPath = path.join(sourcePath, "SKILL.md");
    if (!fs.existsSync(sourceSkillPath)) {
      throw new Error("The selected directory does not contain SKILL.md.");
    }

    const document = this.parseSkillDocument(sourcePath);
    const destinationDir = path.join(targetRoot, document.frontmatter.name);
    removeDirectoryRecursive(destinationDir);
    copyDirectoryRecursive(sourcePath, destinationDir);
    fs.writeFileSync(path.join(destinationDir, "SKILL.md"), buildCanonicalSkillMarkdown(document), "utf8");

    this.reload(input.workspaceRoot);
    const skill = this.getSkill(
      input.workspaceRoot,
      buildSkillId("user", document.frontmatter.name)
    );
    if (!skill) {
      throw new Error("Imported skill could not be loaded.");
    }
    return skill;
  }

  exportSkill(input: {
    workspaceRoot: string | null;
    skillId: string;
    destinationPath: string;
  }): string {
    const skill = this.getSkill(input.workspaceRoot, input.skillId);
    if (!skill) {
      throw new Error(`Skill not found: ${input.skillId}`);
    }

    const destinationDir = path.join(path.resolve(input.destinationPath), skill.name);
    removeDirectoryRecursive(destinationDir);
    copyDirectoryRecursive(skill.rootDir, destinationDir);
    return destinationDir;
  }
}
