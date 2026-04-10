# Subagent 能力优化设计方案

## 1. 任务理解

目标不是简单“把 cc 的 subagent 搬过来”，而是基于当前 `paopaobot2` 的 runtime 现实，把本项目的 `subagent` 从“能起 sidechain 的工具”升级成“模型知道何时委派、运行时能正确隔离、结果能稳定回收”的能力层。

这轮交付聚焦设计方案，不直接改代码。

我的关键假设：

- 当前优先级是提升 coding agent 的稳定性，而不是一次性补齐 swarm / team / remote agent。
- 当前最值得吸收的是 cc 在 `subagent` 决策提示、agent prompt 设计、上下文隔离和 handoff 契约上的经验，而不是完整复制其 prompt cache、fork 复用、插件 agent、MCP agent server 等重系统。
- 本项目仍以内置 agent 类型为主，短期不把“用户自定义 agent 文件系统”作为 P0。

## 2. 现状判断

### 2.1 本项目已经有的能力

从以下文件看，当前仓库已经具备 `subagent` 的基础骨架：

- [`packages/runtime/src/tooling/tools/SubagentTool.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/tooling/tools/SubagentTool.ts)
- [`packages/runtime/src/agents/AgentRegistry.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/agents/AgentRegistry.ts)
- [`packages/runtime/src/agents/SubagentContext.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/agents/SubagentContext.ts)
- [`packages/runtime/src/index.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/index.ts)
- [`packages/runtime/src/agents/SubagentHandoff.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/agents/SubagentHandoff.ts)
- [`packages/runtime/src/planning/prompt.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/planning/prompt.ts)

已经具备的点：

- `Subagent` 作为独立工具存在，支持 `agent_type / context_mode / execution_mode`。
- sidechain session、task、transcript、metadata 已打通。
- 支持 `sync` 和 `background` 两种执行模式。
- 已有简化版 agent registry，能按 agent 类型限工具。
- 已有 handoff 结构，能汇总改动文件、验证命令、错误和风险等级。

### 2.2 当前的关键不足

从第一性原理看，`subagent` 的本质不是“再开一个 session”，而是“为某类子任务构造一个新的、受控的 query 环境”。当前实现离这个目标还有几步：

1. 委派决策没有被主 prompt 真正教会  
   主 prompt 里几乎没有系统化说明：
   - 什么时候应该直接用工具而不是委派
   - 什么时候该并行委派
   - 什么时候不该重复做 subagent 已经在做的事
   - 如何写高质量委派 prompt
   - background subagent 未完成时，主 agent 应如何对用户说明状态

2. agent prompt 太薄，角色差异不够强  
   当前 `general-purpose / explorer / worker` 只有几句描述，缺少：
   - 明确的工作边界
   - 搜索/验证/输出格式要求
   - 角色级别的禁令
   - 对 handoff 质量的约束

3. sidechain 有了，但独立 query 环境还不够强  
   当前更多是：
   - 创建子 session
   - 写入上下文附件
   - 跑一遍 query loop

   但还缺少更明确的“子 agent 专属运行时”语义：
   - 更细粒度的上下文继承策略
   - 更清晰的权限/工具/状态隔离
   - 主线程与背景 subagent 的结果通知机制

4. background subagent 的闭环不完整  
   当前 background 执行后，任务层有状态，但父 session 缺少“结果回流到 transcript”的机制。  
   这会导致主 agent 对后台任务的认知不完整，必须依赖用户再触发 `TaskRead`。

5. agent 类型谱系偏少  
   现在只有：
   - `general-purpose`
   - `explorer`
   - `worker`

   对复杂 coding 流程来说，至少还缺：
   - 只读规划型 agent
   - 独立验证型 agent

## 3. Claude Code 值得吸收的点

参考文件：

- [`src/tools/AgentTool/prompt.ts`](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/prompt.ts)
- [`src/tools/AgentTool/runAgent.ts`](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/runAgent.ts)
- [`src/utils/forkedAgent.ts`](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/forkedAgent.ts)
- [`src/constants/prompts.ts`](/Users/wanghaipeng/github_projects/claude_code_whp/src/constants/prompts.ts)
- [`src/tools/AgentTool/built-in/exploreAgent.ts`](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/built-in/exploreAgent.ts)
- [`src/tools/AgentTool/built-in/planAgent.ts`](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/built-in/planAgent.ts)
- [`src/tools/AgentTool/built-in/verificationAgent.ts`](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/built-in/verificationAgent.ts)

### 3.1 cc 最核心的启发

cc 的强点不是“agent 多”，而是把下面四件事做成了闭环：

1. 主 prompt 教模型如何委派  
2. agent prompt 教子 agent 如何工作  
3. runtime 为子 agent 构造独立环境  
4. handoff / 通知机制让结果能回到主链

### 3.2 最值得直接吸收的 prompt 原则

这些原则建议直接吸收进本项目：

- 简单、定向的搜索优先直接用本地工具，不要滥用 subagent。
- 独立问题应该并行委派，而不是串行等待。
- 已经委派出去的调查，主 agent 不要再自己重复做一遍。
- 写 subagent prompt 时，要像给一个刚走进来的聪明同事做 briefing。
- 不要把“理解问题”也外包给 subagent。
- 如果 background subagent 还没返回，主 agent 只能汇报状态，不能猜测结果。

### 3.3 最值得吸收的 runtime 原则

- 子 agent 应有自己独立的工具池与行为边界。
- 读缓存、abort、权限态等可变状态要默认隔离，不要默认共用。
- 只读 agent 要有强禁令，不允许“读着读着顺手改文件”。
- background subagent 必须有完成通知，不然主链无法形成真正闭环。

### 3.4 不建议现阶段直接照搬的点

这些属于后续增强，不建议列入 P0：

- fork self + prompt cache 复用
- agent-specific MCP server
- 自定义 agent 文件加载体系
- teammate / swarm / remote agent
- cc 级别的复杂 resume / internal event hydration

原因很简单：这些能力解决的是“大规模多 agent 编排效率问题”，而你当前最关键的问题还是“委派质量和闭环稳定性”。

## 4. 设计目标

### 4.1 P0 目标

让本项目的 `subagent` 达到以下标准：

- 主 agent 知道何时委派、何时不委派。
- 不同 agent 类型有清晰角色和强 prompt 约束。
- 子 agent 的上下文和工具边界更明确。
- background subagent 完成后能回流到父 session。
- UI 和 task 层能解释“谁在做什么、做完了什么”。

### 4.2 P1 目标

- 增加 `planner` 和 `verifier` 两类 agent。
- 支持更结构化的委派输入与 handoff 输出。
- 为未来 `fork` 模式留好模型与数据结构边界。

## 5. 方案总览

### 5.1 总体思路

采用“两阶段 subagent 模型”：

- 第一阶段：强化“fresh specialized subagent”
  - 即当前已有的 sidechain agent 路线
  - 它从父会话拿一份受控上下文，然后独立完成任务
- 第二阶段：再引入“forked sidechain”
  - 继承更多父上下文
  - 主要用于保护主 context，而不是做角色切换

我的建议是现在先把第一阶段做扎实，再谈第二阶段。

## 6. 具体设计

### 6.1 主 prompt 增加 Subagent 委派策略章节

建议在 [`packages/runtime/src/planning/prompt.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/planning/prompt.ts) 中新增 `buildSubagentDelegationOverlay()`，放进主 system prompt。

建议吸收的规则：

- 对简单、定向、1 到 2 次本地搜索即可完成的工作，优先直接用 `Read / Grep / Glob`，不要创建 subagent。
- 当任务是独立的只读调查、边界清晰的实现、规划设计、或独立验证时，优先考虑 subagent。
- 多个彼此独立的问题应该并行委派，不要串行等待。
- 已经交给 subagent 的工作，主 agent 不要自己重复执行同样的搜索或验证。
- 委派 prompt 必须包含目标、已知信息、已排除路径、输出预期和范围边界。
- 不要写“根据你的发现再修复”这类把理解责任外包出去的 prompt。
- background subagent 未完成前，如果用户追问结果，只能汇报进度或状态，不能猜测结论。

这部分是收益最高的改动，因为它直接影响“是否委派”和“怎么委派”。

### 6.2 Agent Registry 升级为更强的能力描述层

建议扩展 [`packages/runtime/src/agents/AgentRegistry.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/agents/AgentRegistry.ts) 的 `AgentDefinition`：

```ts
type AgentDefinition = {
  agentType: AgentType;
  whenToUse: string;
  systemPrompt: string;
  tools: ToolName[];
  memoryScope: "project" | "agent";
  maxTurns?: number;
  defaultContextMode?: SubagentContextMode;
  defaultExecutionMode?: SubagentExecutionMode;
  readOnly?: boolean;
  handoffStyle?: "summary" | "plan" | "verification";
  outputContract?: string[];
};
```

新增字段的价值：

- `defaultContextMode`：把默认策略放到 agent 定义，而不是散落在工具解析里。
- `readOnly`：让 planner / explorer 的只读约束成为显式语义。
- `handoffStyle`：不同 agent 的回收格式不同。
- `outputContract`：让 prompt 和 handoff 结构更稳定。

### 6.3 扩展 agent 类型谱系

建议从当前 3 个 agent 扩展为 5 个：

- `general-purpose`
  - 混合型子任务，能读、改、查、验，但要严格围绕委派边界。
- `explorer`
  - 只读探索。强调广搜、并行读、精确路径报告、禁止修改。
- `worker`
  - 边界清晰的实现。强调只改职责内文件、最小改动、完成验证。
- `planner`
  - 只读规划。输出实现方案、关键文件、风险和步骤，不改代码。
- `verifier`
  - 独立验证。强调对抗式验证，不接受“代码看起来对”。

这里我建议直接吸收 cc 的 `Plan` 和 `verification` 思路，而不是只保留 `general/explorer/worker` 三分法。  
原因是规划和验证是 coding agent 的刚需，而且它们天然适合 sidechain。

### 6.4 强化各 agent 的 system prompt

建议把每类 agent prompt 从“几句行为建议”升级为“角色说明 + 边界 + 工作方法 + 输出要求”。

#### explorer

建议吸收：

- 明确声明只读模式。
- 优先 `Glob/Grep/Read`，在能并行时并行。
- 结果必须报告精确文件路径和定位线索。
- 不创建文件，不改文件，不执行有副作用命令。

#### worker

建议吸收：

- 只对委派范围负责，不碰无关改动。
- 实现前先读相关文件。
- 修改后优先本地验证。
- handoff 要包含变更文件、行为变化、测试结果和剩余风险。

#### planner

建议吸收：

- 明确只读。
- 先理解需求，再广泛探索，再产出分步方案。
- 输出关键文件、顺序依赖、潜在风险和可选方案。

#### verifier

建议吸收：

- 它的职责不是证明“看起来没问题”，而是尝试找出问题。
- 读代码不是验证，必须跑命令、打接口、做边界检查。
- 输出应尽量结构化，给出 PASS / FAIL / PARTIAL 级别结论。

### 6.5 Subagent 工具输入升级

建议升级 [`packages/runtime/src/tooling/tools/SubagentTool.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/tooling/tools/SubagentTool.ts) 的输入。

当前字段：

- `prompt`
- `title`
- `agent_type`
- `context_mode`
- `execution_mode`

建议新增：

- `expected_output`
  - 让父 agent 明确告诉子 agent 要交付什么。
- `acceptance_criteria`
  - 可选数组，适合 worker / verifier。
- `reason`
  - 记录为什么委派，有助于 UI 和后续策略分析。

建议后的结构：

```ts
type SubagentToolInput = {
  prompt: string;
  title?: string;
  agent_type?: AgentType;
  context_mode?: SubagentContextMode;
  execution_mode?: SubagentExecutionMode;
  expected_output?: string;
  acceptance_criteria?: string[];
  reason?: string;
};
```

这不是为了让模型写更多字段，而是为了：

- 让 tool schema 更强地引导模型写高质量委派
- 让 metadata / UI / handoff 有更丰富的解释性

### 6.6 子 agent 上下文构造升级

建议把当前 [`packages/runtime/src/agents/SubagentContext.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/agents/SubagentContext.ts) 从“拼一条上下文附件”升级为“两层上下文”：

1. 固定结构化 briefing
2. 可选父 transcript 摘录

建议结构：

- 委派目标
- 父任务状态
- 已知事实
- 已排除路径
- 相关文件
- 输出预期
- 可选 recent transcript

建议增加一个统一的 system attachment 模板，而不是只把 memory / compaction / recent transcript 松散拼在一起。

这样好处是：

- 子 agent 更容易理解任务边界
- 父 agent 更容易写出稳定 prompt
- 后续做 `fork` 模式时也能复用同一套结构

### 6.7 引入“子 agent 运行时隔离层”

参考 cc 的 `createSubagentContext()`，建议在本项目也显式建立一个轻量隔离层。

不是照搬 cc 的全部复杂度，而是做出以下语义：

- 子 agent 使用独立的 allowed tool set
- 子 agent 的可变读状态独立
- 子 agent 默认拥有独立 abort 生命周期
- background subagent 不应污染父 session 的即时决策状态

落点建议：

- 在 `QueryLoop` 或 `ToolExecutionPipeline` 周边新增 `createSubagentRuntimeContext()`
- 统一收口：
  - 可用工具
  - agent type
  - context notes
  - max turns
  - 只读/可写策略

这一步是把“agent registry”真正变成 runtime 配置，而不是只做 prompt 装饰。

### 6.8 background subagent 回流机制

这是当前设计里最值得补的一环。

建议在 background subagent 完成时，不仅更新 task，还要向父 session 注入一条系统级完成通知。

建议新增一种 transcript 注入方式，例如：

- role: `system`
- kind: `attachment` 或 `event`
- content:
  - 哪个 subagent 完成
  - 状态
  - 摘要
  - `TaskRead` / 切换 sidechain session 的提示

作用：

- 主 agent 在下一轮就知道后台结果已经回来
- 用户中途追问时，主 agent 有事实可依
- background subagent 才真正形成“可异步协作”的闭环

### 6.9 handoff 结构升级

当前 [`packages/runtime/src/agents/SubagentHandoff.ts`](/Users/wanghaipeng/github_projects/paopaobot2/packages/runtime/src/agents/SubagentHandoff.ts) 已经不错，但可以再往前走一步。

建议新增：

- `deliverableType`
  - `research | implementation | plan | verification`
- `keyFindings`
  - 字符串数组
- `nextActions`
  - 字符串数组
- `acceptanceStatus`
  - 对 `acceptance_criteria` 的映射结果

这样父 agent 收回结果时，更容易继续工作，而不是只拿到一段 summary。

### 6.10 UI 展示优化

建议在 UI 层增加两类表达：

1. 任务列表里更清楚地区分 agent 类型与任务类型
2. subagent 完成后显示 handoff 卡片

建议涉及文件：

- [`apps/desktop/src/components/chat/ChatPanel.tsx`](/Users/wanghaipeng/github_projects/paopaobot2/apps/desktop/src/components/chat/ChatPanel.tsx)
- [`apps/desktop/src/components/tasks/TaskPanel.tsx`](/Users/wanghaipeng/github_projects/paopaobot2/apps/desktop/src/components/tasks/TaskPanel.tsx)

建议增强的展示信息：

- `agent_type`
- `context_mode`
- `execution_mode`
- `handoff.status`
- `handoff.changedFiles`
- `handoff.verification`
- `handoff.riskLevel`

## 7. 分阶段落地建议

### Phase 1：Prompt 和 Agent 语义增强

目标：先让模型更会用 subagent。

改动范围：

- `planning/prompt.ts`
- `planning/prompt.test.ts`
- `agents/AgentRegistry.ts`
- `tooling/tools/SubagentTool.ts`

交付结果：

- 主 prompt 新增委派策略章节
- agent prompt 明显增强
- 新增 `planner` / `verifier`
- tool schema 更能引导高质量委派

### Phase 2：运行时隔离和后台闭环

目标：把 subagent 变成更完整的独立执行流。

改动范围：

- `index.ts`
- `session/QueryLoop.ts`
- `session/ToolExecutionPipeline.ts`
- `agents/SubagentContext.ts`
- `agents/SubagentHandoff.ts`
- `persistence/SubagentStore.ts`

交付结果：

- 更清晰的子 agent runtime 配置
- background 完成通知回流父 session
- richer handoff

### Phase 3：UI 和体验补强

目标：让用户和主 agent 都更容易理解 sidechain 状态。

改动范围：

- `apps/desktop/src/components/chat/ChatPanel.tsx`
- `apps/desktop/src/components/tasks/TaskPanel.tsx`

交付结果：

- 更可读的 subagent 活动状态
- 更可消费的 handoff 视图

### Phase 4：可选的 fork 模式

这是后续增强，不建议现在就做。

目标：

- 引入“继承父上下文、保护主 context”的 fork 子模式
- 区分：
  - `fresh specialized agent`
  - `forked sidechain`

如果未来做这一步，建议再引入：

- `subagent_mode: fresh | fork`
- cache-friendly context 策略
- 更完整的异步通知和 resume

## 8. 推荐方案与备选方案

### 推荐方案

先做：

1. 主 prompt 的委派规则
2. agent 定义和 prompt 强化
3. 新增 `planner / verifier`
4. background 完成通知

原因：

- 这是最小复杂度下收益最大的路径
- 能直接提升任务完成质量
- 不需要立即把 runtime 做得像 cc 一样重

### 备选方案

直接引入“fork + specialized agent 双模式”。

我不推荐现在这么做，原因是：

- prompt 决策还没稳，先加 fork 容易让模型更滥用 subagent
- background 回流没闭环，先做 fork 会放大状态一致性问题
- 当前 repo 还没到需要优先优化 prompt cache 命中的阶段

## 9. 验收标准

方案落地后，应满足以下验收标准：

- 主 agent 能明显减少对简单搜索的滥委派。
- 委派 prompt 质量提升，出现更多“目标 + 上下文 + 输出预期”的 briefing。
- explorer 不再试图写文件，worker 不再做无关探索。
- planner 能稳定产出设计方案，verifier 能稳定产出验证结论。
- background subagent 完成后，父 session 能自动感知结果。
- UI 能让用户快速看到子任务类型、状态和 handoff 要点。

## 10. 一句话结论

从第一性原理看，`subagent` 要解决的不是“多开一个 agent”，而是“把不该占用主线程上下文的工作，安全地委派出去并稳定收回来”。  
所以这次优化的正确方向不是先追求更复杂的多 agent 编排，而是先把 `委派决策 + 角色 prompt + 独立运行时 + 回流闭环` 这四件事做扎实。
