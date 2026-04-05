# Claude Code 核心架构与设计分析

## 1. 这篇文档要回答什么

本文基于 Claude Code 源码的阅读结果，聚焦回答四个核心问题：

- Claude Code 的 agent loop 是如何跑起来的
- 它的核心执行引擎由哪些模块组成
- `workspace / session / run / step / task / subagent` 这些概念在代码中如何落位
- 这些概念之间的组织关系，对 `paopaobot2` 有什么直接启发

本文有意不展开外围系统：

- 安全与权限体系
- 沙盒
- MCP 生态本身
- 各类业务性 feature gate

### 可供参考的 Claude Code 源码位置：
    macOs: `/Users/wanghaipeng/github_projects/claude_code_whp/src`
    windows: `D:\githubProjects\claude-code-sourcemap\restored-src\src`

## 2. 先给结论

Claude Code 的核心不是一个巨大的 `AgentManager`，而是一套围绕 transcript 演进的消息驱动执行系统。

可以先压缩成六条判断：

1. `QueryEngine` 是会话级入口，不是内层执行循环。
2. `query.ts` 里的 `queryLoop()` 才是真正的 agent loop。
3. 系统的主骨架是 `session + transcript(message chain)`，不是 `run + step`。
4. 工具调用不是外部副作用，而是 `assistant tool_use -> tool_result -> next turn` 的消息闭环。
5. `task` 是独立的任务管理子系统，不是主 loop 的底层模型。
6. `subagent` 的本质是一条新的 sidechain query，而不是普通后台任务。

从第一性原理看，Claude Code 的本质可以概括为一句话：

**它是一个以 transcript 为执行主链、以 message protocol 为核心契约、通过 compact 和 sidechain 维持长程可运行性的 agent 系统。**

## 3. 核心模块分层

### 3.1 QueryEngine：会话级入口

入口在 `src/QueryEngine.ts`。`submitMessage()` 的职责主要是：

- 接收用户输入
- 组装 system prompt、user context、system context
- 处理 slash command 和输入预处理
- 先把用户消息写入 transcript
- 构造本次 query 所需上下文
- 调用 `query()`
- 将流式结果继续转发给 UI 或 SDK

相关代码：

- [QueryEngine.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/QueryEngine.ts#L209)
- [QueryEngine.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/QueryEngine.ts#L430)
- [QueryEngine.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/QueryEngine.ts#L436)

因此，`QueryEngine` 更像会话协调器，而不是内层循环本身。

### 3.2 queryLoop：真正的 agent loop

核心在 `src/query.ts`。`queryLoop()` 内部维护跨轮次可变状态，例如：

- `messages`
- `toolUseContext`
- `turnCount`
- compaction / recovery 状态
- 当前为何继续的 `transition`

相关代码：

- [query.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts#L203)
- [query.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts#L241)

这个文件才是 Claude Code 的执行内核。

### 3.3 Tool Execution：工具协议流水线

工具系统主要由这几层组成：

- `Tool.ts`：定义工具抽象与返回协议
- `toolExecution.ts`：统一执行单次工具调用
- `toolOrchestration.ts`：非流式工具调度
- `StreamingToolExecutor.ts`：流式工具调度

它的关键不只是“能调用工具”，而是把工具调用统一规范成：

`tool_use -> 校验/权限/hook -> tool.call -> tool_result -> user message`

相关代码：

- [Tool.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/Tool.ts#L321)
- [Tool.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/Tool.ts#L557)
- [toolExecution.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/tools/toolExecution.ts#L337)
- [toolExecution.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/tools/toolExecution.ts#L551)
- [toolExecution.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/tools/toolExecution.ts#L1288)

### 3.4 API / Streaming：消息解析与协议修复层

`src/services/api/claude.ts` 负责把模型流式响应解析成结构化 content blocks，并在真正发请求前做协议修补。

尤其重要的点有：

- `tool_use` 不是等整条回复结束才拿到
- 工具 JSON input 是流式拼接出来的
- 发 API 前会做 `ensureToolResultPairing()` 之类的协议修复

相关代码：

- [claude.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/api/claude.ts#L1298)

这意味着 Claude Code 不是“模型整段输出后再统一解析”，而是 streaming-first 的 loop。

## 4. Agent Loop 是怎么跑起来的

如果把大量健壮性细节拿掉，Claude Code 的主 loop 可以简化成：

1. 取当前消息历史 `messages`
2. 根据上下文窗口做裁剪、compact 或 collapse
3. 把消息和工具定义发给模型
4. 流式接收 assistant content blocks
5. 若出现 `tool_use`，执行对应工具
6. 把结果转成 `tool_result` user message
7. 将新消息追加回 transcript
8. 进入下一轮
9. 若没有 `tool_use`，则结束

对应源码：

- [query.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts#L551)
- [query.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts#L1714)

### 4.1 它如何判断“要不要继续”

Claude Code 一个很务实的工程判断是：

**是否继续下一轮，不主要依赖 stop reason，而主要依赖 assistant 输出里是否真的出现 `tool_use` block。**

源码里甚至直接写了：`stop_reason === 'tool_use' is unreliable`。

相关代码：

- [query.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts#L553)

### 4.2 它为什么是 agent loop，而不是多轮聊天

核心不在“模型能调工具”，而在于：

**工具结果会重新进入消息流，成为下一轮模型输入的一部分。**

也就是说，Claude Code 的闭环是：

`assistant(tool_use) -> tool executor -> tool_result -> assistant(next step)`

而不是“模型输出动作，外部偷偷执行，下轮只给模型看摘要”。

### 4.3 主路径时序图

```mermaid
sequenceDiagram
    autonumber
    actor User as User
    participant QE as QueryEngine
    participant QL as queryLoop
    participant Model as Claude API
    participant Exec as Tool Executor
    participant TS as Transcript

    User->>QE: submitMessage(prompt)
    QE->>TS: append user message
    QE->>QL: query(messages, contexts, tools)

    loop turn N
        QL->>QL: build messagesForQuery
        QL->>Model: send transcript + system prompt + tools
        Model-->>QL: stream assistant blocks

        alt no tool_use
            QL->>TS: append assistant message
            QL-->>QE: final assistant output
            QE-->>User: render response
        else has tool_use
            QL->>TS: append assistant message(tool_use)
            QL->>Exec: execute tool_use blocks
            Exec-->>QL: tool results
            QL->>TS: append tool_result user messages
            QL->>QL: continue next turn
        end
    end
```

## 5. 核心实体如何落位

Claude Code 并没有把 `workspace / session / run / step` 全部建成显式领域对象。它真实的核心实体更接近下面这套。

### 5.1 Workspace / Project：有归属，但不是强实体

Claude Code 没有单独的 `workspace` 领域对象或数据库表，更接近 workspace 的是这些状态：

- `originalCwd`
- `projectRoot`
- `cwd`
- `sessionProjectDir`

相关代码：

- [state.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/bootstrap/state.ts#L45)

持久化时，它把项目映射到：

- `~/.claude/projects/<sanitized-project-path>/`

当前 session transcript 以 `<sessionId>.jsonl` 形式存放在对应项目目录下。

相关代码：

- [sessionStorage.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/sessionStorage.ts#L198)
- [sessionStorage.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/sessionStorage.ts#L436)

结论是：

- Claude Code 有项目归属
- 但没有把 workspace 抽象成强领域实体

### 5.2 Session：顶层运行容器

`sessionId` 是 Claude Code 最核心的一等对象之一。全局状态中明确维护：

- `sessionId`
- `parentSessionId`

会话切换通过 `switchSession()` 原子修改：

- `sessionId`
- `sessionProjectDir`

此外 session 还有一个轻量运行状态：

- `idle`
- `running`
- `requires_action`

相关代码：

- [state.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/bootstrap/state.ts#L100)
- [state.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/bootstrap/state.ts#L456)
- [sessionState.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/sessionState.ts#L1)

因此，Claude Code 的最上层运行容器不是 run，而是 session。

### 5.3 Transcript：真正的主数据结构

Claude Code 的主持久化骨架不是 `run -> step -> tool invocation`，而是 **transcript message chain**。

源码明确区分了消息类型：

- `user`
- `assistant`
- `attachment`
- `system`
- `progress`

其中：

- `user / assistant / attachment / system` 是 durable conversation state
- `progress` 不进入 transcript 主链

相关代码：

- [sessionStorage.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/sessionStorage.ts#L128)
- [logs.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/types/logs.ts#L221)

每条 transcript message 还会带：

- `sessionId`
- `cwd`
- `timestamp`
- `parentUuid`
- `logicalParentUuid`
- `isSidechain`
- 可选 `agentId`
- 可选 `teamName`
- 可选 `promptId`

这意味着 Claude Code 真正的执行主链是：

**session 内维护一条消息链，系统通过不断追加消息来推进执行。**

### 5.4 Run：语义上存在，模型上不是一等实体

Claude Code 没有一个显式的 `Run` 类型，也没有 `runs` 这种持久化中心模型。

最接近 run 的其实是三层语义：

1. 一次 `submitMessage()` 触发的一次 query 生命周期
2. `queryLoop()` 内的一串 turn
3. 一个 sidechain / subagent 的执行链

所以：

- 从语义上它当然有 run
- 但从数据建模上它没有把 run 提升为主实体

### 5.5 Step：没有独立实体，被拆散在消息流里

Claude Code 也没有显式 `step` 模型。

“一步”通常被拆散成这些运行时概念：

- 当前第几轮 `turnCount`
- 某个 assistant content block
- 某个 `tool_use`
- 与之配对的 `tool_result`
- 若干 system / attachment 辅助消息

相关代码：

- [query.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts#L203)
- [query.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts#L551)

所以 Claude Code 的 step 是运行时概念，不是单独持久化实体。

### 5.6 Task：独立子系统，不是执行主轴

Claude Code 有完整任务板能力，但它不是 loop 的底层模型，而是辅助工作拆解与协作的子系统。

任务结构定义在：

- [tasks.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/tasks.ts#L76)

状态包括：

- `pending`
- `in_progress`
- `completed`

模型通过工具访问任务系统：

- `TaskCreate`
- `TaskList`
- `TaskGet`
- `TaskUpdate`

相关代码：

- [tasks.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/tasks.ts#L69)
- [tasks.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/tasks.ts#L190)
- [TaskCreateTool.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/TaskCreateTool/TaskCreateTool.ts#L48)
- [TaskListTool.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/TaskListTool/TaskListTool.ts#L33)

它的设计边界非常清楚：

- loop 负责推进思考与行动
- task 负责表达工作结构与协作关系

### 5.7 Subagent / Sidechain：多执行流组织方式

Claude Code 的多 agent 不是通过 `run -> child run` 表达，而是通过：

- 主 session transcript
- 子 agent transcript sidechain
- sidecar metadata

子 agent transcript 路径与 metadata 相关代码：

- [sessionStorage.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/sessionStorage.ts#L247)
- [sessionStorage.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/sessionStorage.ts#L262)

metadata 至少包括：

- `agentType`
- `worktreePath`
- `description`

因此，Claude Code 的并发与分叉执行流，是建立在 sidechain transcript 上的，而不是建立在 run 表和 step 表上。

## 6. Claude Code 的组织关系

如果把核心结构压缩成一张抽象图，大致是：

```text
Project(CWD)
  -> Session
    -> Transcript(Message Chain)
      -> Turn
        -> Assistant text / tool_use
        -> Tool execution
        -> tool_result message
        -> Next turn

Session
  -> Task List
    -> Task

Session
  -> Subagent Sidechains
```

最核心的主轴只有一条：

**Session -> Transcript -> Turn -> ToolUse -> ToolResult -> Next Turn**

### 6.1 实体关系图

```mermaid
flowchart TD
    Project["Project / CWD"] --> Session["Session"]
    Session --> Transcript["Transcript Message Chain"]
    Session --> SessionState["Session State<br/>idle / running / requires_action"]
    Session --> TaskList["Task List"]
    Session --> Sidechains["Subagent Sidechains"]

    Transcript --> Turn["Turn"]
    Turn --> AssistantMsg["Assistant Message"]
    Turn --> UserMsg["User Message"]
    Turn --> SystemMsg["System / Attachment Message"]

    AssistantMsg --> ToolUse["tool_use block"]
    ToolUse --> ToolExec["Tool Execution"]
    ToolExec --> ToolResult["tool_result message"]
    ToolResult --> Transcript

    TaskList --> Task["Task"]
    Task --> TaskStatus["status / owner / blockedBy / blocks"]

    Sidechains --> AgentTranscript["Agent Transcript"]
    Sidechains --> AgentMeta["Agent Metadata"]
```

## 7. Message Protocol 才是底层契约

如果说前面解释了 Claude Code 的“骨架”，那么真正的底层契约不是 `run/step`，而是 `message/transcript` 协议。

### 7.1 工具调用本身就是消息协议的一部分

Claude Code 的工具调用不是“消息外的一次 RPC”，而是消息协议本身的一部分：

- `assistant.message.content` 中包含 `tool_use`
- `user.message.content` 中包含 `tool_result`

`Tool.ts` 里这层边界非常清楚：

- `call()` 负责真正执行工具
- `mapToolResultToToolResultBlockParam()` 负责映射模型可消费的 `tool_result`
- `renderToolResultMessage()` 负责 UI 展示

相关代码：

- [Tool.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/Tool.ts#L321)
- [Tool.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/Tool.ts#L557)

这里有一个重要设计：

- 模型协议层和 UI 展示层是分开的

### 7.2 tool_result 配对是硬约束，不是最佳实践

Claude Code 在真正发 API 前会强制做 `ensureToolResultPairing()`，修复 `tool_use / tool_result` 不匹配问题。

相关代码：

- [claude.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/api/claude.ts#L1298)

这件事的含义很大：

- transcript 不是“只要大概有记录就行”
- 它必须满足 Messages API 的结构约束
- 本地消息链本身就尽量贴近模型协议

### 7.3 消息归一化是独立子系统

Claude Code 不是把 transcript 原样丢给模型，而是在 API 调用前做一套编译式整理：

1. transcript 归一化
2. API payload 编译
3. 协议修复

这套链路至少包含：

- 拆分或合并消息 block，恢复稳定顺序
- 过滤 `progress`、大部分 `system`、`isVirtual` 消息
- 调整 attachment、assistant、tool_result 的邻接关系
- 合并 provider 不接受的连续 user turn
- 修补 orphan / duplicate / missing `tool_result`

结论是：

`transcript -> normalized transcript -> API-safe payload -> model`

而不是简单的 `transcript -> model`。

## 8. Transcript 持久化与恢复

Claude Code 的恢复逻辑不是“从数据库恢复 session 对象”，而是：

**从 transcript 重建一个可继续执行的对话现场。**

### 8.1 先写用户消息，再进 loop

`QueryEngine.submitMessage()` 在进入 query loop 前，就先把用户消息写入 transcript。

相关代码：

- [QueryEngine.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/QueryEngine.ts#L436)

设计意义很直接：

- 即使进程在 API 返回前被杀掉
- transcript 里也已经有这条用户输入
- session 仍可 resume

### 8.2 durable source of truth 是事件链，不是快照

`sessionStorage` 本质上承担了这些角色：

- append-only transcript store
- session metadata store
- sidechain store
- compact / snip replay engine
- resume reconstruction engine

它持久化的核心不是 session snapshot，而是一条条带 parent 关系的消息事件。

### 8.3 写盘时维护的是“消息图”，不是数组顺序

Claude Code 持久化时会给消息补齐现场元数据，并维护：

- `parentUuid`：物理链
- `logicalParentUuid`：逻辑前驱

tool result 还能根据来源 assistant 重新挂回对应链路。

这说明写盘时维护的是消息图结构，而不是单纯数组顺序。

### 8.4 恢复是“读取 + 修复 + 重建”

恢复时，Claude Code 会主动做 message 级修复，例如：

- 迁移旧 attachment 类型
- 过滤 unresolved tool uses
- 过滤 orphaned thinking-only assistant messages
- 过滤 whitespace-only assistant messages
- 必要时补 synthetic assistant sentinel

相关代码：

- [conversationRecovery.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/conversationRecovery.ts#L131)
- [conversationRecovery.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/conversationRecovery.ts#L181)
- [sessionRestore.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/sessionRestore.ts#L76)
- [sessionRestore.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/sessionRestore.ts#L121)

所以它的恢复不是“反序列化一个对象”，而是：

`load transcript -> repair transcript -> rebuild executable state`

### 8.5 主链恢复依赖 parent graph，而不是文件顺序

恢复 conversation chain 时，Claude Code 是从 leaf message 沿 `parentUuid` 回溯，再反转得到 root -> leaf 的链。

这也是为什么它能容忍：

- side branches
- parallel tool use
- compact boundary
- orphan recovery

源码甚至明确承认 transcript 拓扑可能是 DAG，因此还需要补回 orphaned parallel tool results。

## 9. Compact / Microcompact / Context Collapse

Claude Code 的上下文管理不是单一 compact，而是分层体系。

### 9.1 三层上下文管理

从 `query.ts` 与 `services/compact/*` 看，Claude Code 至少有三层机制：

1. `microcompact`
2. `compact`
3. `context collapse`

相关代码：

- [query.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts#L412)
- [query.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts#L428)
- [autoCompact.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/compact/autoCompact.ts#L241)

### 9.2 microcompact：优先裁剪 tool results

`microCompact.ts` 展示得很清楚：

- 它只处理特定工具
- 核心动作是清空旧 tool result 的大块内容
- 目标是尽量保留结构，只缩小体积

相关代码：

- [microCompact.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/compact/microCompact.ts#L38)
- [microCompact.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/compact/microCompact.ts#L221)

背后的思路是：

- 先不破坏对话骨架
- 先把最重的工具结果变轻
- 尽量让 loop 继续工作

### 9.3 compact：带 boundary 的逻辑截断

Claude Code 不只是生成 summary，还会显式生成：

- `compact_boundary`
- `microcompact_boundary`

并且之后的 query 默认只取最近 boundary 之后的消息切片。

相关代码：

- [messages.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/messages.ts#L4528)
- [messages.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/messages.ts#L4555)
- [messages.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/messages.ts#L4637)

它的本质是：

- 历史仍然保留
- 模型视图被缩短
- resume 仍有全量恢复线索

### 9.4 context collapse：模型视图与 REPL 历史分离

`query.ts` 里对 context collapse 的说明很关键：

- collapsed view 是 read-time projection
- summary 不直接进 REPL 历史数组
- summary 存在单独 collapse store

这意味着 Claude Code 开始显式区分：

- 用户看到的历史
- 模型当前看到的历史投影视图

## 10. Subagent / Sidechain 的真实设计

Claude Code 的子代理不是一个“特殊工具执行器”，而是一条被完整纳入 transcript 体系的独立 query chain。

### 10.1 默认策略是隔离，不是共享

`createSubagentContext()` 的默认策略非常明确：

- `readFileState` 默认 clone
- `abortController` 默认创建 child controller
- 各类 mutable collections 重新创建
- `setAppState` 默认 no-op

相关代码：

- [forkedAgent.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/forkedAgent.ts#L345)
- [forkedAgent.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/forkedAgent.ts#L379)

这说明 Claude Code 的子代理设计原则是：

**默认隔离，按需共享。**

### 10.2 AgentTool 的本质：创建并调度一条新的 sidechain query

`AgentTool` 表面上像“启动一个 agent”的普通工具，实际上是整个多执行流体系的入口。

它既能走：

- 同步 foreground agent
- 异步 background agent
- teammate / swarm agent
- fork-subagent path
- worktree isolation path

相关代码：

- [AgentTool.tsx](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/AgentTool.tsx#L88)
- [AgentTool.tsx](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/AgentTool.tsx#L620)
- [AgentTool.tsx](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/AgentTool.tsx#L678)
- [AgentTool.tsx](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/AgentTool.tsx#L766)
- [AgentTool.tsx](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/AgentTool.tsx#L861)

它最值得注意的点是：

- sync / async 共用同一套 sidechain 机制
- 同一个 agent 执行流甚至可以中途转后台

### 10.3 runAgent 的本质：构造新的 query 环境

`runAgent()` 做的核心事情不是“调用另一个工具”，而是：

- 解析 agent 的 model / prompt / permission mode
- 构建 agent 专属 `ToolUseContext`
- 装配 agent 的工具池
- 生成自己的 `systemPrompt / userContext / systemContext`
- 初始化 sidechain transcript
- 然后再调用 `query()`

相关代码：

- [runAgent.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/runAgent.ts#L260)
- [runAgent.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/runAgent.ts#L620)
- [runAgent.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/runAgent.ts#L700)
- [runAgent.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/runAgent.ts#L735)
- [runAgent.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/runAgent.ts#L744)

所以 `subagent` 在底层上是：

**一个新的 query loop，只是挂在当前 session 的 sidechain 下。**

### 10.4 Sidechain 的持久化边界很清楚

Claude Code 的子代理不是“主 session 下的一些附属进度对象”，而是：

- 每个 agent 有自己的 transcript
- transcript 之外再配一份恢复所需的 metadata

这使得 inspect、resume、share 的边界都更清楚。

## 11. Tool Execution 的完整生命周期

前面提过工具调用是协议流水线，这里把它展开得更完整一些。

### 11.1 runToolUse：工具协议入口

`runToolUse()` 的第一步不是调用函数，而是：

- 从 registry 查找工具
- 处理 alias / deprecated tool name
- 如果工具不存在，返回结构化 `tool_result error`

相关代码：

- [toolExecution.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/tools/toolExecution.ts#L337)

这意味着无论成功还是失败，最终都必须回到消息协议里。

### 11.2 checkPermissionsAndCallTool：统一生命周期管理器

`checkPermissionsAndCallTool()` 串起了整个工具执行生命周期：

1. 输入 schema 校验
2. 工具级 `validateInput`
3. pre-tool hooks
4. permission decision
5. 真正调用 `tool.call()`
6. 结果映射成 `tool_result`
7. post-tool hooks
8. 返回消息更新

相关代码：

- [toolExecution.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/tools/toolExecution.ts#L551)

因此，tool execution 在 Claude Code 中不是单次函数调用，而是一个完整的协议生命周期管理器。

### 11.3 工具输出分为模型层和持久化层

工具执行成功后，Claude Code 会：

1. 先调用 `tool.mapToolResultToToolResultBlockParam()`
2. 再通过 `processToolResultBlock()` 一类处理做大结果持久化、裁剪等
3. 最终构造成 `createUserMessage({ content: [tool_result, ...] })`

相关代码：

- [toolExecution.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/tools/toolExecution.ts#L1288)
- [toolExecution.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/services/tools/toolExecution.ts#L1381)

这条链条是：

`raw result -> model-facing tool_result block -> persistence/size processing -> user message`

### 11.4 工具还能协议化修改上下文

`ToolResult<T>` 里除了 `data`，还允许返回：

- `newMessages`
- `contextModifier`
- `mcpMeta`

相关代码：

- [Tool.ts](/Users/wanghaipeng/github_projects/claude_code_whp/src/Tool.ts#L321)

关键点在于：

- 工具可以修改上下文
- 但这种修改是协议化的
- 不是任意直接 mutate 全局 runtime

### 11.5 失败也必须进入消息闭环

无论是：

- schema 校验失败
- validateInput 失败
- permission deny
- 执行抛错

Claude Code 最终都会返回结构化 `tool_result error message`，而不是只把异常抛给外层。

这再次说明，它关心的不是“工具是否成功”，而是：

**任何结果都必须进入消息闭环。**

## 12. Claude Code 的关键设计取舍

### 12.1 它选择 message-native，而不是 run-native

很多 agent 系统优先设计：

- task
- run
- step
- tool invocation

Claude Code 则反过来：

- 先把 transcript 做成唯一执行主链
- 其他结构尽量附着在消息链或 session metadata 上

这样做的优点是：

- 恢复能力强
- replay 能力强
- sidechain 更自然
- 模型协议和本地存储更统一

代价是：

- 做结构化执行分析不如显式 run/step 直观
- 前端若想强依赖执行图，需要额外从消息流中推导

### 12.2 它把工具结果视为“下一轮上下文”，不是内部状态

这是 Claude Code 能持续行动的核心设计：

- 工具执行后的结果不偷偷写入 runtime store
- 而是显式回流到 transcript
- 模型看到的是完整过程，而不是被截断后的摘要

### 12.3 它把 task 设计成规划层，而不是执行层

Claude Code 里 task 用于：

- 工作拆解
- owner 分配
- block 关系表达

但它不是主状态机。这个边界非常重要。

## 13. 对 paopaobot2 的直接启发

如果把 Claude Code 映射到当前项目，最直接的启发如下。

### 13.1 你现有的 `run/step` 有价值，但 transcript 还不够强

`paopaobot2` 已经有：

- `workspace`
- `session / conversation`
- `task`
- `run`
- `step`

这比 Claude Code 更结构化。问题不是结构太多，而是：

**transcript 还没有成为真正的一等主链。**

### 13.2 真正该学的是“消息闭环”

Claude Code 最强的不是“有 query loop”，而是：

- assistant / tool / tool_result 严格消息化
- session 恢复围绕 transcript 展开
- sidechain 也仍然是 transcript

### 13.3 task 不应替代 step

Claude Code 的经验说明：

- `task` 适合做任务管理、协作和拆解
- `step` 适合做执行追踪

二者不要混成一个模型。

### 13.4 run/step 不必删除，但不应再是唯一真相源

更合理的路线不是照搬 Claude Code，也不是坚持现有 run/step-first，而是：

- transcript 作为唯一执行主链
- run/step 作为结构化索引层、观察层、调试层

也就是说：

**run/step 更像 projection，transcript 才是真正的 source of truth。**

### 13.5 如果继续演进，建议优先级如下

建议按这个顺序推进：

1. 统一 `assistant / user / system / attachment / tool_result` 消息协议
2. 让 transcript 成为主链
3. 把 `run/step` 改造成 transcript 的结构化投影
4. 补齐消息归一化、API payload 编译、协议修复
5. 再做 compact / microcompact / collapse
6. 最后再做 subagent sidechain

这比一上来先做多 agent 更稳，因为多 agent 最终依赖的仍然是：

- 上下文继承是否一致
- tool_result 能否稳定回流
- transcript 是否可恢复

## 14. 结论

Claude Code 的核心设计可以压缩成三句话：

1. 顶层容器是 `session`，不是 `run`。
2. 核心骨架是 `transcript message chain`，不是 `step table`。
3. agent loop 的闭环由 `assistant tool_use -> tool_result -> next turn` 构成。

如果问 Claude Code 里“类似 workspace、session、run、step 的东西有哪些”，更准确的回答是：

- `workspace`：弱实体，主要体现为 project / cwd 归属
- `session`：强实体，是顶层运行容器
- `run`：有语义，但不是显式一等模型
- `step`：有语义，但分散在 turn / tool_use / tool_result / system messages 中
- `task`：独立子系统，用于工作拆解与协作
- `subagent sidechain`：多执行流组织方式

对 `paopaobot2` 来说，最值得借鉴的不是把表结构改得更复杂，而是把执行内核重心从“任务执行器”转向“query chain runtime”：

- transcript 负责可恢复、可继续执行
- run/step 负责可观察、可调试、可运营

这是比“照搬 Claude Code”更可落地的方向。
