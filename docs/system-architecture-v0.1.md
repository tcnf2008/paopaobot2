# 泡泡Bot 系统架构文档 v0.1

## 1. 文档目标

本文档定义 `paopaobot` 的第一版系统架构，作为产品设计、工程拆分、代码实现和后续演进的统一基线。

本文档同时承担主设计文档职责。

固定约束：

- 本文档必须始终指向当前有效的子设计文档
- 新增关键子设计文档时，必须同步更新本文档
- 子设计文档的关键决策发生变化时，必须同步回写本文档
- 本文档是总体设计入口，子设计文档负责各专题细化

当前子设计文档：

- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)
- [Artifact 与 Tool Result Persistence 机制 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/artifact-and-tool-result-persistence-v0.1.md)
- [Memory 存储机制 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/memory-storage-v0.1.md)
- [桌面端信息架构 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/desktop-information-architecture-v0.1.md)
- [MVP UI 页面清单与关键流 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/mvp-ui-page-list-and-flows-v0.1.md)
- [Runtime API 与 Event Contract v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/runtime-api-and-event-contract-v0.1.md)
- [Task 生命周期与状态机 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/task-lifecycle-and-state-machine-v0.1.md)

本文档聚焦的问题是：

- 参考 Claude Code 的 Agent 能力，设计一款当前可落地的通用数字助理 Agent
- 首个可用版本优先服务本地个人用户和开发者场景
- 产品入口优先采用桌面 App，而不是 CLI
- MVP 阶段基本忽略复杂安全体系，只保留少量硬编码的高危破坏操作拦截

非目标：

- 不追求第一版即达到开放世界全自动 Agent
- 不追求第一版即支持复杂团队协作、云端多租户、细粒度权限平台
- 不追求第一版即覆盖全部第三方 SaaS 和全部自动化场景

## 2. 执行摘要

### 2.1 产品判断

`paopaobot` 第一阶段应优先做成桌面 App，而不是 CLI 产品。

原因：

1. 通用数字助理的核心不是命令行交互，而是持续任务执行、可视化状态、通知回流、浏览器操作和人工审批。
2. 编码能力虽然天然适合 CLI，但浏览器自动化、收件箱、任务看板、审批、截图和任务追踪更适合桌面容器。
3. 桌面 App 可以天然承载本地文件系统、终端、浏览器登录态和长期后台进程。
4. 未来如果底层 Runtime 独立，CLI 仍然可以作为调试入口补上；反过来从 CLI 演进到桌面 App，信息架构会更别扭。

结论：

- 产品入口：桌面 App
- 技术内核：独立 Assistant Runtime
- CLI 角色：后续作为开发调试壳，而不是当前主产品

### 2.2 核心定位

`paopaobot` 不是一个“会聊天的大模型壳”，而是一个以任务为中心、以 `agent harness` 为执行内核、以消息轨迹驱动执行、以工具为行动边界、以记忆为增强层的人机协作数字助理系统。

这里的 `agent harness` 指包在模型与工具外面的运行壳，负责把：

- prompt
- tools
- memory
- state machine / workflow
- validation
- retries
- safety
- observability

串成一个可控闭环。

其中最关键的设计判断是：

- agent 的核心不是 planning 文本，而是可持续推进的 action loop
- Claude Code 风格的本质不是多一层“规划器”，而是把 `assistant/tool` 消息轨迹作为执行真相源
- `TaskRun`、`TaskStep`、`ToolInvocation`、`Artifact` 都是对这条消息轨迹的控制投影和证据投影，不应反过来替代消息轨迹本身

它要完成的核心闭环是：

`用户目标 -> harness 组装上下文 -> assistant turn -> tool use -> tool result -> assistant turn -> validation / commit -> 异步继续或回到用户`

### 2.3 MVP 定义

MVP 的目标不是“万能”，而是“稳定完成一批高价值任务”。

MVP 核心能力：

- 本地聊天交互
- 任务创建、跟踪、恢复
- 文件系统、终端、代码搜索、Git 工具
- 简单记忆系统
- 后台任务和定时任务
- 少量专用 Agent 的协作
- 最小危险操作拦截

MVP 不做：

- 完整权限系统
- 企业级安全隔离
- 大规模多 Agent Swarm
- 复杂云端调度
- 多人实时协作
- 浏览器自动化执行能力

## 3. 产品原则

### 3.1 第一性原理

从第一性原理看，数字助理系统的本质不是“回答问题”，而是“代表用户完成目标导向的工作”。因此系统必须具备以下一等能力：

- 理解目标，而不只是响应 prompt
- 将目标转化为任务，而不只是生成文本
- 调用外部能力，而不只是做语言推理
- 保持状态，而不只是单轮对话
- 能异步继续，而不要求用户一直盯着
- 在关键节点回到用户面前确认或汇报

### 3.2 设计原则

1. 大处着眼，小处着手：底层按通用 Agent OS 设计，首版只实现最关键闭环。
2. Harness 优先：所有执行都必须由 harness 驱动，不允许把 prompt、tool calling、校验、重试分散在多个平级模块里各自为政。
3. 任务优先：聊天只是入口，任务才是主对象。
4. Runtime 独立：UI 与 Agent Runtime 解耦，避免以后重构。
5. 工具驱动：Agent 的能力边界由工具系统决定，而不是靠 prompt 幻觉。
6. 消息真相源优先：`assistant/tool` transcript 是执行真相源；step、summary、artifact 只是投影，不是主事实。
7. 记忆克制：只保存未来会影响决策的信息，并由 harness 决定何时读取、何时写入。
8. 异步优先：默认支持后台运行、恢复和通知。
9. 安全最小化但不失控：MVP 忽略复杂安全机制，但硬编码阻断极高危破坏动作。

## 4. 为什么是桌面 App 优先

### 4.1 CLI 的优点

- 适合编码场景
- 启动快，开发快
- 与 shell、git、文件操作天然贴合

### 4.2 CLI 的不足

- 不适合做任务看板、审批、Inbox、截图、通知
- 浏览器自动化过程不直观
- 长任务、后台任务、多任务切换体验弱
- 普通用户学习成本高

### 4.3 桌面 App 的优势

- 可同时承载聊天、任务列表、日志、浏览器状态和产物面板
- 可自然提供批准/拒绝、暂停/恢复、重试等 UI
- 适合长期驻留和系统通知
- 更接近“数字助理”而不是“终端工具”

### 4.4 关键取舍

桌面 App 只是产品外壳，不能把核心逻辑写死在 Electron Renderer 里。

正确做法：

- 桌面层负责交互、展示和本地集成
- Assistant Runtime 作为独立进程负责 Agent、任务、工具和记忆
- 桌面层优先通过本地 IPC 调 Runtime
- IPC 之上固定采用 `命令 RPC + 事件流推送` 契约

这样未来可以补：

- CLI 调试入口
- Headless 后台运行
- 远程 Worker
- Web 控制台

## 5. 总体架构

整体采用以 `Assistant Runtime + Agent Harness` 为中心的分层架构：

```text
┌──────────────────────────────────────────────┐
│                Desktop App                   │
│ Chat / Tasks / Inbox / Artifacts             │
│ + Workspace Switcher / Settings Entry        │
└──────────────────────┬───────────────────────┘
                       │ IPC / Local API
┌──────────────────────▼───────────────────────┐
│             Assistant Runtime                 │
│ Session / Scheduler / Event API               │
└──────────────────────┬───────────────────────┘
                       │
┌──────────────────────▼───────────────────────┐
│               Agent Harness                   │
│ Context / Message Loop / State Machine        │
│ Validation / Retry / Safety / Observability   │
└───────┬──────────────────┬───────────────────┘
        │                  │
┌───────▼────────┐  ┌──────▼──────────────────┐
│ Capability Bus │  │ Memory + State Store    │
│ Tools / Skills │  │ Tasks / Runs / Memories │
└───────┬────────┘  └──────┬──────────────────┘
        │                  │
┌───────▼──────────────────▼───────────────────┐
│ File / Shell / Git / Browser / Web / SaaS    │
└──────────────────────────────────────────────┘
```

系统由五层组成：

1. Desktop App Layer
2. Assistant Runtime Layer
3. Agent Harness Layer
4. Capability + Memory & State Layer
5. Integration Layer

## 6. 核心模块设计

### 6.1 Desktop App Layer

推荐技术选型：

- `Electron + React + TypeScript`
- 状态管理可先用 `Zustand`
- UI 组件初期自定义为主，避免引入过重设计系统

桌面端核心界面：

1. Chat
- 用户提出目标
- 展示 Agent 思考摘要、工具动作、执行结果
- 每条用户消息最多关联一个主任务卡片

2. Tasks
- 任务列表
- 当前状态
- 重试、暂停、恢复
- 定时任务作为任务来源和筛选维度之一并入该视图

3. Inbox
- 异步任务完成通知
- 失败告警
- 系统信息提醒

4. Artifacts
- 代码 diff
- 文档
- 报告
- 执行产物预览

5. Global App Chrome
- 当前工作区展示
- 切换工作区
- 首次启动选择/打开工作区空状态
- `Settings` 轻量入口

第一版 MVP 不做独立 `Approvals` 页面。

桌面端信息架构详见：

- [桌面端信息架构 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/desktop-information-architecture-v0.1.md)

### 6.2 Assistant Runtime Layer

`Assistant Runtime` 仍然是系统核心，但它不应再被表述成 `Query Engine / Task Engine / Agent Orchestrator` 的松散拼装。

正确边界是：

- `Assistant Runtime` 负责进程级托管、命令入口、事件出口、调度和工作区会话
- `Agent Harness` 负责真正驱动一次任务从上下文装配到执行、校验、重试、持久化和恢复

Runtime 子模块：

1. `Session Manager`
- 管理对话会话
- 管理当前工作区
- 跟踪当前活跃任务

2. `Runtime API`
- 接收桌面端命令
- 输出流式事件
- 提供快照读取接口

3. `Scheduler`
- 支持定时任务
- 支持事件触发任务
- 负责把触发结果投递给 harness

4. `Workspace Runtime Services`
- 模型网关
- 事件总线
- 日志与配置

### 6.2.1 Agent Harness Layer

`Agent Harness` 是本系统真正的执行内核。

它不是 prompt 本身，也不只是 tool calling，而是负责把模型、工具、状态、记忆和外部世界串成一个可恢复、可观测、可约束的闭环。

Harness 子模块：

1. `Task Intake`
- 将用户目标、定时触发或系统触发标准化为可执行任务
- 判断直接执行、继续当前循环还是转后台

2. `Context Builder`
- 读取 conversation transcript、task、workspace、memory、artifact 等最小必要上下文
- 控制上下文预算，避免把历史和大结果无脑塞给模型

3. `Loop Controller`
- 驱动单轮或多轮 `assistant turn -> tool use -> tool result -> next turn`
- 管理模型回合、工具调用、子 Agent 调度与循环终止条件
- 明确何时结束、何时继续、何时挂起

4. `Validation Gate`
- 在关键阶段验证目标是否达成
- 决定返回成功、进入重试、转人工关注还是继续执行
- 不把“再总结一次”当作主回答生成机制

5. `Retry & Recovery Manager`
- 管理超时、失败重试和 backoff
- 持久化 checkpoint
- 支持进程中断后基于 transcript 与 checkpoint 恢复执行

6. `Safety Guard`
- 在执行前和关键工具调用前做最小安全检查
- 对高危动作直接拦截，不把最终裁决下放给 Agent prompt

7. `Commit Pipeline`
- 统一负责写 `TaskRun` / `TaskStep` / `ToolInvocation` / `Artifact` / `Memory`
- 确保“验证通过后的结果”和“执行证据”都能被持久化

8. `Observability Sink`
- 产出事件流、结构化日志、运行指标和失败诊断信息
- 为 UI、恢复逻辑和后续调试提供统一事实来源

Runtime 与桌面端之间的最小命令集、事件集和 payload 结构，详见：

- [Runtime API 与 Event Contract v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/runtime-api-and-event-contract-v0.1.md)

### 6.3 Capability Layer

该层统一管理系统的“行动能力”。

关键边界：

- Tool、Skill、Connector 都只暴露能力，不负责自行驱动任务闭环
- 对工具的选择、调用、重试、结果缩略、Artifact 落盘和后续验证，全部由 harness 控制
- UI 不直接调用工具；工具只通过 Runtime 中的 harness 进入执行链路

相关子设计文档：

- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)
- [Artifact 与 Tool Result Persistence 机制 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/artifact-and-tool-result-persistence-v0.1.md)

能力按 Tool 抽象，每个 Tool 必须具备：

- `name`
- `description`
- `inputSchema`
- `execute()`
- `isReadOnly`
- `isDestructive`
- `isConcurrencySafe`
- `requiresApproval`
- `timeoutMs`
- `resultLimit`

#### 6.3.1 Claude Code 工具复用策略

对于 Claude Code 已经成熟且适合当前产品的内置工具，`paopaobot` 在 MVP 阶段采用“兼容复用”策略：

- 优先复用 Claude Code 的 `tool 名称`
- 优先复用 Claude Code 的 `接口协议`
- 优先复用 Claude Code 的 `主体功能`
- 移除当前不需要的复杂安全、权限、审批、分类器和 hook 体系

MVP 保留的 Claude 风格 Tool 元信息：

- `name`
- `aliases`
- `inputSchema`
- `call()`
- `isConcurrencySafe()`
- `isReadOnly()`
- `isDestructive()`
- `maxResultSizeChars`
- `description()`

固定命名决策：

- Runtime、数据库、事件流和 UI 中展示的 `tool_name` 一律使用 Claude 风格 canonical 名称
- 第一批 canonical 名称固定为：`Read`、`Edit`、`Write`、`Bash`、`Grep`、`Glob`、`WebFetch`、`WebSearch`
- `TaskCreate`、`TaskGet`、`TaskUpdate`、`TaskList`、`TaskStop`、`TodoWrite`、`Skill`、`CronCreate`、`CronDelete`、`CronList` 也继续沿用该风格
- 不再把 `file.read`、`shell.exec`、`web.fetch` 这类 namespace 风格名称作为系统主名称
- 如实现层需要模块化命名，可在代码内部使用 `implementationKey` 或模块路径，但不进入持久化主字段

MVP 明确剥离或弱化的部分：

- 复杂 `checkPermissions`
- 多来源 allow/deny rule
- transcript classifier
- hook 驱动的安全前后置流程
- 企业级权限冒泡与审批桥接

MVP 仍保留的最小保护：

- Bash 类工具上的高危命令硬编码拦截
- 工作区外批量破坏操作拦截

MVP 第一批优先复用的 Claude Code Tool 名称：

- `Read`
- `Edit`
- `Write`
- `Glob`
- `Grep`
- `Bash`
- `WebFetch`
- `WebSearch`
- `Agent`
- `TaskCreate`
- `TaskGet`
- `TaskUpdate`
- `TaskList`
- `TaskStop`
- `TodoWrite`
- `Skill`
- `CronCreate`
- `CronDelete`
- `CronList`

第二版 MVP 中新增但不强求 Claude 完全兼容的工具：

- `BrowserOpen`
- `BrowserClick`
- `BrowserType`
- `BrowserWait`
- `BrowserExtract`
- `BrowserScreenshot`

第一版 MVP 内置 Tool：

1. 本地工具
- `Read`
- `Write`
- `Edit`
- `Grep`
- `Glob`
- `Bash`
- `GitStatus`
- `GitDiff`
- `GitCommit`

2. 网络工具
- `WebSearch`
- `WebFetch`

3. 系统工具
- `TaskCreate`
- `TaskUpdate`
- `TaskList`
- `MemoryWrite`
- `MemorySearch`
- `ArtifactSave`

第二版 MVP 预留浏览器工具：

- `browser.open`
- `browser.click`
- `browser.type`
- `browser.wait`
- `browser.extract`
- `browser.screenshot`

扩展方式：

- 内置 Tools
- Skills
- MCP Connectors
- Plugin

### 6.4 Memory & State Layer

MVP 不建议一开始做“全量向量记忆中心”。

相关子设计文档：

- [Memory 存储机制 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/memory-storage-v0.1.md)
- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)

建议采用分层记忆：

1. `Session Memory`
- 当前对话上下文
- 当前执行中的任务状态

2. `Task Memory`
- 某个任务的执行摘要
- 已生成产物
- 失败原因和重试记录

3. `User Memory`
- 用户偏好
- 常用目录
- 输出习惯
- 沟通偏好

4. `Workspace Memory`
- 项目约束
- 技术栈
- 常见命令
- 仓库约定

5. `Procedure Memory`
- 可复用工作流
- 成功执行过的流程模板

对 harness 的约束：

- Memory 的读取由 `Context Builder` 决定，避免 Agent 任意扩 context
- Memory 的写入由 `Commit Pipeline` 在验证后统一执行
- 未经验证的临时猜测、长链思维和噪音日志不进入长期 Memory

状态存储建议：

- MVP：`SQLite`
- 后续：`Postgres`

对象存储建议：

- 本地文件系统保存 Artifact
- 数据库存元数据和索引

### 6.4.1 本地专有目录布局

`paopaobot` 应使用固定的本地专有目录作为应用数据根目录：

- `~/.paopao/`

该目录用于存放数据库、配置、会话、Artifact、通用大结果、浏览器状态和运行日志，不用于存放用户项目源码。

推荐初版结构：

```text
~/.paopao/
  app.db
  config/
    settings.json
    profiles.json
  artifacts/
    tasks/
      {task_id}/
        {artifact_id}.json
        {artifact_id}.txt
        {artifact_id}.png
        {artifact_id}.patch
  tool-results/
    {tool_use_id}.txt
    {tool_use_id}.json
  sessions/
    {conversation_id}/
      transcript.jsonl
      state.json
  memory/
    user/
    workspace/
    procedure/
  browser/
    profiles/
    downloads/
    traces/
  logs/
    runtime.log
    worker.log
  tmp/
```

约束：

- SQLite 数据库固定存放于 `~/.paopao/app.db`
- 通用大结果一律优先落盘到 `~/.paopao/tool-results/` 或 `~/.paopao/artifacts/`
- 数据库只保存文件引用、元数据和索引
- `tmp/` 可清理，`artifacts/` 和 `tool-results/` 视为持久化目录

### 6.5 Integration Layer

第一版 MVP 先接以下能力：

- 本地文件系统
- 本地 shell
- Git
- HTTP/Web 搜索

第二版 MVP 再接：

- Playwright 浏览器
- Browser Worker
- 浏览器 Artifact

后续阶段再接：

- GitHub
- 飞书
- 邮件
- 日历
- Notion

## 7. Agent 体系设计

MVP 不做大规模 Agent swarm，只保留少量高价值角色。

这里要明确：

- `Agent` 不是系统的驱动者，`harness` 才是驱动者
- `Agent` 更像是被 harness 选中的执行 profile / 策略单元
- 多 Agent 只是 harness 的一种执行手段，不是额外再套一层独立运行时

### 7.1 Agent 角色

1. `Coordinator`
- 理解用户目标
- 决定直接执行还是先计划
- 创建任务并编排子 Agent

2. `Research Agent`
- 只读
- 搜索代码、文档、网页、上下文
- 负责收集事实，不负责修改

3. `Operator Agent`
- 真正执行工具操作
- 写文件、跑命令、操作浏览器、调用外部系统

4. `Verifier Agent`
- 检查结果是否达成目标
- 编码场景跑测试或检查 diff
- 浏览器场景检查页面状态和产物

### 7.2 Agent 定义

每个 Agent 应定义为结构化配置，而不是单独 prompt 文本。

建议字段：

```ts
type AgentDefinition = {
  id: string
  name: string
  role: string
  systemPrompt: string
  model: string
  tools: string[]
  disallowedTools?: string[]
  memoryScopes: ("session" | "user" | "workspace" | "task")[]
  maxTurns?: number
  background?: boolean
}
```

补充约束：

- AgentDefinition 只描述“该角色怎么思考、能用什么工具、能看到哪些记忆”
- 不负责决定状态迁移、重试策略、Artifact 持久化和最终成功判定
- 上述控制权统一属于 harness

### 7.3 编排原则

- 默认由 `Coordinator` 接收用户请求
- 研究类问题优先派给 `Research Agent`
- 执行类问题由 `Operator Agent` 完成
- 结果重要或动作复杂时自动触发 `Verifier Agent`
- 不允许 Agent 之间无限递归调用
- 任何子 Agent 的创建、终止、重试和结果采纳，都必须由 harness 记录并裁决

## 8. 任务系统设计

任务是整个系统的一等公民。

### 8.1 任务状态机

建议任务状态：

- `draft`
- `planned`
- `queued`
- `running`
- `waiting_user`
- `blocked`
- `succeeded`
- `failed`
- `cancelled`

这些状态是 Runtime 原始状态，不直接等同于桌面端的最终 UI 标签。

桌面端 v0.1 固定采用以下聚合映射：

- `draft` / `planned` / `queued` -> `待开始`
- `running` -> `运行中`
- `waiting_user` / `blocked` -> `待关注`
- `succeeded` -> `已完成`
- `failed` -> `失败`
- `cancelled` -> `已取消`

为了避免实现阶段各模块对状态流转的理解分叉，v0.1 进一步固定：

- `Task` 负责表达业务级生命周期
- `TaskRun` 负责表达某次 harness 执行尝试
- `TaskStep` 负责表达阶段性进度与可视化时间线
- `InboxItem` 仅在后台任务或定时任务完成/失败后创建
- `ConversationMessage` 是 assistant/tool 执行轨迹的持久化载体，至少要保留用户消息、assistant 回合、tool use、tool result 与必要系统事件
- `TaskStep` 和 `ToolInvocation` 是对 transcript 的控制投影和执行证据，不是独立于 transcript 的另一条真相链

补充约束：

- 同一次 `TaskRun` 可以经历 `running -> waiting_user/blocked -> resumed -> running` 的挂起恢复过程
- 只有“真正重试一次新尝试”时，才创建新的 `TaskRun`
- 是否结束任务，不由某个 Agent 单独决定，而由 harness 的 `Validation Gate` 和状态机统一决定

完整状态迁移和副作用规则，详见：

- [Task 生命周期与状态机 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/task-lifecycle-and-state-machine-v0.1.md)

### 8.2 任务类型

MVP 支持三类任务：

1. `Interactive Task`
- 用户在线等待结果

2. `Background Task`
- 长时运行
- 完成后进入 Inbox

3. `Scheduled Task`
- 按时间触发
- 定期检查、整理、汇总、同步

### 8.3 核心数据结构

```ts
type Task = {
  id: string
  title: string
  goal: string
  status: TaskStatus
  executionMode: "interactive" | "background"
  triggerSource: "conversation" | "manual" | "schedule" | "event" | "retry" | "system"
  workspaceId?: string
  conversationId?: string
  assigneeAgent: string
  outputSummary?: string
  createdAt: string
  updatedAt: string
}
```

```ts
type TaskRun = {
  id: string
  taskId: string
  attemptNo: number
  status: "running" | "succeeded" | "failed" | "cancelled"
  startedAt: string
  endedAt?: string
  logsRef?: string
  artifacts: string[]
}
```

## 9. 浏览器自动化设计

因为你的目标包含“后续能控制浏览器浏览网页，处理复杂自动化任务”，所以浏览器能力必须从架构上预留，不要后补。

但这里的浏览器自动化明确属于第二版 MVP，当前版本只做架构预留，不进入第一版交付范围。

### 9.1 推荐方案

- 使用 `Playwright`
- `Browser Worker` 独立进程运行
- Agent 不直接碰浏览器对象，只通过 Browser Tools 间接调用

### 9.2 第二版 MVP 浏览器能力

- 打开网页
- 点击元素
- 输入文本
- 等待页面变化
- 提取结构化内容
- 截图

### 9.3 设计约束

- 每个任务拥有自己的浏览器上下文
- 浏览器状态要可恢复
- 关键步骤要能产出截图 Artifact
- 浏览器动作要有可回放日志

## 10. 安全与约束策略

### 10.1 MVP 策略

按你的要求，MVP 基本忽略复杂安全限制，但不能完全裸奔。

MVP 只做两类保护：

1. `硬编码高危命令拦截`
2. `危险目录保护`

### 10.2 必须硬编码拦截的高危动作

必须直接拦截，不走模型判断：

- `rm -rf /`
- `rm -rf ~`
- `sudo rm -rf`
- `mkfs.*`
- `dd if=/dev/zero`
- 覆盖系统关键目录
- 批量删除工作区之外文件
- 删除或覆写 `~/.paopao/` 根目录

### 10.3 MVP 明确不做的

- 细粒度权限系统
- 沙箱隔离
- 企业审计
- 完整审批流
- 多级安全域

文档备注：

## 11. LLM 交互与 Message-Loop 机制 (参考 Claude Code)

为了实现类似 Claude Code 的高效率和低延迟交互，`paopaobot` 的 `Agent Harness` 在构建上下文和进行 LLM 交互时应遵循以下最佳实践：

### 11.1 核心原则：消息轨迹优先于 planning 文本

MVP 阶段必须固定以下原则：

1. 模型与 Runtime 的主协议是 `system / user / assistant / tool` 消息轨迹，而不是单独的 planner 输出对象。
2. assistant 回合既可以直接结束回答，也可以产生 `tool_use`。
3. tool 执行结果必须作为 `tool_result` 回写到同一条消息轨迹中，再进入下一轮 assistant turn。
4. 所谓 `plan` 如果存在，只能是中间思考产物或可视化投影，不是 harness 的驱动真相源。
5. 最终答复优先来自最后一次 assistant turn，而不是事后再调用一个 summary 模型补写。

### 11.2 模块化系统提示词 (Modular System Prompt)

系统提示词不应是一个巨大的硬编码字符串，而应由多个职责明确的模块动态组装：

1. **角色定义**：明确 Agent 的身份（如 `Claude Code` 或 `paopaobot`）及其作为官方助理的定位。
2. **任务准则 (Doing Tasks)**：包含具体的编码和行为规范，如：
    - "简单优先"：不增加多余功能，不进行过度重构。
    - "最小注释"：除非逻辑极其晦涩，否则不添加冗余注释。
    - "验证优先"：在报告完成前必须运行测试或脚本验证结果。
3. **工具使用指令**：针对每个工具提供专门的调用建议（如优先使用 `Read` 记录而不是 `cat` 命令）。
4. **安全与风险控制**：定义高危操作的识别和用户确认逻辑。
5. **语气与风格**：规定简洁、专业、无表情符号的输出建议。

### 11.3 环境上下文自动注入 (Environment Injection)

每一轮对话的 Prompt 都应自动包含最新的环境信息，使 Agent 能感知运行状态：

- **工作目录 (CWD)**：Agent 当前操作的绝对路径。
- **项目上下文**：是否为 Git 仓库、当前分支、Git 状态摘要。
- **运行环境**：操作系统（macOS/Linux/Windows）、Shell 类型（zsh/bash）及当前使用的模型 ID。

### 11.4 动态缓存边界 (Dynamic Caching Boundary)

利用 Anthropic 等 LLM 供应商的 Prompt Caching 能力，优化长会话的性能：

- **静态前缀**：将通用的角色定义、任务准则、工具说明等放在系统提示词的前部。
- **边界标记**：插入 `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` 标记，边界之前的内容在全局或组织范围内缓存。
- **动态后缀**：将环境信息、特殊指令、内存快照等放在边界之后，避免由于细微环境变化导致整个系统提示词缓存失效。

### 11.5 用户提示词预置增强 (User Prompt Prepending)

在第一条用户消息前，由 Harness 自动注入一个特定的系统提醒 (`system-reminder`)：

- **项目规则**：读取并注入工作区内的 `CLAUDE.md` 或类似约束文件。
- **环境详情**：包括更详细的 Git diff 摘要或关键文件列表。
- **引导性约束**：告知 Agent 如何正确利用注入的上下文，同时保持对用户原始意图的关注。

### 11.6 Transcript 驱动的上下文管理 (Compaction)

为了支持“无限对话”并控制成本，系统必须具备自动压缩能力：

1. **微压缩 (Micro-compaction)**：
    - 自动移除或折叠过长的工具执行结果（如编译输出、大文件读取内容）。
    - 仅保留对后续 assistant/tool 决策有关键影响的片段。
2. **自动压缩 (Auto-compact)**：
    - 当对话接近上下文窗口限制时，对早期 transcript 做摘要压缩。
    - 创建 `compact_boundary` 标记，后续回合仅携带摘要和该标记后的新消息，有效维持长期的任务连贯性。

## 12. 技术栈建议

### 12.1 客户端

- `Electron`
- `React`
- `TypeScript`
- `Zustand`
- `Vite`

### 12.2 Runtime

- `Node.js`
- `TypeScript`
- `Fastify` 或轻量 IPC 层
- `Zod`

### 12.3 数据层

- `SQLite` + `Drizzle ORM`

### 12.4 浏览器层

- `Playwright`

### 12.5 模型层

- Provider 抽象层
- 支持 OpenAI / Anthropic / 兼容 OpenAI 协议模型

## 13. 代码目录建议

建议从一开始就按“桌面壳 + runtime 内核 + harness 核心”拆分。

```text
paopaobot/
  apps/
    desktop/
  packages/
    shared/
    runtime/
    agent-harness/
    tool-core/
    memory/
    scheduler/
    browser-worker/
    model-gateway/
  docs/
    system-architecture-v0.1.md
```

推荐职责划分：

- `apps/desktop`: Electron + React 界面
- `packages/shared`: 类型、常量、协议
- `packages/runtime`: Runtime 入口、Session、事件总线、命令入口
- `packages/agent-harness`: 上下文装配、message loop、validation、retry、safety、checkpoint
- `packages/tool-core`: Tool 定义与注册
- `packages/memory`: 记忆系统
- `packages/scheduler`: 定时触发与后台投递
- `packages/browser-worker`: Playwright 执行器
- `packages/model-gateway`: 模型供应商适配

## 14. 核心事件流

### 14.1 同步任务

```text
User Input
  -> Task Created
  -> Harness Context Build
  -> Coordinator / Planner
  -> Research / Operator
  -> Validation Gate
  -> Artifact + State Commit
  -> Summary Returned
  -> Memory Written
```

### 14.2 后台任务

```text
User Input
  -> Task Created as Background
  -> Worker Queue
  -> Harness Resume
  -> Operator Execution
  -> Validation Gate
  -> Checkpoint / Commit
  -> Inbox Notification
  -> User Opens Result
```

### 14.3 定时任务

```text
Schedule Trigger
  -> Task Instantiated
  -> Background Run via Harness
  -> Validation Gate
  -> Result Saved
  -> Inbox Notification
```

Runtime 命令与事件的最小契约详见：

- [Runtime API 与 Event Contract v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/runtime-api-and-event-contract-v0.1.md)

## 15. MVP 范围定义

### 15.1 必做

- 桌面 App 基础壳
- Chat / Tasks / Inbox / Artifacts 四个一级视图
- Task Detail 与 Artifact Preview 基础闭环
- 工作区切换入口与首次启动工作区空状态
- Settings 轻量入口
- Runtime 独立进程
- Agent Harness
- Tool 抽象与注册
- 文件、终端、搜索、Git 工具
- Coordinator / Research / Operator / Verifier 四类 Agent
- SQLite 状态存储
- 后台任务
- 定时任务能力，并入 Tasks 视图
- 最小危险命令拦截
- 同一条用户消息只关联一个主 Task

### 15.2 可延后

- Playwright 基础浏览器工具
- Browser Worker
- 浏览器 Artifact
- 独立 `Schedules` 页面
- 审批流 UI
- 远程执行
- 多工作区并发
- 插件市场
- 复杂记忆检索
- 组织级连接器
- 云同步

## 16. 演进路线

### Phase 1: Coding-first Desktop Assistant

目标：

- 先把本地编码助手和基础任务系统做通

交付：

- 本地文件 + shell + git
- 任务系统
- 桌面聊天与任务面板
- Memory 文件系统
- Artifact 与大结果持久化

### Phase 2: Browser Automation Assistant

目标：

- 让 Agent 稳定操作网页并完成跨页面流程

交付：

- Playwright Worker
- 浏览器 Artifact
- 定时网页任务

### Phase 3: General Digital Assistant

目标：

- 从“编码助手”扩展为“通用数字助理”

交付：

- GitHub / 飞书 / 邮件 / 日历等连接器
- 工作流模板
- 更强异步和通知体系

## 17. 当前架构决策

本阶段固定以下架构决策：

1. 产品入口采用桌面 App，而不是 CLI。
2. Runtime 独立设计，不与桌面 UI 耦合。
3. `Agent Harness` 是执行内核；Query、Task、Validation、Retry、Safety、Observability 都归入 harness 闭环。
4. 任务是主对象，聊天只是入口。
5. Agent 先做 4 个角色，但角色只是 harness 的执行 profile，不做大规模 swarming。
6. MVP 数据存储采用 SQLite。
7. 浏览器自动化能力降为低优先级，放到第二版 MVP 实现。
8. 第二版 MVP 的浏览器自动化采用 Playwright。
9. Claude Code 可复用工具优先保持名称、接口协议和主体功能兼容。
10. 安全策略采用“极简保护”，但安全裁决必须在 harness 中集中执行。
11. 一级导航固定为 `Chat / Tasks / Inbox / Artifacts`。
12. `Settings` 通过应用级入口提供，不单独占用一级导航。
13. 定时任务不单独做页面，首版并入 `Tasks` 视图。
14. 第一版 MVP 不做审批流 UI，危险动作先采用硬拦截。
15. 同一条用户消息最多关联一个主 Task；子 Task 不在聊天流独立挂卡。
16. Runtime 原始任务状态必须映射为更少的 UI 状态集合后再展示。
17. `TaskRun` 是一次 harness attempt，可以挂起和恢复；只有真正 retry 才创建新的 run。

## 18. 待确认问题

以下问题不影响 v0.1 架构成立，但会影响后续实现细节：

1. 第一版是否只支持 macOS。
2. 模型供应商是否先只接一家。
3. 浏览器是否复用用户本机已登录 profile，还是单独托管 profile。
4. 桌面 App 是否要求首版支持离线缓存和断点恢复。
5. 后台任务是否需要系统级自启动和常驻托盘。

## 19. 下一步建议

建议按以下顺序推进：

1. 产出产品 PRD v0.1
2. 产出领域模型与数据库 schema v0.1
3. 初始化 monorepo 工程骨架
4. 实现 Runtime、Agent Harness、Tool Core
5. 实现桌面端基础界面
6. 接入浏览器 Worker

---

版本：v0.1  
状态：Draft  
适用阶段：MVP 方案设计
