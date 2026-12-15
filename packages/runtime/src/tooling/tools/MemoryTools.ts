import { buildTool } from "../buildTool.ts";
import { coerceOptionalInteger, coerceOptionalString, coerceRequiredString, truncatePreview } from "../common.ts";
import { evaluateMemoryFreshness, normalizeExpiresAt } from "../../memory/memoryFreshness.ts";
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
  expires_at?: string | null;
};

type MemoryDeleteInput = {
  slug: string;
  scope?: MemoryToolScope;
  agent_type?: string;
  reason?: string;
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
    value === "user" ||
    value === "feedback" ||
    value === "lesson" ||
    value === "project" ||
    value === "reference" ||
    value === "fact" ||
    value === "strategy"
  ) {
    return value;
  }
  throw new Error("type must be user, feedback, lesson, project, reference, fact, or strategy.");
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

function formatFreshnessHeader(
  topic: {
    type: MemoryType;
    createdAt: string | null;
    updatedAt: string | null;
    lastVerifiedAt: string | null;
    expiresAt: string | null;
  },
  nowMs?: number
): {
  lines: string[];
  age: string | null;
  isStale: boolean;
  isExpired: boolean;
  warning: string;
} {
  const freshness = evaluateMemoryFreshness(topic, nowMs);
  const lines: string[] = [];
  if (freshness.ageLabel) {
    lines.push(`last_verified: ${freshness.referenceTimestamp} (${freshness.ageLabel})`);
  }
  if (freshness.expiresAt) {
    lines.push(`expires_at: ${freshness.expiresAt}`);
  }
  if (freshness.warningText) {
    lines.push(`freshness_warning: ${freshness.warningText}`);
  }
  return {
    lines,
    age: freshness.ageLabel,
    isStale: freshness.isStale,
    isExpired: freshness.isExpired,
    warning: freshness.warningText
  };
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
- 在你对持久的项目约定、用户偏好、过往经验教训或全局规则做假设之前，先使用它。
- 这是只读搜索，返回匹配 memory topic 的预览及鲜度（年龄/过期提示）。
- memory 只代表过去保存下来的 durable context，不保证仍然是当前真相；若返回 freshness_warning 或涉及具体代码/环境状态，请先核实当前状态再依赖。`,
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
    const nowMs = memoryStore.getNowMs();
    const memories = memoryStore.searchMemories(context.workspaceId ?? context.workspaceRoot, input.query, {
      ...location,
      limit: input.limit ?? 5,
      nowMs
    });
    const evaluated = memories.map((memory) => ({
      memory,
      freshness: formatFreshnessHeader(memory, nowMs)
    }));
    const rawOutputText = evaluated.length === 0
      ? "No matching memories found."
      : evaluated
        .map(({ memory, freshness }) => [
          `# ${memory.title}`,
          `slug: ${memory.slug}`,
          `type: ${memory.type}`,
          ...freshness.lines,
          memory.description,
          "",
          memory.content
        ].filter((line, index) => index === 0 || line !== "").join("\n"))
        .join("\n\n---\n\n");
    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText, 2000),
      mimeType: "text/markdown",
      artifactKind: "report" as const,
      llmContent: {
        memories: evaluated.map(({ memory, freshness }) => ({
          slug: memory.slug,
          title: memory.title,
          description: memory.description,
          type: memory.type,
          path: memory.filePath,
          last_verified_at: memory.lastVerifiedAt ?? memory.updatedAt,
          age: freshness.age,
          is_stale: freshness.isStale,
          expires_at: memory.expiresAt,
          freshness_warning: freshness.warning || undefined,
          content_preview: truncatePreview(memory.content, 1200)
        }))
      }
    };
  }
});

export const MemoryReadTool = buildTool({
  name: "MemoryRead",
  description:
    "根据 slug 读取一条持久 memory topic，同时返回其最近验证时间与鲜度提示。如果内容已过时或依赖当前仓库事实，读取后请先核实，必要时用 MemoryWrite 修正或 MemoryDelete 删除。",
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
    const freshness = formatFreshnessHeader(memory, memoryStore.getNowMs());
    const rawOutputText = [
      `# ${memory.title}`,
      `slug: ${memory.slug}`,
      `type: ${memory.type}`,
      ...freshness.lines,
      memory.description,
      "",
      memory.content
    ].filter((line, index) => index === 0 || line !== "").join("\n");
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
        created_at: memory.createdAt,
        updated_at: memory.updatedAt,
        last_verified_at: memory.lastVerifiedAt ?? memory.updatedAt,
        age: freshness.age,
        is_stale: freshness.isStale,
        is_expired: freshness.isExpired,
        expires_at: memory.expiresAt,
        freshness_warning: freshness.warning || undefined,
        content: memory.content
      }
    };
  }
});

export const MemoryWriteTool = buildTool({
  name: "MemoryWrite",
  description: `在当前会话中创建或更新一条持久 memory topic（自动维护 createdAt/updatedAt/lastVerifiedAt 与 MEMORY.md 索引）。

适用场景：
1. 实时捕获：用户明确要求记住/更新，或表达了长期偏好（user）、纠正/确认了工作方式（feedback）、说明了非显性项目约束（project）或外部系统指针（reference）。
2. 任务验收后复盘：完成非平凡任务并通过验证/验收后，沉淀可跨会话复用的非显而易见经验或踩坑教训（lesson）。
3. 鲜度自愈：核实旧记忆后仍然有效时，重新写入以刷新 lastVerifiedAt；发现内容漂移时原地修正。

禁止写入：
- 普通一次性查询、未验收的临时猜测/workaround、临时任务进展、原始命令输出、代码里一眼可见的事实、密钥或实时外部数值（股价/天气/新闻）。
- 优先更新已有相关 slug，避免制造重复碎片文件。
- 非用户主动要求的静默写入若被 durability 校验拒绝，直接跳过即可，不要在给用户的回复里汇报写入失败。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      slug: { type: "string", description: "简短的 kebab-case memory slug，优先复用已有 topic slug。" },
      title: { type: "string", description: "简短的 memory 标题。" },
      description: { type: "string", description: "写入 MEMORY.md 的一句话简介。" },
      content: { type: "string", description: "markdown 格式的 memory 正文。" },
      type: {
        type: "string",
        enum: ["user", "feedback", "lesson", "project", "reference", "fact", "strategy"],
        description: "Memory 类型：user（用户偏好/背景）、feedback（纠错与工作规则）、lesson（任务验收后的经验教训）、project（项目约束/决策）、reference（外部系统指针）。"
      },
      scope: scopeProperty,
      agent_type: agentTypeProperty,
      expires_at: {
        type: "string",
        description: "可选的有效期截止日期（YYYY-MM-DD 或 ISO 字符串），适用于有明确截止时间的 project 约束。"
      }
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
    let expiresAt: string | null | undefined;
    if (input.expires_at === null || input.expires_at === "") {
      // 显式传空字符串或 null 表示清除已有过期时间
      expiresAt = null;
    } else if (input.expires_at !== undefined) {
      const expiresAtRaw = coerceRequiredString(input.expires_at, "expires_at");
      const normalized = normalizeExpiresAt(expiresAtRaw);
      if (!normalized) {
        throw new Error("expires_at must be a valid YYYY-MM-DD date or ISO timestamp.");
      }
      expiresAt = normalized;
    }
    return {
      slug: coerceRequiredString(input.slug, "slug"),
      title: coerceRequiredString(input.title, "title"),
      description: coerceOptionalString(input.description, "description"),
      content: coerceRequiredString(input.content, "content"),
      type: coerceMemoryType(input.type),
      scope: coerceScope(input.scope),
      agent_type: coerceOptionalString(input.agent_type, "agent_type"),
      expires_at: expiresAt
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
        type: input.type ?? (location.scope === "project" ? "project" : "lesson"),
        scope: input.scope,
        agentType: input.agent_type,
        expiresAt: input.expires_at !== undefined ? input.expires_at : undefined,
        source: "tool"
      },
      location
    );
    const rawOutputText = memory
      ? `Wrote memory ${memory.slug} (${memory.type}) at ${memory.filePath}`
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
            type: memory.type,
            created_at: memory.createdAt,
            updated_at: memory.updatedAt,
            last_verified_at: memory.lastVerifiedAt,
            expires_at: memory.expiresAt
          }
        : {}
    };
  }
});

export const MemoryDeleteTool = buildTool({
  name: "MemoryDelete",
  description: `软删除一条持久 memory topic（移入 .trash/ 并同步更新 MEMORY.md 索引）。

适用场景：
- 用户明确要求忘记/删除某条偏好、规则或记忆。
- 核实后确认某条旧记忆（如过期的 project 约束或已失效的 lesson）不再正确且无需保留。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      slug: { type: "string", description: "要删除的 memory topic slug。" },
      scope: scopeProperty,
      agent_type: agentTypeProperty,
      reason: { type: "string", description: "简短说明删除原因（如用户要求忘记 / 经验已过时）。" }
    },
    required: ["slug"]
  },
  maxResultSizeChars: 4_000,
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): MemoryDeleteInput {
    return {
      slug: coerceRequiredString(input.slug, "slug"),
      scope: coerceScope(input.scope),
      agent_type: coerceOptionalString(input.agent_type, "agent_type"),
      reason: coerceOptionalString(input.reason, "reason")
    };
  },
  getInputSummary(input) {
    return input.slug;
  },
  getStepTitle(input) {
    return `Delete memory ${input.slug}`;
  },
  async execute(input, context) {
    const memoryStore = requireMemoryStore(context);
    const location = resolveLocation(input, context.agentType);
    const result = memoryStore.deleteMemory(
      context.workspaceId ?? context.workspaceRoot,
      input.slug,
      location,
      input.reason
    );
    if (!result) {
      return {
        rawOutputText: `Memory not found: ${input.slug}`,
        preview: `Memory not found: ${input.slug}`,
        mimeType: "text/plain",
        artifactKind: "report" as const,
        llmContent: {
          deleted: false,
          slug: input.slug
        }
      };
    }
    const rawOutputText = `Deleted memory ${result.slug} (moved to ${result.trashPath})`;
    return {
      rawOutputText,
      preview: rawOutputText,
      mimeType: "text/plain",
      artifactKind: "report" as const,
      llmContent: {
        deleted: true,
        slug: result.slug,
        trash_path: result.trashPath
      }
    };
  }
});

export const MemoryConsolidateTool = buildTool({
  name: "MemoryConsolidate",
  description: "对某个 memory 范围执行语义 consolidation；清理过期项并在有收益时 merge、rewrite 或 delete 相互重叠的持久 memories。",
  hiddenFromModel: true,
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
