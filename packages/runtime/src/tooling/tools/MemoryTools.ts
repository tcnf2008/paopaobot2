import { buildTool } from "../buildTool.ts";
import { coerceOptionalInteger, coerceOptionalString, coerceRequiredString, truncatePreview } from "../common.ts";
import type { MemoryLocation, MemoryType } from "../../memory/types.ts";
import type { MemoryStore } from "../../persistence/MemoryStore.ts";

type MemoryToolScope = "project" | "agent" | "global";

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
  if (value === "project" || value === "agent" || value === "global") {
    return value;
  }
  throw new Error("scope must be project, agent, or global.");
}

function coerceMemoryType(value: unknown): MemoryType | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (
    value === "fact" ||
    value === "feedback" ||
    value === "reference" ||
    value === "strategy" ||
    value === "user" ||
    value === "project"
  ) {
    return value;
  }
  throw new Error("type must be fact, feedback, reference, strategy, user, or project.");
}

function resolveLocation(input: { scope?: MemoryToolScope; agent_type?: string }, contextAgentType?: string | null): MemoryLocation {
  const scope = input.scope ?? "project";
  if (scope === "agent") {
    return {
      scope,
      agentType: input.agent_type ?? contextAgentType ?? "default"
    };
  }
  if (scope === "global") {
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
  enum: ["project", "agent", "global"],
  description:
    "Memory 范围。project 表示共享项目记忆，agent 表示 agent 类型记忆，global 表示应用级记忆。"
};

const agentTypeProperty = {
  type: "string" as const,
  description: "当 scope 为 agent 时对应的 Agent 类型。默认使用当前 Agent 类型。"
};

export const MemorySearchTool = buildTool({
  name: "MemorySearch",
  description: `搜索当前 workspace 的持久 markdown memory。

用法：
- 在你对持久的项目约定、agent 策略或全局规则做假设之前，先使用它。
- 这是只读搜索，返回匹配 memory topic 的预览。
- memory 只代表过去保存下来的 durable context，不保证仍然是当前真相；如果命中了具体文件、函数、开关或当前项目状态，后续要再用代码或工具验证。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string", description: "搜索查询词。" },
      limit: { type: "integer", minimum: 1, maximum: 10, description: "最多返回多少条结果。" },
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
    const memories = memoryStore.searchMemories(context.workspaceId ?? context.workspaceRoot, input.query, {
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
  description: "根据 slug 读取一条持久 memory topic。memory 是长期上下文，不是当前状态保证；如果内容依赖当前仓库事实，读取后仍要验证。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      slug: { type: "string", description: "Memory topic 的 slug。" },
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
    const memory = memoryStore.readMemory(context.workspaceId ?? context.workspaceRoot, input.slug, resolveLocation(input, context.agentType));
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
  description: `创建或更新一条持久 memory topic。

用法：
- 仅在用户明确要求记住/更新，或出现高价值、可跨 session 复用的稳定规则、重复纠错、项目约定或持久外部系统指针时调用。
- 不要在普通问答、网页浏览或一次性查询任务中顺手调用 MemoryWrite 记录零散确认信息。
- 不要保存 secret、临时任务进展、一次性命令输出、从源文件里已显而易见的事实，或时效性外部状态（如实时行情、点位、股价、天气、最新新闻、比分、当前外部状态快照）。
- 对 project/workspace memory，优先使用 user、feedback、project、reference 这些 durable 语义；需要记录具体当前状态时，先确认它不是会很快漂移的仓库事实。
- 如果是非用户主动要求的写入且被 durability 校验拒绝，直接跳过即可，不要在给用户的回复里汇报写入失败。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      slug: { type: "string", description: "简短的 kebab-case memory slug。" },
      title: { type: "string", description: "简短的 memory 标题。" },
      description: { type: "string", description: "写入 MEMORY.md 的一句话简介。" },
      content: { type: "string", description: "markdown 格式的 memory 正文。" },
      type: {
        type: "string",
        enum: ["fact", "feedback", "reference", "strategy", "user", "project"],
        description: "Memory 类型。"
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
    const memory = memoryStore.upsertMemory(
      context.workspaceId ?? context.workspaceRoot,
      {
        action: "update",
        slug: input.slug,
        title: input.title,
        description: input.description ?? "",
        content: input.content,
        type: input.type ?? (location.scope === "project" ? "project" : "fact"),
        scope: input.scope,
        agentType: input.agent_type,
        source: "tool"
      },
      location
    );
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
  description: "对某个 memory 范围执行语义 consolidation；在有收益时 merge、rewrite 或 delete 相互重叠的持久 memories。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      scope: scopeProperty,
      agent_type: agentTypeProperty,
      force: {
        type: "boolean",
        description: "即使还没达到通常阈值，也强制执行一次语义 consolidation。"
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
      context.workspaceId ?? context.workspaceRoot,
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
