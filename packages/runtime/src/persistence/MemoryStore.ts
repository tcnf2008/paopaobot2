import fs from "node:fs";
import path from "node:path";
import { StorageLayout } from "./storageLayout.ts";
import type {
  MemoryConsolidationProposal,
  MemoryLocation,
  MemoryProposal,
  MemoryTopic,
  MemoryType
} from "../memory/types.ts";
import {
  buildCoreMemorySkeleton,
  getCoreMemoryHeader,
  isCoreMemoryDocument,
  isCoreMemoryLocation,
  truncateCoreMemory
} from "../memory/coreMemory.ts";

const INDEX_NAME = "MEMORY.md";
const MEMORY_TYPES = new Set<MemoryType>(["project", "user", "feedback", "reference"]);
const MAX_TOPIC_CONTENT_CHARS = 24_000;
const MAX_INDEX_CHARS = 25_000;
const MAX_PROJECT_CORE_CHARS = 2_000;
const MAX_PROJECT_MAP_CHARS = 1_200;
const PROJECT_MAP_ITEM_LIMIT = 8;
const PROJECT_CORE_ITEM_LIMIT = 6;
const CORE_MEMORY_SLUG = "core-memory";
const SECRET_PATTERN =
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|api[_-]?key\s*[:=]\s*['"]?[A-Za-z0-9_\-]{16,}|password\s*[:=]\s*['"]?\S{8,})/i;

type MemoryStoreOptions = {
  nowIso: () => string;
  storageLayout: StorageLayout;
};

function normalizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function validateAgentType(agentType: string | undefined): string {
  const normalized = normalizeSlug(agentType ?? "");
  if (!normalized) {
    throw new Error("agentType is required for agent memory.");
  }
  return normalized;
}

function parseFrontmatter(raw: string): { metadata: Record<string, string>; content: string } {
  if (!raw.startsWith("---\n")) {
    return { metadata: {}, content: raw.trim() };
  }

  const endIndex = raw.indexOf("\n---", 4);
  if (endIndex === -1) {
    return { metadata: {}, content: raw.trim() };
  }

  const metadata: Record<string, string> = {};
  for (const line of raw.slice(4, endIndex).split("\n")) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (match) {
      metadata[match[1]] = match[2].replace(/^"|"$/g, "");
    }
  }

  return { metadata, content: raw.slice(endIndex + 4).trim() };
}

function buildTopicFile(input: {
  title: string;
  description: string;
  type: MemoryType;
  updatedAt: string;
  content: string;
}): string {
  return [
    "---",
    `title: "${input.title.replace(/"/g, "'")}"`,
    `description: "${input.description.replace(/"/g, "'")}"`,
    `type: ${input.type}`,
    `updatedAt: ${input.updatedAt}`,
    "---",
    "",
    input.content.trim(),
    ""
  ].join("\n");
}

function scoreMemory(query: string, topic: MemoryTopic): number {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/i)
    .filter((token) => token.length >= 3);
  const haystack = `${topic.slug} ${topic.title} ${topic.description} ${topic.content}`.toLowerCase();
  return tokens.reduce((score, token) => score + (haystack.includes(token) ? 1 : 0), 0);
}

function truncateWithEllipsis(value: string, maxChars: number): string {
  const normalized = value.trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 3) {
    return normalized.slice(0, maxChars);
  }
  return `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
}

function normalizeInlineText(value: string, maxChars = 220): string {
  return truncateWithEllipsis(
    value
      .replace(/\[(.*?)\]\((.*?)\)/g, "$1")
      .replace(/^#+\s+/gm, "")
      .replace(/^[-*]\s+/gm, "")
      .replace(/\s+/g, " ")
      .trim(),
    maxChars
  );
}

function getFirstMeaningfulLine(value: string): string {
  for (const line of value.split("\n")) {
    const normalized = normalizeInlineText(line, 220);
    if (normalized) {
      return normalized;
    }
  }
  return "";
}

function extractMarkdownSection(raw: string, heading: string): string | null {
  const lines = raw.split("\n");
  const sectionHeader = `## ${heading}`;
  const body: string[] = [];
  let collecting = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === sectionHeader) {
      collecting = true;
      continue;
    }
    if (collecting && /^##\s+/.test(trimmed)) {
      break;
    }
    if (collecting) {
      body.push(line);
    }
  }

  const content = body.join("\n").trim();
  return content || null;
}

function fitLines(lines: string[], maxChars: number, fallback: string): string {
  const cleaned = lines
    .map((line) => line.trim())
    .filter(Boolean);
  if (cleaned.length === 0) {
    return fallback;
  }

  const kept: string[] = [];
  let used = 0;
  for (const line of cleaned) {
    const nextLength = used + (kept.length > 0 ? 1 : 0) + line.length;
    if (nextLength <= maxChars) {
      kept.push(line);
      used = nextLength;
      continue;
    }
    if (kept.length === 0) {
      kept.push(truncateWithEllipsis(line, maxChars));
    }
    break;
  }

  return kept.length > 0 ? kept.join("\n") : fallback;
}

function sortMemoriesForManifest(memories: MemoryTopic[]): MemoryTopic[] {
  return [...memories].sort((left, right) => {
    const updated = (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
    return updated === 0 ? left.slug.localeCompare(right.slug) : updated;
  });
}

function getProjectMemoryUsageHint(memory: MemoryTopic): string {
  if (memory.type === "reference") {
    return "Read when implementing against this reference.";
  }
  if (memory.type === "feedback") {
    return "Read when avoiding repeated mistakes or applying learned corrections.";
  }
  if (memory.type === "user") {
    return "Read when project work depends on stable user preferences.";
  }
  return "Read when touching this project convention or workflow again.";
}

function buildDerivedProjectCoreLines(memories: MemoryTopic[]): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];

  for (const memory of sortMemoriesForManifest(memories)) {
    const summarySource = memory.description || getFirstMeaningfulLine(memory.content) || memory.type;
    const summary = normalizeInlineText(summarySource, 220);
    if (!summary) {
      continue;
    }
    const line = `- ${memory.title}: ${summary}`;
    if (seen.has(line)) {
      continue;
    }
    seen.add(line);
    lines.push(line);
    if (lines.length >= PROJECT_CORE_ITEM_LIMIT) {
      break;
    }
  }

  return lines;
}

function buildProjectMemoryMapLines(memories: MemoryTopic[]): string[] {
  return sortMemoriesForManifest(memories)
    .slice(0, PROJECT_MAP_ITEM_LIMIT)
    .map((memory) => {
      const hook = normalizeInlineText(memory.description || getFirstMeaningfulLine(memory.content) || memory.type, 120);
      const hint = getProjectMemoryUsageHint(memory);
      return `- [${memory.title}](${memory.slug}.md) - ${hook || memory.type}. ${hint}`;
    });
}

function buildProjectManifest(
  existingManifest: string,
  memories: MemoryTopic[],
  input?: { coreBody?: string | null }
): string {
  const preservedCore = extractMarkdownSection(existingManifest, "Core");
  const explicitCore = input?.coreBody?.trim() || null;
  const coreLines = explicitCore
    ? explicitCore.split("\n")
    : preservedCore
      ? preservedCore.split("\n")
      : buildDerivedProjectCoreLines(memories);
  const coreBody = fitLines(coreLines, MAX_PROJECT_CORE_CHARS, "- None yet.");
  const memoryMapBody = fitLines(
    buildProjectMemoryMapLines(memories),
    MAX_PROJECT_MAP_CHARS,
    "- None yet."
  );

  return [
    "# Project Memory",
    "",
    "## Core",
    coreBody,
    "",
    "## Memory Map",
    memoryMapBody,
    ""
  ].join("\n");
}

function getCoreMemorySyntheticTitle(location: MemoryLocation): string {
  if (location.scope === "user") {
    return "User Core Memory";
  }
  if (location.scope === "agent") {
    return `Agent Core Memory (${validateAgentType(location.agentType)})`;
  }
  return "Global Core Memory";
}

function getCoreMemorySyntheticDescription(location: MemoryLocation): string {
  if (location.scope === "user") {
    return "Single AI-maintained user core memory file.";
  }
  if (location.scope === "agent") {
    return "Single AI-maintained agent core memory file.";
  }
  return "Single AI-maintained global core memory file.";
}

function getCoreMemorySections(location: MemoryLocation): string[] {
  if (location.scope === "user") {
    return ["Preferences", "Communication", "Workflow", "Constraints", "Durable Corrections"];
  }
  if (location.scope === "agent") {
    return ["Role", "Effective Strategies", "Working Defaults", "Pitfalls", "Scope Rules"];
  }
  return ["Always Apply", "Cross-Project Defaults", "Safety Rules", "Stable Policies"];
}

function getFallbackEvidenceSection(location: MemoryLocation): string {
  if (location.scope === "user") {
    return "Durable Corrections";
  }
  if (location.scope === "agent") {
    return "Effective Strategies";
  }
  return "Stable Policies";
}

function normalizeCoreMemoryDocument(value: string, location: MemoryLocation): string {
  const trimmed = value.trim();
  const header = getCoreMemoryHeader(location);
  if (!trimmed) {
    return buildCoreMemorySkeleton(location);
  }
  if (trimmed.startsWith(header)) {
    return truncateCoreMemory(trimmed);
  }

  const withoutLeadingHeading = trimmed.replace(/^#\s+[^\n]+\n*/u, "").trim();
  const body = withoutLeadingHeading || trimmed;
  return truncateCoreMemory(`${header}\n\n${body}`);
}

function collectSectionLines(raw: string, heading: string): string[] {
  const content = extractMarkdownSection(raw, heading);
  if (!content) {
    return [];
  }

  return content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function buildCoreMemoryDocument(
  location: MemoryLocation,
  sections: Record<string, string[]>
): string {
  const body = getCoreMemorySections(location).flatMap((sectionName) => {
    const sectionLines = sections[sectionName]
      ?.map((line) => line.trim())
      .filter(Boolean) ?? [];
    return [
      `## ${sectionName}`,
      ...(sectionLines.length > 0 ? sectionLines : ["- None yet."]),
      ""
    ];
  });

  return normalizeCoreMemoryDocument([getCoreMemoryHeader(location), "", ...body].join("\n"), location);
}

function extractEvidenceLines(value: string, limit = 8): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];

  for (const rawLine of value.split("\n")) {
    const normalized = normalizeInlineText(
      rawLine.replace(/^(user|assistant|system|tool)\s*:\s*/i, "").replace(/^[-*]\s*/, ""),
      220
    );
    if (!normalized || normalized.length < 6) {
      continue;
    }
    const bullet = `- ${normalized}`;
    if (seen.has(bullet)) {
      continue;
    }
    seen.add(bullet);
    lines.push(bullet);
    if (lines.length >= limit) {
      break;
    }
  }

  return lines;
}

function buildCoreMemoryTopic(location: MemoryLocation, filePath: string, content: string): MemoryTopic {
  return {
    slug: CORE_MEMORY_SLUG,
    title: getCoreMemorySyntheticTitle(location),
    description: getCoreMemorySyntheticDescription(location),
    type: location.scope === "user" ? "user" : "project",
    content: truncateCoreMemory(content),
    filePath,
    updatedAt: fs.existsSync(filePath) ? fs.statSync(filePath).mtime.toISOString() : null,
    scope: location.scope,
    agentType: location.scope === "agent" ? validateAgentType(location.agentType) : null
  };
}

export class MemoryStore {
  constructor(private readonly options: MemoryStoreOptions) {}

  private getTrashDir(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    return path.join(this.getDir(rootPath, location), ".trash");
  }

  private getLegacyDir(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    if (location.scope === "agent") {
      return this.options.storageLayout.getLegacyProjectAgentMemoryDir(
        rootPath,
        validateAgentType(location.agentType)
      );
    }
    return this.getDir(rootPath, location);
  }

  private getDir(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    if (location.scope === "agent") {
      return this.options.storageLayout.getAgentMemoryDir(rootPath, validateAgentType(location.agentType));
    }
    if (location.scope === "user") {
      return this.options.storageLayout.getUserMemoryDir();
    }
    if (location.scope === "global") {
      return this.options.storageLayout.getGlobalMemoryDir();
    }
    return this.options.storageLayout.getMemoryDir(rootPath);
  }

  getIndexPath(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    if (location.scope === "agent") {
      return this.options.storageLayout.getAgentMemoryIndexPath(rootPath, validateAgentType(location.agentType));
    }
    if (location.scope === "user") {
      return this.options.storageLayout.getUserMemoryIndexPath();
    }
    if (location.scope === "global") {
      return this.options.storageLayout.getGlobalMemoryIndexPath();
    }
    return this.options.storageLayout.getMemoryIndexPath(rootPath);
  }

  private getTopicPath(
    rootPath: string,
    slug: string,
    location: MemoryLocation = { scope: "project" }
  ): string {
    if (location.scope === "agent") {
      return this.options.storageLayout.getAgentMemoryTopicPath(rootPath, validateAgentType(location.agentType), slug);
    }
    if (location.scope === "user") {
      return this.options.storageLayout.getUserMemoryTopicPath(slug);
    }
    if (location.scope === "global") {
      return this.options.storageLayout.getGlobalMemoryTopicPath(slug);
    }
    return this.options.storageLayout.getMemoryTopicPath(rootPath, slug);
  }

  getConsolidationLogPath(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    return path.join(this.getDir(rootPath, location), "CONSOLIDATION_LOG.jsonl");
  }

  private getLegacyIndexPath(rootPath: string, location: MemoryLocation): string {
    if (location.scope === "agent") {
      return this.options.storageLayout.getLegacyProjectAgentMemoryIndexPath(
        rootPath,
        validateAgentType(location.agentType)
      );
    }
    return this.getIndexPath(rootPath, location);
  }

  private getIndexHeader(location: MemoryLocation = { scope: "project" }): string {
    if (location.scope === "agent") {
      return `# Agent Memory Index: ${validateAgentType(location.agentType)}`;
    }
    if (location.scope === "user") {
      return "# User Memory Index";
    }
    if (location.scope === "global") {
      return "# Global Memory Index";
    }
    return "# Memory Index";
  }

  recordConsolidationEvent(
    rootPath: string,
    location: MemoryLocation,
    entry: Record<string, unknown>
  ): void {
    const logPath = this.getConsolidationLogPath(rootPath, location);
    this.options.storageLayout.ensureDir(logPath);
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({
        ...entry,
        scope: location.scope,
        agentType: location.scope === "agent" ? validateAgentType(location.agentType) : null,
        createdAt: this.options.nowIso()
      })}\n`,
      "utf8"
    );
  }

  readConsolidationEvents(
    rootPath: string,
    location: MemoryLocation = { scope: "project" }
  ): Record<string, unknown>[] {
    const logPath = this.getConsolidationLogPath(rootPath, location);
    if (!fs.existsSync(logPath)) {
      return [];
    }

    return fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is Record<string, unknown> => Boolean(entry));
  }

  private writeMemoryFile(
    rootPath: string,
    location: MemoryLocation,
    input: {
      slug: string;
      title: string;
      description: string;
      type: MemoryType;
      content: string;
    }
  ): MemoryTopic {
    const updatedAt = this.options.nowIso();
    const filePath = this.getTopicPath(rootPath, input.slug, location);
    this.options.storageLayout.ensureDir(filePath);
    fs.writeFileSync(
      `${filePath}.tmp`,
      buildTopicFile({
        title: input.title,
        description: input.description,
        type: input.type,
        updatedAt,
        content: input.content.slice(0, MAX_TOPIC_CONTENT_CHARS)
      }),
      "utf8"
    );
    fs.renameSync(`${filePath}.tmp`, filePath);
    return this.readMemory(rootPath, input.slug, location)!;
  }

  private readTopicFile(filePath: string, location: MemoryLocation): MemoryTopic {
    const { metadata, content } = parseFrontmatter(fs.readFileSync(filePath, "utf8"));
    const slug = path.basename(filePath, ".md");
    const type = MEMORY_TYPES.has(metadata.type as MemoryType) ? (metadata.type as MemoryType) : "project";
    return {
      slug,
      title: metadata.title || slug,
      description: metadata.description || "",
      type,
      content,
      filePath,
      updatedAt: metadata.updatedAt || null,
      scope: location.scope,
      agentType: location.scope === "agent" ? validateAgentType(location.agentType) : null
    };
  }

  private listTopicFilesFromDir(dir: string, location: MemoryLocation): MemoryTopic[] {
    if (!fs.existsSync(dir)) {
      return [];
    }

    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== INDEX_NAME)
      .map((entry) => this.readTopicFile(path.join(dir, entry.name), location))
      .sort((left, right) => left.slug.localeCompare(right.slug));
  }

  private listLegacyMemories(rootPath: string, location: MemoryLocation): MemoryTopic[] {
    return this.listTopicFilesFromDir(this.getLegacyDir(rootPath, location), location);
  }

  private buildLegacyCoreMemoryEvidence(
    rootPath: string,
    location: MemoryLocation,
    existingIndexRaw?: string | null
  ): string {
    const legacyIndexPath = this.getLegacyIndexPath(rootPath, location);
    const legacyIndex = existingIndexRaw
      ?? (fs.existsSync(legacyIndexPath) ? fs.readFileSync(legacyIndexPath, "utf8").trim() : "");
    const legacyMemories = this.listLegacyMemories(rootPath, location);
    const summaries = legacyMemories.map((memory) => [
      `title: ${memory.title}`,
      memory.description ? `description: ${memory.description}` : null,
      `updatedAt: ${memory.updatedAt ?? "(unknown)"}`,
      "content:",
      memory.content.length > 2_000 ? `${memory.content.slice(0, 2_000).trim()}...` : memory.content
    ].filter(Boolean).join("\n"));

    return [
      legacyIndex ? "Legacy memory index:" : null,
      legacyIndex || null,
      summaries.length > 0 ? "Legacy memory topics:" : null,
      summaries.join("\n\n---\n\n") || null
    ].filter(Boolean).join("\n\n");
  }

  private migrateLegacyCoreMemory(
    rootPath: string,
    location: MemoryLocation,
    existingIndexRaw?: string | null
  ): string | null {
    const evidenceText = this.buildLegacyCoreMemoryEvidence(rootPath, location, existingIndexRaw);
    if (!evidenceText.trim()) {
      return null;
    }

    const migrated = this.deriveCoreMemoryFallback(rootPath, location, {
      existingCoreMemory: buildCoreMemorySkeleton(location),
      evidenceText
    });
    return this.writeCoreMemory(rootPath, location, migrated, {
      action: "migrate_legacy_core_memory"
    });
  }

  private moveMemoryToTrash(
    rootPath: string,
    slug: string,
    location: MemoryLocation = { scope: "project" }
  ): string | null {
    const memory = this.readMemory(rootPath, slug, location);
    if (!memory) {
      return null;
    }
    const trashDir = this.getTrashDir(rootPath, location);
    fs.mkdirSync(trashDir, { recursive: true });
    const trashPath = path.join(
      trashDir,
      `${this.options.nowIso().replace(/[:.]/g, "-")}-${memory.slug}.md`
    );
    fs.renameSync(memory.filePath, trashPath);
    return trashPath;
  }

  ensureIndex(rootPath: string, location: MemoryLocation = { scope: "project" }): void {
    if (isCoreMemoryLocation(location)) {
      if (!this.readCoreMemory(rootPath, location, { migrateLegacy: true })) {
        this.writeCoreMemory(rootPath, location, buildCoreMemorySkeleton(location), {
          action: "initialize_core_memory"
        });
      }
      return;
    }

    const indexPath = this.getIndexPath(rootPath, location);
    if (fs.existsSync(indexPath)) {
      return;
    }
    this.options.storageLayout.ensureDir(indexPath);
    const initialContent = location.scope === "project"
      ? buildProjectManifest("", [])
      : `${this.getIndexHeader(location)}\n\n`;
    fs.writeFileSync(indexPath, initialContent, "utf8");
  }

  readIndex(rootPath: string, location: MemoryLocation = { scope: "project" }): string | null {
    if (isCoreMemoryLocation(location)) {
      return this.readCoreMemory(rootPath, location, { migrateLegacy: true });
    }

    const indexPath = this.getIndexPath(rootPath, location);
    if (!fs.existsSync(indexPath)) {
      return null;
    }

    const raw = fs.readFileSync(indexPath, "utf8").trim();
    return raw || null;
  }

  rewriteProjectManifest(
    rootPath: string,
    input?: { coreBody?: string | null; action?: string }
  ): string {
    const location: MemoryLocation = { scope: "project" };
    const memories = this.listMemories(rootPath, location);
    const indexPath = this.getIndexPath(rootPath, location);
    const existingManifest = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8") : "";
    const content = buildProjectManifest(existingManifest, memories, {
      coreBody: input?.coreBody ?? null
    });
    this.options.storageLayout.ensureDir(indexPath);
    fs.writeFileSync(`${indexPath}.tmp`, content, "utf8");
    fs.renameSync(`${indexPath}.tmp`, indexPath);
    this.recordConsolidationEvent(rootPath, location, {
      action: input?.action ?? "rebuild_project_manifest",
      memoryCount: memories.length,
      indexPath
    });
    return content;
  }

  readCoreMemory(
    rootPath: string,
    location: MemoryLocation,
    input?: { migrateLegacy?: boolean }
  ): string | null {
    if (!isCoreMemoryLocation(location)) {
      return null;
    }

    const indexPath = this.getIndexPath(rootPath, location);
    if (fs.existsSync(indexPath)) {
      const raw = fs.readFileSync(indexPath, "utf8").trim();
      if (isCoreMemoryDocument(raw, location)) {
        return truncateCoreMemory(raw);
      }
      if (input?.migrateLegacy) {
        return this.migrateLegacyCoreMemory(rootPath, location, raw);
      }
      return null;
    }

    if (input?.migrateLegacy) {
      return this.migrateLegacyCoreMemory(rootPath, location, null);
    }

    return null;
  }

  writeCoreMemory(
    rootPath: string,
    location: MemoryLocation,
    content: string,
    input?: { action?: string }
  ): string {
    if (!isCoreMemoryLocation(location)) {
      throw new Error(`Unsupported core memory scope: ${location.scope}`);
    }

    const normalized = normalizeCoreMemoryDocument(content, location);
    if (SECRET_PATTERN.test(normalized)) {
      throw new Error(`Refusing to write core memory that appears to contain a secret: ${location.scope}`);
    }
    const indexPath = this.getIndexPath(rootPath, location);
    this.options.storageLayout.ensureDir(indexPath);
    fs.writeFileSync(`${indexPath}.tmp`, truncateCoreMemory(normalized), "utf8");
    fs.renameSync(`${indexPath}.tmp`, indexPath);
    this.recordConsolidationEvent(rootPath, location, {
      action: input?.action ?? "write_core_memory",
      indexPath,
      charCount: truncateCoreMemory(normalized).length
    });
    return truncateCoreMemory(normalized);
  }

  deriveCoreMemoryFallback(
    rootPath: string,
    location: MemoryLocation,
    input: {
      existingCoreMemory?: string | null;
      evidenceText: string;
    }
  ): string {
    void rootPath;
    const existing = normalizeCoreMemoryDocument(
      input.existingCoreMemory || buildCoreMemorySkeleton(location),
      location
    );
    const sectionNames = getCoreMemorySections(location);
    const sections = Object.fromEntries(
      sectionNames.map((sectionName) => [sectionName, collectSectionLines(existing, sectionName)])
    ) as Record<string, string[]>;
    const evidenceSection = getFallbackEvidenceSection(location);
    const priorEvidence = sections[evidenceSection]
      .filter((line) => line !== "- None yet.");
    const mergedEvidence = [...priorEvidence, ...extractEvidenceLines(input.evidenceText)];
    const dedupedEvidence = [...new Set(mergedEvidence)].slice(0, 12);
    sections[evidenceSection] = dedupedEvidence.length > 0 ? dedupedEvidence : ["- None yet."];
    return buildCoreMemoryDocument(location, sections);
  }

  listMemories(rootPath: string, location: MemoryLocation = { scope: "project" }): MemoryTopic[] {
    if (isCoreMemoryLocation(location)) {
      const content = this.readCoreMemory(rootPath, location, { migrateLegacy: true });
      if (!content) {
        return [];
      }
      return [buildCoreMemoryTopic(location, this.getIndexPath(rootPath, location), content)];
    }

    const dir = this.getDir(rootPath, location);
    if (!fs.existsSync(dir)) {
      return [];
    }

    return this.listTopicFilesFromDir(dir, location);
  }

  readMemory(
    rootPath: string,
    slug: string,
    location: MemoryLocation = { scope: "project" }
  ): MemoryTopic | null {
    const normalizedSlug = normalizeSlug(slug);
    if (isCoreMemoryLocation(location)) {
      if (normalizedSlug !== CORE_MEMORY_SLUG) {
        return null;
      }
      return this.listMemories(rootPath, location)[0] ?? null;
    }
    return this.listMemories(rootPath, location).find((memory) => memory.slug === normalizedSlug) ?? null;
  }

  searchMemories(
    rootPath: string,
    query: string,
    input: MemoryLocation & { limit?: number } = { scope: "project" }
  ): MemoryTopic[] {
    const limit = input.limit ?? 5;
    return this.listMemories(rootPath, input)
      .map((topic) => ({ topic, score: scoreMemory(query, topic) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || left.topic.slug.localeCompare(right.topic.slug))
      .slice(0, limit)
      .map((entry) => entry.topic);
  }

  upsertMemory(
    rootPath: string,
    proposal: MemoryProposal,
    defaultLocation: MemoryLocation = { scope: "project" }
  ): MemoryTopic | null {
    if (proposal.action === "skip") {
      return null;
    }
    if (!MEMORY_TYPES.has(proposal.type)) {
      throw new Error(`Unsupported memory type: ${proposal.type}`);
    }
    if (SECRET_PATTERN.test(`${proposal.title}\n${proposal.description}\n${proposal.content}`)) {
      throw new Error(`Refusing to write memory that appears to contain a secret: ${proposal.slug}`);
    }

    const location: MemoryLocation = {
      scope: proposal.scope ?? defaultLocation.scope,
      agentType: proposal.agentType ?? defaultLocation.agentType
    };
    if (isCoreMemoryLocation(location)) {
      throw new Error(`Use core memory rewrite pipeline for ${location.scope} memory writes.`);
    }
    const slug = normalizeSlug(proposal.slug || proposal.title);
    if (!slug) {
      throw new Error("Memory slug is required.");
    }
    const existing = this.readMemory(rootPath, slug, location);
    const updatedAt = this.options.nowIso();
    const content =
      proposal.action === "update" && existing
        ? `${existing.content.trim()}\n\n## Update ${updatedAt}\n${proposal.content.trim()}`
        : proposal.content.trim();
    const finalContent = content.slice(0, MAX_TOPIC_CONTENT_CHARS);
    const filePath = this.getTopicPath(rootPath, slug, location);
    this.options.storageLayout.ensureDir(filePath);
    fs.writeFileSync(
      `${filePath}.tmp`,
      buildTopicFile({
        title: proposal.title.trim() || existing?.title || slug,
        description: proposal.description.trim() || existing?.description || "",
        type: proposal.type,
        updatedAt,
        content: finalContent
      }),
      "utf8"
    );
    fs.renameSync(`${filePath}.tmp`, filePath);
    this.recordConsolidationEvent(rootPath, location, {
      action: proposal.action,
      slug,
      title: proposal.title.trim() || existing?.title || slug
    });
    this.consolidateIndex(rootPath, location);
    return this.readMemory(rootPath, slug, location);
  }

  applyProposals(
    rootPath: string,
    proposals: MemoryProposal[],
    location: MemoryLocation = { scope: "project" }
  ): MemoryTopic[] {
    const written: MemoryTopic[] = [];
    for (const proposal of proposals) {
      const result = this.upsertMemory(rootPath, proposal, location);
      if (result) {
        written.push(result);
      }
    }
    return written;
  }

  applyConsolidationProposals(
    rootPath: string,
    proposals: MemoryConsolidationProposal[],
    location: MemoryLocation = { scope: "project" }
  ): void {
    if (isCoreMemoryLocation(location)) {
      this.recordConsolidationEvent(rootPath, location, {
        action: "semantic_consolidation_skipped_core_scope",
        proposalCount: proposals.length
      });
      return;
    }

    for (const proposal of proposals) {
      if (proposal.action === "keep") {
        this.recordConsolidationEvent(rootPath, location, {
          action: "semantic_keep",
          slug: proposal.slug,
          reason: proposal.reason ?? null
        });
        continue;
      }

      if (proposal.action === "delete") {
        const trashPath = this.moveMemoryToTrash(rootPath, proposal.slug, location);
        this.recordConsolidationEvent(rootPath, location, {
          action: "semantic_delete",
          slug: proposal.slug,
          trashPath,
          reason: proposal.reason ?? null
        });
        continue;
      }

      if (proposal.action === "rewrite") {
        const existing = this.readMemory(rootPath, proposal.slug, location);
        const rewritten = this.writeMemoryFile(rootPath, location, {
          slug: normalizeSlug(proposal.slug),
          title: proposal.title.trim() || existing?.title || proposal.slug,
          description: proposal.description.trim() || existing?.description || "",
          type: existing?.type ?? "project",
          content: proposal.content.trim()
        });
        this.recordConsolidationEvent(rootPath, location, {
          action: "semantic_rewrite",
          slug: rewritten.slug,
          title: rewritten.title,
          reason: proposal.reason ?? null
        });
        continue;
      }

      const normalizedTargetSlug = normalizeSlug(proposal.targetSlug || proposal.title);
      const targetExisting = this.readMemory(rootPath, normalizedTargetSlug, location);
      const sourceTopics = proposal.sourceSlugs
        .map((slug) => this.readMemory(rootPath, slug, location))
        .filter((memory): memory is MemoryTopic => Boolean(memory));
      const inferredType = targetExisting?.type ?? sourceTopics[0]?.type ?? "project";
      const merged = this.writeMemoryFile(rootPath, location, {
        slug: normalizedTargetSlug,
        title: proposal.title.trim() || targetExisting?.title || normalizedTargetSlug,
        description: proposal.description.trim() || targetExisting?.description || "",
        type: inferredType,
        content: proposal.content.trim()
      });
      const trashed = proposal.sourceSlugs
        .map((slug) => normalizeSlug(slug))
        .filter((slug) => slug && slug !== merged.slug)
        .map((slug) => ({ slug, trashPath: this.moveMemoryToTrash(rootPath, slug, location) }));
      this.recordConsolidationEvent(rootPath, location, {
        action: "semantic_merge",
        targetSlug: merged.slug,
        sourceSlugs: trashed.map((entry) => entry.slug),
        trashed,
        reason: proposal.reason ?? null
      });
    }

    this.consolidateIndex(rootPath, location);
  }

  consolidateIndex(rootPath: string, location: MemoryLocation = { scope: "project" }): void {
    if (location.scope === "project") {
      this.consolidateProjectManifest(rootPath);
      return;
    }
    if (isCoreMemoryLocation(location)) {
      const content = this.readCoreMemory(rootPath, location, { migrateLegacy: true })
        ?? buildCoreMemorySkeleton(location);
      this.writeCoreMemory(rootPath, location, content, {
        action: "refresh_core_memory"
      });
      return;
    }

    const memories = this.listMemories(rootPath, location);
    const indexPath = this.getIndexPath(rootPath, location);
    this.options.storageLayout.ensureDir(indexPath);
    const header = this.getIndexHeader(location);
    const body = memories
      .filter((memory) => memory.content.trim().length > 0)
      .sort((left, right) => {
        const updated = (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
        return updated === 0 ? left.slug.localeCompare(right.slug) : updated;
      })
      .map(
      (memory) => `- [${memory.title}](${memory.slug}.md) - ${memory.description || memory.type}`
    );
    const content = [header, "", ...body, ""].join("\n").slice(0, MAX_INDEX_CHARS);
    fs.writeFileSync(`${indexPath}.tmp`, content, "utf8");
    fs.renameSync(`${indexPath}.tmp`, indexPath);
    this.recordConsolidationEvent(rootPath, location, {
      action: "rebuild_index",
      memoryCount: memories.length,
      indexPath
    });
  }

  private consolidateProjectManifest(rootPath: string): void {
    this.rewriteProjectManifest(rootPath, {
      action: "rebuild_project_manifest"
    });
  }
}
