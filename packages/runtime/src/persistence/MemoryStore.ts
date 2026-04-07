import fs from "node:fs";
import path from "node:path";
import { StorageLayout } from "./storageLayout.ts";
import type { MemoryLocation, MemoryProposal, MemoryTopic, MemoryType } from "../memory/types.ts";

const INDEX_NAME = "MEMORY.md";
const MEMORY_TYPES = new Set<MemoryType>(["project", "user", "feedback", "reference"]);
const MAX_TOPIC_CONTENT_CHARS = 24_000;
const MAX_INDEX_CHARS = 25_000;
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

export class MemoryStore {
  constructor(private readonly options: MemoryStoreOptions) {}

  private getDir(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    return location.scope === "agent"
      ? this.options.storageLayout.getAgentMemoryDir(rootPath, validateAgentType(location.agentType))
      : this.options.storageLayout.getMemoryDir(rootPath);
  }

  private getIndexPath(rootPath: string, location: MemoryLocation = { scope: "project" }): string {
    return location.scope === "agent"
      ? this.options.storageLayout.getAgentMemoryIndexPath(rootPath, validateAgentType(location.agentType))
      : this.options.storageLayout.getMemoryIndexPath(rootPath);
  }

  private getTopicPath(
    rootPath: string,
    slug: string,
    location: MemoryLocation = { scope: "project" }
  ): string {
    return location.scope === "agent"
      ? this.options.storageLayout.getAgentMemoryTopicPath(rootPath, validateAgentType(location.agentType), slug)
      : this.options.storageLayout.getMemoryTopicPath(rootPath, slug);
  }

  ensureIndex(rootPath: string, location: MemoryLocation = { scope: "project" }): void {
    const indexPath = this.getIndexPath(rootPath, location);
    if (fs.existsSync(indexPath)) {
      return;
    }
    this.options.storageLayout.ensureDir(indexPath);
    fs.writeFileSync(indexPath, "# Memory Index\n\n", "utf8");
  }

  listMemories(rootPath: string, location: MemoryLocation = { scope: "project" }): MemoryTopic[] {
    const dir = this.getDir(rootPath, location);
    if (!fs.existsSync(dir)) {
      return [];
    }

    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== INDEX_NAME)
      .map((entry) => {
        const filePath = path.join(dir, entry.name);
        const { metadata, content } = parseFrontmatter(fs.readFileSync(filePath, "utf8"));
        const slug = entry.name.replace(/\.md$/, "");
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
      })
      .sort((left, right) => left.slug.localeCompare(right.slug));
  }

  readMemory(
    rootPath: string,
    slug: string,
    location: MemoryLocation = { scope: "project" }
  ): MemoryTopic | null {
    const normalizedSlug = normalizeSlug(slug);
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

  consolidateIndex(rootPath: string, location: MemoryLocation = { scope: "project" }): void {
    const memories = this.listMemories(rootPath, location);
    const indexPath = this.getIndexPath(rootPath, location);
    this.options.storageLayout.ensureDir(indexPath);
    const header = location.scope === "agent"
      ? `# Agent Memory Index: ${validateAgentType(location.agentType)}`
      : "# Memory Index";
    const body = memories.map(
      (memory) => `- [${memory.title}](${memory.slug}.md) - ${memory.description || memory.type}`
    );
    const content = [header, "", ...body, ""].join("\n").slice(0, MAX_INDEX_CHARS);
    fs.writeFileSync(`${indexPath}.tmp`, content, "utf8");
    fs.renameSync(`${indexPath}.tmp`, indexPath);
  }
}
