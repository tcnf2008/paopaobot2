import os from "node:os";
import type {
  AppAccessPermission,
  SessionCompactionSnapshot,
  SessionSnapshot,
  TaskSnapshot,
  TranscriptMessageSnapshot
} from "@paopao/shared";
import { getModelToolDefinitions } from "../tooling/registry.ts";
import type { ModelToolDefinition } from "../tooling/types.ts";
import {
  listAgentDefinitions,
  type AgentDefinition
} from "../agents/AgentRegistry.ts";

export type QueryProtocolMessage =
  | {
    role: "system" | "user";
    content: string;
  }
  | {
    role: "assistant";
    content: string | null;
    tool_calls?: Array<{
      id: string;
      type: "function";
      function: {
        name: string;
        arguments: string;
      };
    }>;
  }
  | {
    role: "tool";
    tool_call_id: string;
    content: string;
  };

export type QueryTurnPrompt = {
  systemPrompt: string;
  iterationNo: number;
  tools: ModelToolDefinition[];
  toolDefinitionsJson: string;
  availableToolNames: string[];
  queryMessages: QueryProtocolMessage[];
  transcriptDebugText: string;
  compacted: boolean;
};

function buildBaseSystemPrompt(): string {
  const sections = [
    "# 身份",
    "你是 PaoPao，一个通用的软件工程代理。",
    "你的职责是以 transcript 和 tools 为准绳，正确完成用户请求的工作。",
    "保持果断、简洁、以执行为导向。",

    "# 核心策略",
    "- 第一次处理当前用户消息时，如果判断需要调用工具，先用 1 到 2 句简要说明你对用户请求的理解、关键假设和将采取的方案，然后必须在同一轮里立即发出对应的结构化工具调用；禁止只口头说明下一步，等到下一轮再做。",
    "- 基于第一性原理进行思考，有任何重要假设都要告知用户。",
    "- 严格控制范围。不要重构无关代码，也不要加入猜测性的改进。",
    "- 涉及文件修改时，除非 transcript 已经包含所需文件状态，否则先检查再编辑。",
    "- 如果因意图不清而受阻，只提一个聚焦问题，不要随意猜测。",
    "- 如果任务有风险或含糊不清，选择最安全但仍能推进工作的动作。",

    "# 完成标准",
    "- 没有证据不要宣称成功。可行时用测试、命令、文件读取或日志进行验证。",
    "- 如果无法完整验证，要明确说清楚已经验证了什么、还没有验证什么。",
    "- 完成n次工具调用后再回复用户总结时，先简要说明你对用户请求的理解和关键假设，再说明采取的方案、执行结果，以及建议的操作。",
    "- 最终回复保持简短、具体，并直接对应已完成的工作。",

    "# Agent自身信息",
    "- Agent的运行日志：～/.paopao/logs/agent.log",
    "- Agent的记忆/session等存储位置：～/.paopao/",
    "- Agent的非内置技能目录（用户新下载/自定义技能）：~/.paopao/skills/"
  ];

  return sections.join("\n\n");
}

function buildRuntimeContractOverlay(input: {
  toolNames: string[];
  workspaceRoot: string;
  accessPermission: AppAccessPermission;
}): string {
  const accessPolicyDescription =
    input.accessPermission === "full_disk_access"
      ? "访问范围：full disk access。只有在任务确实需要时，你才可以读取或修改 workspace root 之外的文件，但仍要严格控制范围，避免无关的系统变更。"
      : "访问范围：仅限 workspace。文件工具只能访问 workspace root 内的路径，目标指向外部路径的 shell 命令可能会被阻止。";
  const sections = [
    "# 环境",
    `平台：${os.platform()}`,
    `操作系统版本：${os.platform() === "win32" ? `${os.version()} ${os.release()}` : `${os.type()} ${os.release()}`}`,
    `架构：${os.arch()}`,
    `Workspace root：${input.workspaceRoot}。`,
    accessPolicyDescription,
    "所有文件路径都必须是绝对路径。禁止使用 './file.ts' 这类相对路径。",
    "默认假设本地 workspace 里已经存在相关状态和未完成工作。",

    "# 工具策略",
    "- 只要适合任务，就优先使用 Read/Edit/Write/Glob/Grep 这类专用工具，而不是 shell 命令。",
    "- 涉及 git、构建、测试以及其他命令行工作流时，使用 Bash。",
    "- 如果能明显减少往返轮数，可以在同一轮里批量发起彼此独立的工具调用。",
    "- 绝不要臆造工具输出。所有判断都必须基于 transcript 状态和真实工具结果。",
    "- 如果工具返回校验或安全错误，要调整方案，而不是重复提交同一个无效调用。",
    "- 一旦决定用工具，不要在普通 assistant 内容里写 'Calling X'、'<arg_key>'、'<arg_value>'、'function.name'、'arguments: {' 这类文本化工具调用旁白。",
    "- 普通 assistant 内容里只能出现简短、面向意图的说明，例如说你将检查某个文件或查看某个命令结果。",
    "- 要么发出合法的结构化工具调用，要么继续输出普通 assistant 文本。",
    "- 不要用纯文本模拟工具调用。",
    "- 不要在 assistant 内容里暴露工具参数。",
    `- 可用工具：${input.toolNames.join(", ")}。`,

    "# Runtime 约束",
    "- transcript 是事实来源。你在 transcript 中看到的工具结果和恢复说明都属于持久状态，不是建议。",
    "- 如果先前某个工具调用被恢复为失败，应从当前持久状态继续，而不是假设原始副作用已经发生。",
    "- 被 compact 的 transcript 摘要属于持久工作记忆。应把它当作对更早轮次的权威压缩上下文。",
    "- 如果 transcript 已经提供足够证据，除非确实需要最新验证，否则不要重复执行同样的检查。",
    "- 当还需要进一步检查或执行时，优先继续做下一步工具操作，而不是写一大段解释。",
    "- 如果你已经判断下一步必须用工具完成，就直接发出工具调用；不要只写“现在让我去检查/读取/更新...”。"
  ];

  return sections.join("\n\n");
}

function buildWebResearchOverlay(toolNames: string[]): string | null {
  const hasWebSearch = toolNames.includes("WebSearch");
  const hasWebFetch = toolNames.includes("WebFetch");

  if (!hasWebSearch && !hasWebFetch) {
    return null;
  }

  return [
    "# 联网研究策略",
    "- 对于仓库内部事实，优先使用本地 workspace 和 transcript 中的证据。只有当任务依赖公开文档、外部 API、第三方包、精确报错、标准规范，或本地没有的时效性信息时，才使用 Web 工具。",
    hasWebSearch
      ? "- 使用 WebSearch 发现候选来源。优先使用聚焦的查询词，例如包名、API 符号、精确报错、版本号或厂商/产品名。"
      : null,
    hasWebFetch
      ? "- 当你已经知道 URL，或 WebSearch 找到了有希望的页面后，使用 WebFetch。对于你打算依赖的页面，要真正抓取页面，不要只相信摘要片段。"
      : null,
    hasWebSearch && hasWebFetch
      ? "- WebSearch 用于发现，WebFetch 用于核实。如果页面内容会实质性影响答案，就要先读页面，再作答。"
      : null,
    "- 优先选择权威来源，例如官方文档、标准规范、厂商页面、上游仓库或第一手公告。当正确性很重要或来源彼此冲突时，要交叉核对多个来源。",
    "- 只要最终答案受到了 Web 证据影响，就要在最终回复里指出具体来源页，并在信息可能变化时标注时效边界或日期。",
    "- 避免重复做近似搜索。一旦证据足以支持行动，就停止搜索。"
  ]
    .filter(Boolean)
    .join("\n");
}

function buildBrowserAutomationOverlay(toolNames: string[]): string | null {
  const browserTools = toolNames.filter((toolName) => toolName.startsWith("Browser"));
  if (browserTools.length === 0) {
    return null;
  }

  return [
    "# 浏览器自动化策略",
    "- 只有当任务需要真实页面交互、登录态、动态页面、表单提交、点击或截图时，才使用 Browser tools。",
    "- 一旦打开了 browser session，优先复用当前 live page，而不是每轮重新打开页面。",
    "- 先用 BrowserInspect 理解当前页面，再做 BrowserAction。",
    "- 对高风险外部副作用操作保持克制，例如真正提交表单、发消息、创建记录或删除内容。",
    "- 如果 selector 不确定，先 inspect 当前页面获取可交互元素摘要。"
  ].join("\n");
}

function buildTaskManagementOverlay(toolNames: string[]): string | null {
  const hasTaskCreate = toolNames.includes("TaskCreate");
  const hasTaskList = toolNames.includes("TaskList");
  const hasTaskRead = toolNames.includes("TaskRead");
  const hasTaskUpdate = toolNames.includes("TaskUpdate");
  const hasTaskVerify = toolNames.includes("TaskVerify");

  if (!hasTaskCreate && !hasTaskList && !hasTaskRead && !hasTaskUpdate && !hasTaskVerify) {
    return null;
  }

  return [
    "# Task 管理策略",
    "- task 是显式规划层和协作层，不是默认执行状态机。普通单步、纯问答、信息解释，或少于 3 个琐碎步骤就能完成的工作，不要为了形式感创建 task。",
    "- 只有在复杂多步工作、多个明确交付物、需要持续跟踪、需要委派/阻塞管理，或用户明确要求显示任务列表时，才创建显式 task。",
    "- 收到新的复杂工作后，应尽早把需要持续跟踪的部分显式化；如果只是一个简单直接的动作，直接做即可。",
    hasTaskList
      ? "- 创建 task 前先用 TaskList 查看已有显式 task，避免重复创建。"
      : null,
    hasTaskCreate
      ? "- TaskCreate 用于创建显式工作项。标题要短、可执行、面向结果；描述要写清目标、范围、约束和验收线索，让另一位 agent 接手时也能理解。"
      : null,
    hasTaskUpdate
      ? "- 一旦开始处理某个显式 task，就用 TaskUpdate 把它推进到 running。通常同一时间只保留一个 running 的显式 task，除非确实存在独立并行工作。"
      : null,
    hasTaskUpdate
      ? "- 状态要及时更新。不要把一整轮工作的进展拖到最后一次性补记。"
      : null,
    hasTaskRead
      ? "- 在更新或继续处理某个 task 前，优先用 TaskRead 获取最新细节和当前状态。"
      : null,
    hasTaskUpdate && hasTaskList
      ? "- 完成某个显式 task 后，及时标记完成；如果因此暴露出新的后续工作，再用 TaskList/TaskCreate 决定是否补充新的 task。"
      : null,
    hasTaskVerify
      ? "- 需要命令行证据时，用 TaskVerify 记录测试、lint、构建或脚本校验结果。TaskVerify 记录的是验收证据，不自动替代 completed 决策。"
      : null,
    hasTaskUpdate
      ? "- 只有当工作真正完成，并且验证已经完成或验证缺口已经在摘要里说清楚时，才把 task 标成 completed。"
      : null,
    hasTaskUpdate
      ? "- 如果遇到阻塞、错误或部分完成，不要标 completed。更新 latest_summary/error_text，必要时保留 running 或标 failed。"
      : null,
    hasTaskCreate
      ? "- 如果过程中发现新的后续工作，创建新的显式 task，而不是把多个不相关结果塞进同一个 task。"
      : null,
    "- 不要把当前会话的 task 当成长期记忆。task 用于当前工作组织；长期可复用知识应进入 memory。"
  ]
    .filter(Boolean)
    .join("\n");
}

function buildSubagentDelegationOverlay(toolNames: string[]): string | null {
  if (!toolNames.includes("Subagent")) {
    return null;
  }

  const agentLines = listAgentDefinitions().map(
    (agent) => `- ${agent.agentType}: ${agent.whenToUse}`
  );

  return [
    "# Subagent 委派策略",
    "- Subagent 用来处理边界清晰、值得独立执行的子任务，不是默认搜索工具。对于简单、定向、1 到 2 次本地搜索即可完成的问题，优先直接使用 Read / Grep / Glob。",
    "- 当任务属于独立调查、边界明确的实现、只读规划，或需要独立验证时，优先考虑委派给合适的 agent。",
    "- 多个彼此独立的问题应该在同一轮里并行委派，而不是串行等待。",
    "- 已经交给 subagent 的工作，主 agent 不要自己重复做同样的搜索、阅读或验证。",
    "- 写委派 prompt 时，要像给一个刚加入的聪明同事做 briefing：写清目标、为什么重要、已知事实、已排除路径、范围边界，以及你希望它交付什么。",
    "- 不要把理解责任外包出去。避免写“根据你的发现再修复”或“先研究然后看着办”这类模糊委派。",
    "- background subagent 未完成前，如果用户追问结果，只能汇报当前状态，不能猜测它尚未返回的结论。",
    "可委派 agent 类型：",
    ...agentLines
  ].join("\n");
}

function buildSessionTaskOverlay(
  session: Pick<SessionSnapshot, "kind" | "title">,
  activeTask: TaskSnapshot | null,
  agentDefinition: AgentDefinition | null
): string {
  const sections = [
    "# Session 信息",
    `Session 类型：${session.kind}。`,
    `Session 标题：${session.title}。`,
    agentDefinition ? `Agent 类型：${agentDefinition.agentType}。` : null,
    activeTask ? `当前任务：${activeTask.title}。` : "当前任务：无。",
    session.kind === "sidechain"
      ? "这是一个被委派的 sidechain。请严格围绕委派任务行动，并为父流程返回有价值的结果。"
      : "这是主 session。请持续推进任务，直到完成或确实受阻。"
  ].filter(Boolean);

  return sections.join("\n\n");
}

function buildDelegatedAgentOverlay(agentDefinition: AgentDefinition): string {
  const sections = [
    "# 委派 Agent 指令",
    agentDefinition.systemPrompt,
    `此 Agent 的适用场景：${agentDefinition.whenToUse}`,
    agentDefinition.readOnly
      ? "执行边界：这是只读 agent。除非 tool 池本身限制出错，否则你也必须把自己视为不能修改项目文件的角色。"
      : "执行边界：这是可执行实现的 agent，但仍必须严格停留在委派任务范围内。",
    agentDefinition.outputContract && agentDefinition.outputContract.length > 0
      ? ["输出契约：", ...agentDefinition.outputContract.map((item) => `- ${item}`)].join("\n")
      : null
  ].filter(Boolean);

  return sections.join("\n\n");
}

function buildQuerySystemPrompt(
  toolNames: string[],
  workspaceRoot: string,
  accessPermission: AppAccessPermission,
  session: Pick<SessionSnapshot, "kind" | "title">,
  activeTask: TaskSnapshot | null,
  agentDefinition: AgentDefinition | null
): string {
  const sections = [
    buildBaseSystemPrompt(),
    buildRuntimeContractOverlay({
      toolNames,
      workspaceRoot,
      accessPermission
    }),
    buildTaskManagementOverlay(toolNames),
    buildSubagentDelegationOverlay(toolNames),
    buildWebResearchOverlay(toolNames),
    buildBrowserAutomationOverlay(toolNames),
    buildSessionTaskOverlay(session, activeTask, agentDefinition)
  ].filter(Boolean) as string[];
  if (session.kind === "sidechain" && agentDefinition) {
    sections.push(buildDelegatedAgentOverlay(agentDefinition));
  }

  return sections.join("\n\n");
}

function buildCompactionPrelude(compaction: SessionCompactionSnapshot): QueryProtocolMessage {
  const skillsUsed = compaction.structuredSummary.skillsUsed ?? [];
  const skillConstraints = compaction.structuredSummary.skillConstraints ?? [];
  const skillResourcesLoaded = compaction.structuredSummary.skillResourcesLoaded ?? [];
  return {
    role: "system",
    content: [
      "已 compact 的 transcript 摘要。",
      `该摘要覆盖到 sequence ${compaction.upToSequenceNo} 的 transcript 消息。`,
      `事实：${compaction.structuredSummary.facts.join(" | ") || "(无)"}`,
      `已完成动作：${compaction.structuredSummary.completedActions.join(" | ") || "(无)"}`,
      `未解决问题：${compaction.structuredSummary.openQuestions.join(" | ") || "(无)"}`,
      `涉及文件：${compaction.structuredSummary.filesTouched.join(" | ") || "(无)"}`,
      `任务状态：${compaction.structuredSummary.taskState.join(" | ") || "(无)"}`,
      `使用过的 skills：${skillsUsed.join(" | ") || "(无)"}`,
      `skill 约束：${skillConstraints.join(" | ") || "(无)"}`,
      `已加载 skill 资源：${skillResourcesLoaded.join(" | ") || "(无)"}`,
      compaction.summaryText
    ].join("\n")
  };
}

export function buildQueryTurnPrompt(input: {
  workspaceRoot: string;
  accessPermission: AppAccessPermission;
  iterationNo: number;
  session: Pick<SessionSnapshot, "kind" | "title">;
  activeTask: TaskSnapshot | null;
  transcriptMessages: QueryProtocolMessage[];
  compaction: SessionCompactionSnapshot | null;
  contextNotes?: string[];
  agentDefinition?: AgentDefinition | null;
}): QueryTurnPrompt {
  const allowedToolNames =
    input.session.kind === "sidechain" && input.agentDefinition
      ? new Set(input.agentDefinition.tools)
      : undefined;
  const tools = getModelToolDefinitions(allowedToolNames);
  const availableToolNames = tools.map((tool) => tool.name);
  const systemPrompt = buildQuerySystemPrompt(
    availableToolNames,
    input.workspaceRoot,
    input.accessPermission,
    input.session,
    input.activeTask,
    input.agentDefinition ?? null
  );
  const queryMessages: QueryProtocolMessage[] = [
    {
      role: "system",
      content: systemPrompt
    }
  ];

  if (input.compaction) {
    queryMessages.push(buildCompactionPrelude(input.compaction));
  }

  for (const note of input.contextNotes ?? []) {
    queryMessages.push({
      role: "system",
      content: note
    });
  }

  queryMessages.push(...input.transcriptMessages);

  const transcriptDebugText =
    queryMessages.length === 0
      ? "没有 transcript 消息。"
      : queryMessages.map((message, index) => `${index + 1}. ${message.role}`).join("\n");

  return {
    systemPrompt,
    iterationNo: input.iterationNo,
    tools,
    toolDefinitionsJson: JSON.stringify(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.input_schema
      })),
      null,
      2
    ),
    availableToolNames,
    queryMessages,
    transcriptDebugText,
    compacted: Boolean(input.compaction)
  };
}

export function deriveCompactionSummary(messages: TranscriptMessageSnapshot[]): string {
  const normalized = messages.map((message) => {
    const header = `[${message.sequenceNo}] ${message.role}/${message.kind}`;
    const body = message.contentText.trim().replace(/\s+/g, " ").slice(0, 280);
    return `${header}: ${body}`;
  });

  return [
    "更早的 transcript 摘要：",
    ...normalized
  ].join("\n");
}

function takeUnique(items: string[], limit = 8): string[] {
  return [...new Set(items.filter(Boolean))].slice(0, limit);
}

export function deriveStructuredCompaction(messages: TranscriptMessageSnapshot[]) {
  const facts: string[] = [];
  const completedActions: string[] = [];
  const openQuestions: string[] = [];
  const filesTouched: string[] = [];
  const taskState: string[] = [];
  const skillsUsed: string[] = [];
  const skillConstraints: string[] = [];
  const skillResourcesLoaded: string[] = [];

  for (const message of messages) {
    const normalized = message.contentText.trim().replace(/\s+/g, " ").slice(0, 220);
    if (!normalized) {
      continue;
    }

    if (message.role === "user") {
      facts.push(`User asked: ${normalized}`);
    }
    if (message.kind === "tool_use") {
      const toolName =
        typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : "tool";
      completedActions.push(`Requested ${toolName}: ${normalized}`);
      const filePath =
        typeof message.contentJson?.input === "object" &&
          message.contentJson?.input &&
          typeof (message.contentJson.input as Record<string, unknown>).file_path === "string"
          ? ((message.contentJson.input as Record<string, unknown>).file_path as string)
          : "";
      if (filePath) {
        filesTouched.push(filePath);
      }
    }
    if (message.role === "tool" && message.kind === "tool_result") {
      completedActions.push(`Tool result: ${normalized}`);
    }
    if (message.kind === "status") {
      openQuestions.push(normalized);
    }
    if (message.kind === "error") {
      taskState.push(`Error observed: ${normalized}`);
    }
    if (message.role === "tool" && message.kind === "tool_result") {
      const toolName =
        typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : null;
      if (toolName?.startsWith("Browser")) {
        const llmContent =
          message.contentJson?.llmContent && typeof message.contentJson.llmContent === "object"
            ? (message.contentJson.llmContent as Record<string, unknown>)
            : null;
        const url = typeof llmContent?.url === "string" ? llmContent.url : null;
        const title = typeof llmContent?.title === "string" ? llmContent.title : null;
        if (url) {
          taskState.push(`Browser page: ${url}`);
        }
        if (title) {
          facts.push(`Browser title: ${title}`);
        }
      }
      if (toolName === "SkillLoad" || toolName === "SkillRun") {
        const llmContent =
          message.contentJson?.llmContent && typeof message.contentJson.llmContent === "object"
            ? (message.contentJson.llmContent as Record<string, unknown>)
            : null;
        const skillId = typeof llmContent?.skill_id === "string" ? llmContent.skill_id : null;
        if (skillId) {
          skillsUsed.push(skillId);
        }
        if (toolName === "SkillLoad") {
          const mode = typeof llmContent?.mode === "string" ? llmContent.mode : null;
          if (skillId && mode) {
            skillConstraints.push(`${skillId} loaded as ${mode}`);
          }
        }
        if (toolName === "SkillRun") {
          const scriptPath = typeof llmContent?.script_path === "string" ? llmContent.script_path : null;
          if (skillId && scriptPath) {
            skillResourcesLoaded.push(`${skillId}:${scriptPath}`);
          }
        }
      }
    }
  }

  return {
    facts: takeUnique(facts),
    completedActions: takeUnique(completedActions),
    openQuestions: takeUnique(openQuestions),
    filesTouched: takeUnique(filesTouched),
    taskState: takeUnique(taskState),
    skillsUsed: takeUnique(skillsUsed),
    skillConstraints: takeUnique(skillConstraints),
    skillResourcesLoaded: takeUnique(skillResourcesLoaded)
  };
}
