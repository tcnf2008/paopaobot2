import { buildTool } from "../buildTool.ts";
import { coerceOptionalInteger, coerceOptionalString, coerceRequiredString, truncatePreview } from "../common.ts";
import type { MemoryLocation, MemoryType } from "../../memory/types.ts";
import { isCoreMemoryLocation } from "../../memory/coreMemory.ts";
import type { MemoryStore } from "../../persistence/MemoryStore.ts";

type MemoryToolScope = "project" | "agent" | "user" | "global";

type MemorySearchInput = {
  query: string;
  limit?: number;
  scope?: MemoryToolScope;
  agent_type?: string;
};

type MemoryReadInput = {
  slug: string;
  scope?: MemoryToolScope;
  agent_type?: string;
};

type MemoryWriteInput = {
  slug: string;
  title: string;
  description?: string;
  content: string;
  type?: MemoryType;
  scope?: MemoryToolScope;
  agent_type?: string;
};

type MemoryConsolidateInput = {
  scope?: MemoryToolScope;
  agent_type?: string;
  force?: boolean;
};

function coerceScope(value: unknown): MemoryToolScope | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (value === "project" || value === "agent" || value === "user" || value === "global") {
    return value;
  }
  throw new Error("scope must be project, agent, user, or global.");
}

function coerceMemoryType(value: unknown): MemoryType | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (value === "project" || value === "user" || value === "feedback" || value === "reference") {
    return value;
  }
  throw new Error("type must be project, user, feedback, or reference.");
}

function resolveLocation(input: { scope?: MemoryToolScope; agent_type?: string }, contextAgentType?: string | null): MemoryLocation {
  const scope = input.scope ?? "project";
  if (scope === "agent") {
    return {
      scope,
      agentType: input.agent_type ?? contextAgentType ?? "default"
    };
  }
  if (scope === "user" || scope === "global") {
    return { scope };
  }
  return { scope: "project" };
}

function requireMemoryStore(context: { memoryStore?: MemoryStore }): MemoryStore {
  if (!context.memoryStore) {
    throw new Error("Memory store is not available in this runtime.");
  }
  return context.memoryStore;
}

const scopeProperty = {
  type: "string" as const,
  enum: ["project", "agent", "user", "global"],
  description:
    "Memory scope. Use project for shared project memory, agent for agent-type memory, user for cross-project user preferences, global for application-level memory."
};

const agentTypeProperty = {
  type: "string" as const,
  description: "Agent type when scope is agent. Defaults to the current agent type."
};

export const MemorySearchTool = buildTool({
  name: "MemorySearch",
  description: `Search durable markdown memories for this workspace.

Usage:
- Use before making assumptions about durable project conventions or user preferences.
- Search is read-only and returns matching memory topic previews.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string", description: "Search query." },
      limit: { type: "integer", minimum: 1, maximum: 10, description: "Maximum result count." },
      scope: scopeProperty,
      agent_type: agentTypeProperty
    },
    required: ["query"]
  },
  maxResultSizeChars: 16_000,
  isReadOnly: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input): MemorySearchInput {
    return {
      query: coerceRequiredString(input.query, "query"),
      limit: coerceOptionalInteger(input.limit, "limit"),
      scope: coerceScope(input.scope),
      agent_type: coerceOptionalString(input.agent_type, "agent_type")
    };
  },
  getInputSummary(input) {
    return input.query;
  },
  getStepTitle() {
    return "Search memory";
  },
  async execute(input, context) {
    const memoryStore = requireMemoryStore(context);
    const location = resolveLocation(input, context.agentType);
    const memories = memoryStore.searchMemories(context.workspaceRoot, input.query, {
      ...location,
      limit: input.limit ?? 5
    });
    const rawOutputText = memories.length === 0
      ? "No matching memories found."
      : memories
        .map((memory) => `# ${memory.title}\nslug: ${memory.slug}\ntype: ${memory.type}\n${memory.description}\n\n${memory.content}`)
        .join("\n\n---\n\n");
    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText, 2000),
      mimeType: "text/markdown",
      artifactKind: "report" as const,
      llmContent: {
        memories: memories.map((memory) => ({
          slug: memory.slug,
          title: memory.title,
          description: memory.description,
          type: memory.type,
          path: memory.filePath,
          content_preview: truncatePreview(memory.content, 1200)
        }))
      }
    };
  }
});

export const MemoryReadTool = buildTool({
  name: "MemoryRead",
  description: "Read a durable memory topic by slug.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      slug: { type: "string", description: "Memory topic slug." },
      scope: scopeProperty,
      agent_type: agentTypeProperty
    },
    required: ["slug"]
  },
  maxResultSizeChars: 16_000,
  isReadOnly: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input): MemoryReadInput {
    return {
      slug: coerceRequiredString(input.slug, "slug"),
      scope: coerceScope(input.scope),
      agent_type: coerceOptionalString(input.agent_type, "agent_type")
    };
  },
  getInputSummary(input) {
    return input.slug;
  },
  getStepTitle(input) {
    return `Read memory ${input.slug}`;
  },
  async execute(input, context) {
    const memoryStore = requireMemoryStore(context);
    const memory = memoryStore.readMemory(context.workspaceRoot, input.slug, resolveLocation(input, context.agentType));
    if (!memory) {
      throw new Error(`Memory not found: ${input.slug}`);
    }
    const rawOutputText = `# ${memory.title}\nslug: ${memory.slug}\ntype: ${memory.type}\n${memory.description}\n\n${memory.content}`;
    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText, 2000),
      mimeType: "text/markdown",
      artifactKind: "report" as const,
      llmContent: {
        slug: memory.slug,
        title: memory.title,
        description: memory.description,
        type: memory.type,
        path: memory.filePath,
        content: memory.content
      }
    };
  }
});

export const MemoryWriteTool = buildTool({
  name: "MemoryWrite",
  description: `Create or update a durable memory topic.

Usage:
- Only save stable cross-session knowledge, user preferences, repeated corrections, or durable project/reference information.
- Do not save secrets, temporary task progress, one-off command output, or facts that are already obvious from source files.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      slug: { type: "string", description: "Short kebab-case memory slug." },
      title: { type: "string", description: "Short memory title." },
      description: { type: "string", description: "One-line hook for MEMORY.md." },
      content: { type: "string", description: "Markdown memory body." },
      type: {
        type: "string",
        enum: ["project", "user", "feedback", "reference"],
        description: "Memory type."
      },
      scope: scopeProperty,
      agent_type: agentTypeProperty
    },
    required: ["slug", "title", "content"]
  },
  maxResultSizeChars: 8_000,
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): MemoryWriteInput {
    return {
      slug: coerceRequiredString(input.slug, "slug"),
      title: coerceRequiredString(input.title, "title"),
      description: coerceOptionalString(input.description, "description"),
      content: coerceRequiredString(input.content, "content"),
      type: coerceMemoryType(input.type),
      scope: coerceScope(input.scope),
      agent_type: coerceOptionalString(input.agent_type, "agent_type")
    };
  },
  getInputSummary(input) {
    return `${input.slug}: ${input.title}`;
  },
  getStepTitle(input) {
    return `Write memory ${input.slug}`;
  },
  async execute(input, context) {
    const memoryStore = requireMemoryStore(context);
    const location = resolveLocation(input, context.agentType);
    if (isCoreMemoryLocation(location)) {
      if (!context.coreMemoryRewritePipeline) {
        throw new Error("Core memory rewrite pipeline is not available in this runtime.");
      }
      const content = await context.coreMemoryRewritePipeline.rewriteFromWriteInput({
        rootPath: context.workspaceRoot,
        location,
        sessionId: context.sessionId ?? null,
        currentAgentType: context.agentType ?? "primary",
        title: input.title,
        description: input.description ?? null,
        content: input.content
      });
      const path = memoryStore.getIndexPath(context.workspaceRoot, location);
      const rawOutputText = `Updated ${location.scope} core memory at ${path}`;
      return {
        rawOutputText,
        preview: rawOutputText,
        mimeType: "text/plain",
        artifactKind: "report" as const,
        llmContent: {
          slug: "core-memory",
          title: input.title,
          path,
          type: location.scope === "user" ? "user" : "project",
          content_preview: truncatePreview(content, 1200)
        }
      };
    }

    const memory = memoryStore.upsertMemory(
      context.workspaceRoot,
      {
        action: "update",
        slug: input.slug,
        title: input.title,
        description: input.description ?? "",
        content: input.content,
        type: input.type ?? "project",
        scope: input.scope,
        agentType: input.agent_type
      },
      location
    );
    if (context.memoryConsolidationPipeline) {
      void context.memoryConsolidationPipeline.consolidateLocation(context.workspaceRoot, location);
    }
    const rawOutputText = memory
      ? `Wrote memory ${memory.slug} at ${memory.filePath}`
      : "No memory was written.";
    return {
      rawOutputText,
      preview: rawOutputText,
      mimeType: "text/plain",
      artifactKind: "report" as const,
      llmContent: memory
        ? {
            slug: memory.slug,
            title: memory.title,
            path: memory.filePath,
            type: memory.type
          }
        : {}
    };
  }
});

export const MemoryConsolidateTool = buildTool({
  name: "MemoryConsolidate",
  description: "Run semantic consolidation for a memory scope, merging, rewriting, or deleting overlapping durable memories when useful.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      scope: scopeProperty,
      agent_type: agentTypeProperty,
      force: {
        type: "boolean",
        description: "Force a semantic consolidation pass even if the normal threshold has not been reached."
      }
    }
  },
  maxResultSizeChars: 8_000,
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): MemoryConsolidateInput {
    return {
      scope: coerceScope(input.scope),
      agent_type: coerceOptionalString(input.agent_type, "agent_type"),
      force: input.force === true
    };
  },
  getInputSummary(input) {
    return `${input.scope ?? "project"}${input.agent_type ? `:${input.agent_type}` : ""}`;
  },
  getStepTitle() {
    return "Consolidate memory";
  },
  async execute(input, context) {
    if (!context.memoryConsolidationPipeline) {
      throw new Error("Memory consolidation pipeline is not available in this runtime.");
    }
    const location = resolveLocation(input, context.agentType);
    const result = await context.memoryConsolidationPipeline.consolidateLocation(
      context.workspaceRoot,
      location,
      { force: input.force === true }
    );
    const rawOutputText = `Memory consolidation ${result.status} for ${location.scope}${location.scope === "agent" ? `:${location.agentType}` : ""}. proposals=${result.proposalCount}`;
    return {
      rawOutputText,
      preview: rawOutputText,
      mimeType: "text/plain",
      artifactKind: "report" as const,
      llmContent: {
        scope: location.scope,
        agent_type: location.agentType ?? null,
        status: result.status,
        proposal_count: result.proposalCount
      }
    };
  }
});
