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
import { assertMemoryDurable } from "../memory/MemoryDurabilityGuard.ts";
import { evaluateMemoryFreshness, isMemoryExpired, normalizeExpiresAt } from "../memory/memoryFreshness.ts";

const INDEX_NAME = "MEMORY.md";
const MEMORY_TYPES = new Set<MemoryType>([
  "user",
  "feedback",
  "lesson",
  "project",
  "reference",
  "fact",
  "strategy"
]);
const MAX_TOPIC_CONTENT_CHARS = 24_000;
const MAX_INDEX_CHARS = 25_000;
const MAX_INDEX_LINES = 200;
const MAX_CORE_CHARS = 2_000;
const MAX_MEMORY_MAP_CHARS = 1_200;
const MAX_PROJECT_INDEX_LINE_CHARS = 150;
const MEMORY_MAP_ITEM_LIMIT = 8;
const CORE_ITEM_LIMIT = 6;
const PROJECT_MEMORY_SCHEMA_VERSION = 2;

type MemoryStoreOptions = {
  nowIso?: () => string;
  storageLayout: StorageLayout;
};

type ProjectMemorySchemaMarker = {
  scope: "project";
  version: number;
  updatedAt: string;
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
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt: string;
  expiresAt?: string | null;
  content: string;
}): string {
  const frontmatter = [
    "---",
    `title: "${input.title.replace(/"/g, "'")}"`,
    `description: "${input.description.replace(/"/g, "'")}"`,
    `type: ${input.type}`,
    `createdAt: ${input.createdAt}`,
    `updatedAt: ${input.updatedAt}`,
    `lastVerifiedAt: ${input.lastVerifiedAt}`
  ];
  const normalizedExpiresAt = normalizeExpiresAt(input.expiresAt);
  if (normalizedExpiresAt) {
    frontmatter.push(`expiresAt: ${normalizedExpiresAt}`);
  }
  frontmatter.push("---", "", input.content.trim(), "");
  return frontmatter.join("\n");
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

function describeLocation(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return `agent:${validateAgentType(location.agentType)}`;
  }
  return location.scope;
}

function getManifestHeader(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return `# Agent Memory: ${validateAgentType(location.agentType)}`;
  }
  if (location.scope === "global") {
    return "# Global Memory";
  }
  return "# Project Memory";
}

function getMemoryUsageHint(memory: MemoryTopic): string {
  if (memory.type === "user") {
    return "Read when adapting collaboration style or explanation depth for this user.";
  }
  if (memory.type === "project") {
    return "Read when making workspace-level decisions that depend on durable project context.";
  }
  if (memory.type === "reference") {
    return "Read when implementing against this reference again.";
  }
  if (memory.type === "feedback") {
    return "Read when avoiding repeated mistakes or applying learned corrections.";
  }
  if (memory.type === "lesson" || memory.type === "strategy") {
    return "Read when applying verified post-task lessons or avoiding known pitfalls; verify if stale.";
  }
  return "Read when touching this convention or stable fact again.";
}

function getDefaultMemoryType(location: MemoryLocation): MemoryType {
  return location.scope === "project" ? "project" : "fact";
}

function inferProjectV2Type(topic: Pick<MemoryTopic, "type" | "title" | "description" | "content">): MemoryType {
  if (
    topic.type === "user" ||
    topic.type === "feedback" ||
    topic.type === "lesson" ||
    topic.type === "project" ||
    topic.type === "reference"
  ) {
    return topic.type;
  }

  if (topic.type === "fact") {
    return "project";
  }

  if (topic.type === "strategy") {
    const text = [topic.title, topic.description, topic.content].join("\n").toLowerCase();
    const feedbackSignals = [
      /\bprefer\b/,
      /\bavoid\b/,
      /\bshould\b/,
      /\bdo not\b/,
      /\bdon't\b/,
      /\balways\b/,
      /\bnever\b/,
      /\bhow to apply\b/,
      /\bwhy:\b/,
      /\bworkflow\b/,
      /\bpolicy\b/,
      /\btesting\b/,
      /用户/,
      /偏好/,
      /避免/,
      /规则/
    ];
    return feedbackSignals.some((pattern) => pattern.test(text)) ? "feedback" : "project";
  }

  return "project";
}

function buildDerivedCoreLines(memories: MemoryTopic[]): string[] {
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
    if (lines.length >= CORE_ITEM_LIMIT) {
      break;
    }
  }

  return lines;
}

function buildMemoryMapLines(memories: MemoryTopic[]): string[] {
  return sortMemoriesForManifest(memories)
    .slice(0, MEMORY_MAP_ITEM_LIMIT)
    .map((memory) => {
      const hook = normalizeInlineText(
        memory.description || getFirstMeaningfulLine(memory.content) || memory.type,
        120
      );
      return `- [${memory.title}](${memory.slug}.md) - ${hook || memory.type}. ${getMemoryUsageHint(memory)}`;
    });
}

function formatShortDate(iso: string | null | undefined): string | null {
  if (!iso) {
    return null;
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  return match ? match[1] : null;
}

function buildProjectIndexLines(memories: MemoryTopic[]): string[] {
  return sortMemoriesForManifest(memories)
    .slice(0, MAX_INDEX_LINES - 4)
    .map((memory) => {
      const hook = normalizeInlineText(
        memory.description || getFirstMeaningfulLine(memory.content) || memory.type,
        90
      );
      const refDate = formatShortDate(memory.lastVerifiedAt ?? memory.updatedAt ?? memory.createdAt);
      const badge = refDate ? `[${memory.type} · ${refDate}]` : `[${memory.type}]`;
      return truncateWithEllipsis(
        `- [${memory.title}](${memory.slug}.md) ${badge} - ${hook || memory.type}`,
        MAX_PROJECT_INDEX_LINE_CHARS
      );
    });
}

function buildManifest(
  existingManifest: string,
  memories: MemoryTopic[],
  location: MemoryLocation,
  input?: { coreBody?: string | null }
): string {
  if (location.scope === "project") {
    return [
      getManifestHeader(location),
      "",
      fitLines(buildProjectIndexLines(memories), MAX_INDEX_CHARS - 32, "- None yet."),
      ""
    ].join("\n").slice(0, MAX_INDEX_CHARS);
  }

  const preservedCore = extractMarkdownSection(existingManifest, "Core");
  const explicitCore = input?.coreBody?.trim() || null;
  const coreLines = explicitCore
    ? explicitCore.split("\n")
    : preservedCore
      ? preservedCore.split("\n")
      : buildDerivedCoreLines(memories);
  const coreBody = fitLines(coreLines, MAX_CORE_CHARS, "- None yet.");
  const memoryMapBody = fitLines(
    buildMemoryMapLines(memories),
    MAX_MEMORY_MAP_CHARS,
    "- None yet."
  );

  return [
    getManifestHeader(location),
    "",
    "## Core",
    coreBody,
    "",
    "## Memory Map",
    memoryMapBody,
    ""
  ].join("\n").slice(0, MAX_INDEX_CHARS);
}

export function tokenizeQueryForSearch(query: string): string[] {
  const normalized = (query ?? "").toLowerCase().trim();
  if (!normalized) {
    return [];
  }

  const tokens = new Set<string>();

  // 1. 英文、数字及代码符号标识符（至少 2 个字符，且必须包含至少一个字母或数字，避免 '---' 或 '...' 误匹配）
  const asciiMatches = normalized.match(/[a-z0-9_./-]*[a-z0-9][a-z0-9_./-]*/gi) ?? [];
  for (const token of asciiMatches) {
    if (token.length >= 2) {
      tokens.add(token.toLowerCase());
    }
  }

  // 2. 利用多语言 Intl.Segmenter 切割中英文词语
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    try {
      const segmenter = new Intl.Segmenter(["zh-CN", "en"], { granularity: "word" });
      for (const segment of segmenter.segment(normalized)) {
        if (segment.isWordLike) {
          const word = segment.segment.trim().toLowerCase();
          const isCjk = /[\u4e00-\u9fff\u3400-\u4dbf]/.test(word);
          // 中文允许单字（如“池”、“库”、“锁”），非 CJK 必须至少 2 个字符，避免单字母如 'a' 产生大面积泛匹配
          if ((word.length >= 2 || isCjk) && !/^[0-9]$/.test(word)) {
            tokens.add(word);
          }
        }
      }
    } catch {
      // 容错降级
    }
  }

  // 3. 中文 CJK 连续块内部切片兜底 (2-gram)，先提取连续汉字块，避免跨标点符号产生虚假组合
  const cjkBlocks = normalized.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/g) ?? [];
  for (const block of cjkBlocks) {
    if (block.length >= 2) {
      for (let i = 0; i < block.length - 1; i += 1) {
        tokens.add(block[i] + block[i + 1]);
      }
    }
  }

  return Array.from(tokens);
}

export function scoreMemory(query: string, topic: MemoryTopic, nowMs = Date.now()): number {
  const tokens = tokenizeQueryForSearch(query);
  if (tokens.length === 0) {
    return 0;
  }

  const freshness = evaluateMemoryFreshness(topic, nowMs);
  if (freshness.isExpired) {
    return 0;
  }

  const topicSlug = (topic.slug ?? "").toLowerCase();
  const topicTitle = (topic.title ?? "").toLowerCase();
  const topicDesc = (topic.description ?? "").toLowerCase();
  const topicContent = (topic.content ?? "").toLowerCase();
  const haystack = `${topicSlug} ${topicTitle} ${topicDesc} ${topicContent}`;

  let score = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) {
      // 标题和 slug 命中赋予更高相关性权重 (+3)，内容匹配赋予基础分 (+1)
      const inTitleOrSlug = topicTitle.includes(token) || topicSlug.includes(token);
      score += inTitleOrSlug ? 3 : 1;
    }
  }

  // 整体短语包含加权：若 haystack 直接包含整段 query，给予额外匹配加分
  const trimmedQuery = query.trim().toLowerCase();
  if (trimmedQuery.length >= 2 && haystack.includes(trimmedQuery)) {
    score += 5;
  }

  if (score <= 0) {
    return 0;
  }

  // 命中基础上的时效性加分 (Recency Boost)：在相关的前提下，近期验证/更新的记忆赋予轻量优先权
  if (freshness.ageDays !== null && freshness.ageDays <= 30) {
    score += Math.max(0.1, Number(((30 - freshness.ageDays) / 60).toFixed(2)));
  }

  // 类型化时间衰减：陈旧的 lesson / project 记忆在召回排序中温和降权
  return Number((score * freshness.decayFactor).toFixed(4));
}

export class MemoryStore {
  constructor(private readonly options: MemoryStoreOptions) {}

  // readIndex (3 scopes/turn in getDurableMemoryManifestNotes) and listMemories
  // (3 scopes/turn in getRelevantDurableMemories, plus readMemory/searchMemories)
  // each did readdirSync + readFileSync of every .md topic and the index on
  // every call. Cache both per (rootPath, location), validated by file mtime:
  // memory topic/index files are also written directly by the memory-extractor
  // agent via Write/Edit (not only through MemoryStore methods), so a plain
  // in-memory cache would go stale. On each read we stat the index file (cheap)
  // or the topic dir entries and only re-read+parse when an mtime changed.
  private readonly topicCache = new Map<string, MemoryTopic[]>();
  private readonly topicCacheSig = new Map<string, string>();
  private readonly indexCache = new Map<string, string | null>();
  private readonly indexCacheMtime = new Map<string, number>();

  private getNowIso(): string {
    return this.options.nowIso?.() ?? new Date().toISOString();
  }

  getNowMs(): number {
    const parsed = Date.parse(this.getNowIso());
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  private invalidateLocationCache(rootPath: string, location: MemoryLocation): void {
    const key = this.memoryLocationKey(rootPath, location);
    this.topicCache.delete(key);
    this.topicCacheSig.delete(key);
    this.indexCache.delete(key);
    this.indexCacheMtime.delete(key);
  }

  private memoryLocationKey(rootPath: string, location: MemoryLocation): string {
    return `${rootPath}::${location.scope}::${location.agentType ?? ""}`;
  }

  // Signature of the topic files in a dir: sorted "name:mtimeMs" for each .md
  // topic (excluding the index). Changes when a topic is added, removed, or
  // edited in place (mtime bump), which is exactly when the cache must refresh.
  private readTopicDirSignature(dir: string): string {
    if (!fs.existsSync(dir)) {
      return "";
    }
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== INDEX_NAME)
      .map((entry) => {
        const stat = fs.statSync(path.join(dir, entry.name), { throwIfNoEntry: false });
        return `${entry.name}:${stat?.mtimeMs ?? -1}:${stat?.size ?? -1}`;
      })
      .sort()
      .join("|");
  }

  private getDir(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    if (location.scope === "agent") {
      return this.options.storageLayout.getAgentMemoryDir(rootPath, validateAgentType(location.agentType));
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
    if (location.scope === "global") {
      return this.options.storageLayout.getGlobalMemoryIndexPath();
    }
    return this.options.storageLayout.getMemoryIndexPath(rootPath);
  }

  getProjectSchemaPath(rootPath: string): string {
    return this.options.storageLayout.getProjectMemorySchemaPath(rootPath);
  }

  private getTopicPath(
    rootPath: string,
    slug: string,
    location: MemoryLocation = { scope: "project" }
  ): string {
    if (location.scope === "agent") {
      return this.options.storageLayout.getAgentMemoryTopicPath(rootPath, validateAgentType(location.agentType), slug);
    }
    if (location.scope === "global") {
      return this.options.storageLayout.getGlobalMemoryTopicPath(slug);
    }
    return this.options.storageLayout.getMemoryTopicPath(rootPath, slug);
  }

  private getTrashDir(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    return path.join(this.getDir(rootPath, location), ".trash");
  }

  getConsolidationLogPath(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    return path.join(this.getDir(rootPath, location), "CONSOLIDATION_LOG.jsonl");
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
        createdAt: this.getNowIso()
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
      createdAt?: string | null;
      lastVerifiedAt?: string | null;
      expiresAt?: string | null;
      source: "tool" | "extract" | "consolidate" | "dream";
    }
  ): MemoryTopic {
    assertMemoryDurable({
      location,
      type: input.type,
      title: input.title,
      description: input.description,
      content: input.content,
      source: input.source
    });
    const nowIso = this.getNowIso();
    const createdAt = input.createdAt || nowIso;
    const lastVerifiedAt = input.lastVerifiedAt || nowIso;
    const filePath = this.getTopicPath(rootPath, input.slug, location);
    this.options.storageLayout.ensureDir(filePath);
    fs.writeFileSync(
      `${filePath}.tmp`,
      buildTopicFile({
        title: input.title,
        description: input.description,
        type: input.type,
        createdAt,
        updatedAt: nowIso,
        lastVerifiedAt,
        expiresAt: input.expiresAt,
        content: input.content.slice(0, MAX_TOPIC_CONTENT_CHARS)
      }),
      "utf8"
    );
    fs.renameSync(`${filePath}.tmp`, filePath);
    this.invalidateLocationCache(rootPath, location);
    return this.readMemory(rootPath, input.slug, location)!;
  }

  private readTopicFile(filePath: string, location: MemoryLocation): MemoryTopic {
    const { metadata, content } = parseFrontmatter(fs.readFileSync(filePath, "utf8"));
    const slug = path.basename(filePath, ".md");
    const type = MEMORY_TYPES.has(metadata.type as MemoryType)
      ? (metadata.type as MemoryType)
      : getDefaultMemoryType(location);
    const updatedAt = metadata.updatedAt || null;
    const createdAt = metadata.createdAt || updatedAt;
    const lastVerifiedAt = metadata.lastVerifiedAt || updatedAt;
    const expiresAt = normalizeExpiresAt(metadata.expiresAt);
    return {
      slug,
      title: metadata.title || slug,
      description: metadata.description || "",
      type,
      content,
      filePath,
      createdAt,
      updatedAt,
      lastVerifiedAt,
      expiresAt,
      scope: location.scope,
      agentType: location.scope === "agent" ? validateAgentType(location.agentType) : null
    };
  }

  private readProjectSchemaMarker(rootPath: string): ProjectMemorySchemaMarker | null {
    const schemaPath = this.getProjectSchemaPath(rootPath);
    if (!fs.existsSync(schemaPath)) {
      return null;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as Partial<ProjectMemorySchemaMarker>;
      if (parsed.scope !== "project" || typeof parsed.version !== "number") {
        return null;
      }
      return {
        scope: "project",
        version: parsed.version,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : this.getNowIso()
      };
    } catch {
      return null;
    }
  }

  private writeProjectSchemaMarker(rootPath: string, version = PROJECT_MEMORY_SCHEMA_VERSION): void {
    const schemaPath = this.getProjectSchemaPath(rootPath);
    this.options.storageLayout.ensureDir(schemaPath);
    const marker: ProjectMemorySchemaMarker = {
      scope: "project",
      version,
      updatedAt: this.getNowIso()
    };
    fs.writeFileSync(`${schemaPath}.tmp`, `${JSON.stringify(marker, null, 2)}\n`, "utf8");
    fs.renameSync(`${schemaPath}.tmp`, schemaPath);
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
    const basePrefix = `${this.getNowIso().replace(/[:.]/g, "-")}-${memory.slug}`;
    let trashPath = path.join(trashDir, `${basePrefix}.md`);
    let suffix = 1;
    while (fs.existsSync(trashPath)) {
      trashPath = path.join(trashDir, `${basePrefix}-${suffix}.md`);
      suffix += 1;
    }
    fs.renameSync(memory.filePath, trashPath);
    this.invalidateLocationCache(rootPath, location);
    return trashPath;
  }

  ensureIndex(rootPath: string, location: MemoryLocation = { scope: "project" }): void {
    const indexPath = this.getIndexPath(rootPath, location);
    if (fs.existsSync(indexPath)) {
      return;
    }
    this.options.storageLayout.ensureDir(indexPath);
    const initialContent = buildManifest("", [], location);
    fs.writeFileSync(indexPath, initialContent, "utf8");
    this.invalidateLocationCache(rootPath, location);
  }

  migrateProjectMemoryToV2(rootPath: string): {
    migrated: boolean;
    migratedTopicCount: number;
    schemaVersion: number;
  } {
    const location: MemoryLocation = { scope: "project" };
    const existingMarker = this.readProjectSchemaMarker(rootPath);
    if (existingMarker?.version === PROJECT_MEMORY_SCHEMA_VERSION) {
      return {
        migrated: false,
        migratedTopicCount: 0,
        schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION
      };
    }
    const projectDir = this.getDir(rootPath, location);
    if (!fs.existsSync(projectDir)) {
      this.writeProjectSchemaMarker(rootPath);
      return {
        migrated: existingMarker?.version !== PROJECT_MEMORY_SCHEMA_VERSION,
        migratedTopicCount: 0,
        schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION
      };
    }

    const memories = this.listMemories(rootPath, location);
    let migratedTopicCount = 0;

    for (const memory of memories) {
      const nextType = inferProjectV2Type(memory);
      if (memory.type === nextType) {
        continue;
      }

      const updatedAt = this.getNowIso();
      fs.writeFileSync(
        `${memory.filePath}.tmp`,
        buildTopicFile({
          title: memory.title,
          description: memory.description,
          type: nextType,
          createdAt: memory.createdAt ?? memory.updatedAt ?? updatedAt,
          updatedAt,
          lastVerifiedAt: memory.lastVerifiedAt ?? memory.updatedAt ?? updatedAt,
          expiresAt: memory.expiresAt,
          content: memory.content.slice(0, MAX_TOPIC_CONTENT_CHARS)
        }),
        "utf8"
      );
      fs.renameSync(`${memory.filePath}.tmp`, memory.filePath);
      this.invalidateLocationCache(rootPath, location);
      migratedTopicCount += 1;
      this.recordConsolidationEvent(rootPath, location, {
        action: "workspace_memory_v2_topic_migrated",
        slug: memory.slug,
        previousType: memory.type,
        nextType
      });
    }

    this.rewriteManifest(rootPath, location, {
      action: "workspace_memory_v2_manifest_rebuilt"
    });
    this.writeProjectSchemaMarker(rootPath);
    this.recordConsolidationEvent(rootPath, location, {
      action: "workspace_memory_v2_migration_completed",
      migratedTopicCount,
      schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION
    });

    return {
      migrated: existingMarker?.version !== PROJECT_MEMORY_SCHEMA_VERSION || migratedTopicCount > 0,
      migratedTopicCount,
      schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION
    };
  }

  readIndex(rootPath: string, location: MemoryLocation = { scope: "project" }): string | null {
    const key = this.memoryLocationKey(rootPath, location);
    const indexPath = this.getIndexPath(rootPath, location);
    const stat = fs.statSync(indexPath, { throwIfNoEntry: false });
    const mtime = stat?.mtimeMs ?? -1;
    if (this.indexCacheMtime.get(key) === mtime) {
      return this.indexCache.get(key) ?? null;
    }

    const raw = stat ? fs.readFileSync(indexPath, "utf8").trim() : "";
    const content = raw || null;
    this.indexCacheMtime.set(key, mtime);
    this.indexCache.set(key, content);
    return content;
  }

  rewriteManifest(
    rootPath: string,
    location: MemoryLocation,
    input?: { coreBody?: string | null; action?: string }
  ): string {
    const memories = this.listMemories(rootPath, location);
    const indexPath = this.getIndexPath(rootPath, location);
    const existingManifest = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8") : "";
    const content = buildManifest(existingManifest, memories, location, {
      coreBody: input?.coreBody ?? null
    });
    this.options.storageLayout.ensureDir(indexPath);
    fs.writeFileSync(`${indexPath}.tmp`, content, "utf8");
    fs.renameSync(`${indexPath}.tmp`, indexPath);
    this.invalidateLocationCache(rootPath, location);
    this.recordConsolidationEvent(rootPath, location, {
      action: input?.action ?? "rebuild_manifest",
      memoryCount: memories.length,
      indexPath
    });
    return content;
  }

  /**
   * 返回指定作用域下所有记忆 topic 文件的轻量签名（文件名 + mtimeMs + size），
   * 用于上层 Prompt 缓存判断记忆正文是否发生过变更，而无需读取文件内容。
   */
  getTopicsSignature(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    return this.readTopicDirSignature(this.getDir(rootPath, location));
  }

  listMemories(rootPath: string, location: MemoryLocation = { scope: "project" }): MemoryTopic[] {
    const key = this.memoryLocationKey(rootPath, location);
    const dir = this.getDir(rootPath, location);
    const signature = this.readTopicDirSignature(dir);
    if (this.topicCacheSig.get(key) === signature) {
      return this.topicCache.get(key) ?? [];
    }

    const topics = signature ? this.listTopicFilesFromDir(dir, location) : [];
    this.topicCacheSig.set(key, signature);
    this.topicCache.set(key, topics);
    return topics;
  }

  readMemory(
    rootPath: string,
    slug: string,
    location: MemoryLocation = { scope: "project" }
  ): MemoryTopic | null {
    const normalizedSlug = normalizeSlug(slug);
    if (!normalizedSlug) {
      return null;
    }
    return this.listMemories(rootPath, location).find((memory) => memory.slug === normalizedSlug) ?? null;
  }

  searchMemories(
    rootPath: string,
    query: string,
    input: MemoryLocation & { limit?: number; nowMs?: number } = { scope: "project" }
  ): MemoryTopic[] {
    const limit = input.limit ?? 5;
    const nowMs = input.nowMs ?? Date.parse(this.getNowIso());
    return this.listMemories(rootPath, input)
      .map((topic) => ({ topic, score: scoreMemory(query, topic, Number.isFinite(nowMs) ? nowMs : Date.now()) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || left.topic.slug.localeCompare(right.topic.slug))
      .slice(0, limit)
      .map((entry) => entry.topic);
  }

  deleteMemory(
    rootPath: string,
    slug: string,
    location: MemoryLocation = { scope: "project" },
    reason?: string
  ): { slug: string; trashPath: string } | null {
    const normalizedSlug = normalizeSlug(slug);
    if (!normalizedSlug) {
      return null;
    }
    const trashPath = this.moveMemoryToTrash(rootPath, normalizedSlug, location);
    if (!trashPath) {
      return null;
    }
    this.recordConsolidationEvent(rootPath, location, {
      action: "tool_delete",
      slug: normalizedSlug,
      trashPath,
      reason: reason ?? null,
      source: "tool"
    });
    this.consolidateIndex(rootPath, location);
    return { slug: normalizedSlug, trashPath };
  }

  pruneExpiredMemories(
    rootPath: string,
    location: MemoryLocation = { scope: "project" },
    source: "dream" | "consolidate" = "dream"
  ): string[] {
    const effectiveNowMs = this.getNowMs();
    const expiredTopics = this.listMemories(rootPath, location)
      .filter((topic) => isMemoryExpired(topic.expiresAt, effectiveNowMs));
    if (expiredTopics.length === 0) {
      return [];
    }

    const prunedSlugs: string[] = [];
    for (const topic of expiredTopics) {
      const trashPath = this.moveMemoryToTrash(rootPath, topic.slug, location);
      if (trashPath) {
        prunedSlugs.push(topic.slug);
        this.recordConsolidationEvent(rootPath, location, {
          action: "expired_prune",
          slug: topic.slug,
          expiresAt: topic.expiresAt,
          trashPath,
          source
        });
      }
    }

    if (prunedSlugs.length > 0) {
      this.consolidateIndex(rootPath, location);
    }
    return prunedSlugs;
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

    const location: MemoryLocation = {
      scope: proposal.scope ?? defaultLocation.scope,
      agentType: proposal.agentType ?? defaultLocation.agentType
    };
    const slug = normalizeSlug(proposal.slug || proposal.title);
    if (!slug) {
      throw new Error("Memory slug is required.");
    }

    const existing = this.readMemory(rootPath, slug, location);
    const written = this.writeMemoryFile(rootPath, location, {
      slug,
      title: proposal.title.trim() || existing?.title || slug,
      description: proposal.description.trim() || existing?.description || "",
      type: proposal.type,
      content: proposal.content.trim(),
      createdAt: existing?.createdAt ?? existing?.updatedAt ?? null,
      lastVerifiedAt: proposal.lastVerifiedAt ?? null,
      expiresAt: proposal.expiresAt !== undefined ? proposal.expiresAt : existing?.expiresAt ?? null,
      source: proposal.source ?? "tool"
    });
    this.recordConsolidationEvent(rootPath, location, {
      action: proposal.action,
      slug,
      title: written.title,
      reason: proposal.reason ?? null,
      source: proposal.source ?? "tool"
    });
    this.consolidateIndex(rootPath, location);
    return written;
  }

  applyProposals(
    rootPath: string,
    proposals: MemoryProposal[],
    location: MemoryLocation = { scope: "project" }
  ): MemoryTopic[] {
    const written: MemoryTopic[] = [];
    for (const proposal of proposals) {
      try {
        const result = this.upsertMemory(rootPath, {
          ...proposal,
          source: proposal.source ?? "extract"
        }, location);
        if (result) {
          written.push(result);
        }
      } catch (error) {
        this.recordConsolidationEvent(rootPath, location, {
          action: "proposal_rejected",
          slug: proposal.slug,
          title: proposal.title,
          reason: error instanceof Error ? error.message : "unknown error",
          source: proposal.source ?? "extract"
        });
      }
    }
    return written;
  }

  applyConsolidationProposals(
    rootPath: string,
    proposals: MemoryConsolidationProposal[],
    location: MemoryLocation = { scope: "project" },
    input?: { source?: "consolidate" | "dream" }
  ): void {
    const source = input?.source ?? "consolidate";
    for (const proposal of proposals) {
      if (proposal.action === "keep") {
        this.recordConsolidationEvent(rootPath, location, {
          action: "semantic_keep",
          slug: proposal.slug,
          reason: proposal.reason ?? null,
          source
        });
        continue;
      }

      if (proposal.action === "delete") {
        const trashPath = this.moveMemoryToTrash(rootPath, proposal.slug, location);
        this.recordConsolidationEvent(rootPath, location, {
          action: "semantic_delete",
          slug: proposal.slug,
          trashPath,
          reason: proposal.reason ?? null,
          source
        });
        continue;
      }

      if (proposal.action === "rewrite") {
        const existing = this.readMemory(rootPath, proposal.slug, location);
        const rewritten = this.writeMemoryFile(rootPath, location, {
          slug: normalizeSlug(proposal.slug),
          title: proposal.title.trim() || existing?.title || proposal.slug,
          description: proposal.description.trim() || existing?.description || "",
          type: proposal.type ?? existing?.type ?? getDefaultMemoryType(location),
          content: proposal.content.trim(),
          createdAt: existing?.createdAt ?? existing?.updatedAt ?? null,
          // 离线整理不等于重新核实现实状态，必须保留原有的 lastVerifiedAt 防止绕过鲜度衰减
          lastVerifiedAt: existing?.lastVerifiedAt ?? existing?.updatedAt ?? null,
          expiresAt: existing?.expiresAt ?? null,
          source
        });
        this.recordConsolidationEvent(rootPath, location, {
          action: "semantic_rewrite",
          slug: rewritten.slug,
          title: rewritten.title,
          reason: proposal.reason ?? null,
          source
        });
        continue;
      }

      const normalizedTargetSlug = normalizeSlug(proposal.targetSlug || proposal.title);
      const targetExisting = this.readMemory(rootPath, normalizedTargetSlug, location);
      const sourceTopics = proposal.sourceSlugs
        .map((slug) => this.readMemory(rootPath, slug, location))
        .filter((memory): memory is MemoryTopic => Boolean(memory));
      const allMergeCandidates = [
        ...(targetExisting ? [targetExisting] : []),
        ...sourceTopics
      ];
      const earliestCreatedAt = allMergeCandidates
        .map((topic) => topic.createdAt ?? topic.updatedAt)
        .filter((value): value is string => Boolean(value))
        .sort()[0] ?? null;
      const latestVerifiedAt = allMergeCandidates
        .map((topic) => topic.lastVerifiedAt ?? topic.updatedAt)
        .filter((value): value is string => Boolean(value))
        .sort()
        .at(-1) ?? null;
      const earliestExpiresAt = allMergeCandidates
        .map((topic) => topic.expiresAt)
        .filter((value): value is string => Boolean(value))
        .sort()[0] ?? null;
      const inferredType = proposal.type
        ?? targetExisting?.type
        ?? sourceTopics[0]?.type
        ?? getDefaultMemoryType(location);
      const merged = this.writeMemoryFile(rootPath, location, {
        slug: normalizedTargetSlug,
        title: proposal.title.trim() || targetExisting?.title || normalizedTargetSlug,
        description: proposal.description.trim() || targetExisting?.description || "",
        type: inferredType,
        content: proposal.content.trim(),
        createdAt: earliestCreatedAt,
        lastVerifiedAt: latestVerifiedAt,
        expiresAt: earliestExpiresAt,
        source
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
        reason: proposal.reason ?? null,
        source
      });
    }

    this.consolidateIndex(rootPath, location);
  }

  consolidateIndex(rootPath: string, location: MemoryLocation = { scope: "project" }): void {
    this.rewriteManifest(rootPath, location, {
      action: location.scope === "project" ? "rebuild_project_manifest" : `rebuild_${describeLocation(location)}_manifest`
    });
  }
}
