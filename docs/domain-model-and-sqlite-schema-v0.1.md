# 泡泡Bot 领域模型与 SQLite Schema v0.1

## 1. 文档目标

本文档定义 `paopaobot` 的领域模型与 SQLite 数据库 schema v0.1，用于支撑桌面优先、Runtime 独立、任务为中心、harness 驱动的数字助理系统。

本文档是对 [系统架构文档 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/system-architecture-v0.1.md) 的数据层细化。

相关执行契约文档：

- [Runtime API 与 Event Contract v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/runtime-api-and-event-contract-v0.1.md)
- [Task 生命周期与状态机 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/task-lifecycle-and-state-machine-v0.1.md)

同时固定一个实现原则：

- 对于能复用 Claude Code 的工具，优先复用其 `tool 名称 + 接口协议 + 主体功能`
- 数据库存储工具调用历史与任务状态，但不把工具定义本身存进数据库
- 工具定义仍然以代码注册为准，数据库只保存运行时事实
- Runtime、数据库、事件流中的 `tool_name` 一律使用 Claude 风格 canonical 名称

对应 SQL DDL 位于：

- [sqlite-schema-v0.1.sql](/Users/wanghaipeng/github_projects/paopaobot2/db/sqlite-schema-v0.1.sql)

## 2. 关键建模决策

### 2.1 任务是一等公民

用户和系统交互的真实对象不是“消息”，而是“任务”。

因此数据模型以 `Task` 为中心，而不是以 `ConversationMessage` 为中心。

补充纠偏：

- `Task` 仍是一等业务对象
- 但 harness 的执行真相源不再是 `plan_json` 或某个步骤摘要
- 真正可恢复、可重放的执行事实应来自 `assistant/tool` 消息轨迹
- `TaskRun`、`TaskStep`、`ToolInvocation` 是围绕该轨迹建立的控制与证据模型

### 2.2 对话是任务入口，不是任务本体

Conversation 不只是聊天壳，还必须承载 assistant/tool transcript。

任务状态、执行过程、产物、记忆和调度仍独立建模，但这些对象应尽量引用或投影 transcript，而不是再维护另一条独立事实链。

### 2.2.1 Harness 执行状态必须可持久化

既然系统已经明确采用 `agent harness` 模式，那么“能恢复、能重试、能校验”的控制状态就不能只留在进程内。

因此 v0.1 固定要求：

- `TaskRun` 必须持久化最小 harness state
- `waiting_user` / `blocked` 之前必须可落 checkpoint
- Runtime 重启后必须能根据 `ConversationMessage + TaskRun + checkpoint` 恢复执行，而不是完全从零开始

### 2.3 Scheduled Task 采用模板 + 实例模型

“定时任务”在数据库中不直接建模为一种任务类型，而是拆成：

- `task_schedules`：调度模板
- `tasks`：每次实际触发后的任务实例
- `task_runs`：某个任务实例的单次运行记录

这样比把 `scheduled` 直接塞进 `tasks.type` 更稳定，也更容易重试、恢复和审计。

### 2.4 Tool 定义在代码里，Tool Invocation 在数据库里

原因：

- Tool 是 Runtime 能力，不是业务事实
- Tool 版本变化频繁，放数据库容易形成双重真相
- 业务上真正需要持久化的是调用记录、输入输出和产物

补充约束：

- 当工具输出较大时，完整输出必须落本地文件
- 数据库仅保存摘要、预览和文件引用
- 大结果文件默认保存在 `~/.paopao/tool-results/` 或 `~/.paopao/artifacts/`

### 2.5 MVP 保持单用户本地优先，但模型保留未来扩展空间

虽然 MVP 主要面向单个本地用户，但仍保留：

- `user_profiles`
- `workspaces`
- `conversations`

这样未来补多 profile、多工作区和同步能力时不会推翻底层结构。

### 2.6 数据库不是大对象仓库

SQLite 在本系统中承担的是：

- 元数据存储
- 索引存储
- 状态存储
- 引用存储

SQLite 不承担：

- 超长日志正文存储
- 超长网页抓取正文存储
- 大型 diff 正文存储
- 大型工具输出正文存储

这些内容应落到 `~/.paopao/` 下的文件系统中，数据库只保存 `storage_uri`、`artifact_id` 和摘要信息。

### 2.7 Memory 在 MVP 阶段全部存硬盘

MVP 阶段的 Memory 采用纯文件正文方案：

- Memory 正文全部存放在 `~/.paopao/memory/`
- SQLite 不保存 Memory 正文
- `memories` 表只保存索引、层级关系和文件引用

Memory 还应满足以下规则：

- 单个 Memory 文件正文最大 `4000` 字符
- 超出时必须按语义主题拆成子 Memory 文件
- 主 Memory 文件只保存摘要、索引和子文件描述

## 3. 聚合边界

建议按以下聚合理解系统：

1. `Workspace`
- 包含工作目录、运行配置、与之关联的任务、对话、记忆和调度

2. `Conversation`
- 包含 user / assistant / tool transcript
- 可派生出多个任务

3. `Task`
- 是执行主对象
- 包含多次 `TaskRun`
- 关联 `AgentRun`、`ToolInvocation`、`Artifact`
- `TaskRun` 是 harness attempt，不是一次性不可恢复的进程内调用

4. `Memory`
- 独立聚合
- 可关联用户、工作区、任务

5. `Schedule`
- 独立聚合
- 负责按时间创建任务实例

## 4. 领域实体

### 4.1 UserProfile

表示本地用户配置。

核心字段：

- `id`
- `display_name`
- `locale`
- `timezone`
- `preferences_json`
- `default_model_provider`
- `default_model`

### 4.2 Workspace

表示一个本地工作区或项目上下文。

核心字段：

- `id`
- `name`
- `root_path`
- `workspace_type`
- `runtime_config_json`
- `last_opened_at`

### 4.3 Conversation

表示桌面端聊天线程。

核心字段：

- `id`
- `workspace_id`
- `title`
- `status`
- `started_at`
- `last_message_at`

### 4.4 ConversationMessage

表示聊天消息、assistant 回合、tool use / tool result 或必要系统事件。

v0.1 固定约束：

- `task_id` 只关联该消息触发的一个主任务
- 如果主任务后续派生子任务，子任务不再额外挂在消息层，而是进入任务详情链路
- conversation message 不是纯 UI 气泡，而是 harness transcript 的持久化载体
- 对于可恢复执行，assistant/tool 轨迹比 summary 更重要

核心字段：

- `id`
- `conversation_id`
- `sequence_no`
- `role`
- `message_type`
- `content_text`
- `content_json`
- `task_id`
- `created_at`

推荐 `message_type` 至少覆盖：

- `text`
- `event`
- `tool_use`
- `tool_result`
- `summary`

### 4.5 Task

系统一等执行对象。

核心字段：

- `id`
- `workspace_id`
- `conversation_id`
- `parent_task_id`
- `title`
- `goal`
- `status`
- `execution_mode`
- `trigger_source`
- `assignee_agent`
- `output_summary`
- `error_summary`

补充约束：

- `Task.goal` 是任务级业务目标
- 如需保存计划文本，应视为可选中间产物或 Artifact，而不是驱动执行的主字段

### 4.6 TaskRun

表示某个 Task 的单次 harness 执行尝试。

核心字段：

- `id`
- `task_id`
- `attempt_no`
- `status`
- `harness_phase`
- `attention_reason`
- `retry_count`
- `checkpoint_uri`
- `trigger_payload_json`
- `validation_result_json`
- `usage_json`
- `last_heartbeat_at`
- `started_at`
- `ended_at`

补充约束：

- `TaskRun` 负责表达 harness attempt 的控制状态
- 但它不应单独承担完整执行轨迹；完整轨迹仍应落在 `conversation_messages`

### 4.7 TaskStep

表示任务运行中的阶段性步骤。

说明：

- `TaskStep` 主要记录用户可见时间线
- checkpoint 属于 harness 内部状态，不要求每个 checkpoint 都映射成独立 `TaskStep`
- `TaskStep` 是 transcript 的控制投影，不是独立真相源

核心字段：

- `id`
- `task_run_id`
- `step_index`
- `kind`
- `title`
- `status`
- `input_json`
- `output_json`

### 4.8 AgentRun

表示某个 Agent 在任务中的一次运行。

说明：

- `AgentRun` 是 harness 在某个阶段调用的执行单元
- Agent 本身不拥有任务状态机控制权

核心字段：

- `id`
- `task_run_id`
- `parent_agent_run_id`
- `agent_name`
- `agent_role`
- `status`
- `input_summary`
- `output_summary`

### 4.9 ToolInvocation

表示一次工具调用，且优先兼容 Claude Code Tool 命名。

核心字段：

- `id`
- `tool_use_id`
- `task_run_id`
- `agent_run_id`
- `step_id`
- `tool_name`
- `status`
- `input_json`
- `output_json`
- `output_artifact_id`
- `error_text`
- `duration_ms`

### 4.10 Artifact

表示任务产出物。

核心字段：

- `id`
- `task_id`
- `task_run_id`
- `kind`
- `title`
- `storage_uri`
- `mime_type`
- `metadata_json`

Artifact 的 `storage_uri` 应优先指向 `~/.paopao/` 下的实际持久化文件。

### 4.11 Memory

表示长期可复用记忆。

核心字段：

- `id`
- `parent_memory_id`
- `scope`
- `workspace_id`
- `task_id`
- `memory_type`
- `memory_role`
- `title`
- `summary`
- `storage_uri`
- `source_type`
- `importance`

### 4.12 TaskSchedule

表示定时任务模板。

核心字段：

- `id`
- `workspace_id`
- `name`
- `enabled`
- `schedule_kind`
- `schedule_expr`
- `timezone`
- `task_title_template`
- `goal_template`
- `next_run_at`

### 4.13 InboxItem

表示异步通知和任务结果提醒。

核心字段：

- `id`
- `task_id`
- `task_run_id`
- `inbox_type`
- `title`
- `body_text`
- `status`

### 4.14 ApprovalRequest

为后续浏览器提交、外发操作等场景预留的审批对象。

说明：

- 该对象保留在 v0.1 设计中，便于后续扩展
- 第一版 MVP 不提供审批流 UI，也不要求首批实现落库

核心字段：

- `id`
- `task_id`
- `task_run_id`
- `agent_run_id`
- `approval_kind`
- `reason`
- `request_payload_json`
- `status`

## 5. 关系总览

核心关系如下：

```text
UserProfile
  -> Workspaces

Workspace
  -> Conversations
  -> Tasks
  -> Memories
  -> TaskSchedules

Conversation
  -> ConversationMessages
  -> Tasks

Task
  -> TaskRuns
  -> Artifacts
  -> InboxItems
  -> ApprovalRequests (future)

TaskRun
  -> TaskSteps
  -> AgentRuns
  -> ToolInvocations
  -> Artifacts

AgentRun
  -> child AgentRuns
  -> ToolInvocations
```

## 6. SQLite 设计原则

### 6.1 主键策略

所有主键统一用 `TEXT`，建议应用层生成 `ULID` 或 `UUIDv7`。

原因：

- 便于桌面端和 Runtime 跨进程序列化
- 不依赖 SQLite 自增键
- 未来远程同步更容易

### 6.2 时间字段

所有时间统一存 UTC ISO-8601 文本。

示例：

- `2026-04-02T10:15:30.000Z`

### 6.3 JSON 字段

SQLite 中 JSON 一律先存 `TEXT`。

MVP 不强依赖数据库层 JSON 校验，校验交给应用层和 Zod schema。

补充约束：

- `output_json` 等 JSON 字段只用于保存轻量结构化数据、摘要和文件引用
- 不用于承载超长正文

### 6.4 updated_at 策略

v0.1 不在数据库里写复杂触发器，`updated_at` 由应用层负责维护。

### 6.5 删除策略

MVP 默认采用硬删除，避免先把问题复杂化。

如果后续需要审计和同步，再补软删除字段。

## 7. 表设计说明

### 7.1 `schema_meta`

记录 schema 版本。

### 7.2 `user_profiles`

记录本地用户及其偏好配置。

### 7.3 `workspaces`

记录工作区根路径和运行配置。

### 7.4 `conversations`

记录聊天线程。

### 7.5 `conversation_messages`

记录消息流，支持文本与结构化内容。

字段重点：

- `task_id`: 只回指该消息触发的主任务

### 7.6 `tasks`

记录任务主对象。

字段重点：

- `execution_mode`: `interactive` 或 `background`
- `trigger_source`: `conversation` / `manual` / `schedule` / `event` / `retry` / `system`
- `assignee_agent`: 当前主执行 Agent
- `status`: 业务级状态，不等于 harness 内部 phase

### 7.7 `task_runs`

记录任务的运行尝试。

字段重点：

- `attempt_no`: 从 1 开始递增
- `status`: `running` / `suspended` / `succeeded` / `failed` / `cancelled`
- `harness_phase`: `context_loading` / `model_turn` / `executing` / `validating` / `persisting` / `waiting_user` / `blocked` / `completed`
- `attention_reason`: `user_input_required` / `blocked_dependency` / `approval_required`
- `retry_count`: 当前 attempt 内的已使用重试次数
- `checkpoint_uri`: 指向最近一次 harness checkpoint 文件或逻辑 URI
- `validation_result_json`: 最近一次 validation 的结构化结论
- `usage_json`: 模型 token、耗时、成本等
- `last_heartbeat_at`: 用于超时检测和恢复判定

### 7.8 `task_steps`

记录任务内部阶段。

字段重点：

- `kind`: `context` / `safety` / `assistant_turn` / `tool` / `agent` / `verification` / `memory` / `retry` / `user_wait` / `commit`

### 7.9 `agent_runs`

记录多 Agent 编排的实际运行链路。

### 7.10 `tool_invocations`

记录工具调用事实。

字段重点：

- `tool_name`: 固定使用 Claude 风格 canonical 名称，如 `Read`、`Edit`、`Write`、`Bash`、`Grep`、`Glob`、`WebFetch`、`WebSearch`
- `tool_alias`: 仅用于兼容调试或历史映射，不作为主名称使用
- `tool_use_id`: 对齐 Tool 调用链路 id
- `output_artifact_id`: 当工具结果被持久化为文件时，显式关联对应 Artifact
- `output_json`: 对于大结果，存 preview、统计信息和 Artifact 引用，不存全文

### 7.11 `artifacts`

记录任务产物。

字段重点：

- `storage_uri`: 本地路径或逻辑 URI
- `kind`: `diff` / `file` / `screenshot` / `web_extract` / `report` / `log` / `tool_result` / `transcript`
- 大结果文件优先存放于 `~/.paopao/artifacts/` 或 `~/.paopao/tool-results/`

### 7.12 `memories`

记录稳定记忆。

字段重点：

- `scope`: `user` / `workspace` / `task` / `procedure`
- `memory_type`: `preference` / `constraint` / `fact` / `procedure` / `summary`
- `memory_role`: `single` / `core_index` / `child`
- `storage_uri`: 指向 `~/.paopao/memory/` 下的实际 Memory 文件
- `parent_memory_id`: 用于表示 Memory 树结构
- `content_size_chars`: 正文字符数，用于 enforce `4000` 字符上限

### 7.13 `task_schedules`

记录定时模板，而不是运行实例。

字段重点：

- `schedule_kind`: MVP 先固定 `cron`
- `schedule_expr`: cron 表达式字符串

### 7.14 `inbox_items`

记录异步通知。

字段重点：

- `inbox_type`: `task_completed` / `task_failed` / `info`

### 7.15 `approval_requests`

记录未来扩展用的审批对象。

字段重点：

- `approval_kind`: `destructive_command` / `external_send` / `browser_submit` / `custom`

实现约束：

- 第一版 MVP 不要求建成完整审批流
- 如首批实现需要进一步收敛，可暂不建该表

## 8. v0.1 不落库的对象

以下对象在 v0.1 中不单独落库：

1. Tool definitions
- 原因：由代码注册，数据库只记调用记录

2. Runtime sessions
- 原因：进程级 session 仍不单独建表，但恢复所需的 harness 状态必须落在 `task_runs` 与 checkpoint 文件中

3. Embeddings / vector index
- 原因：MVP 记忆量小，没必要先引入复杂检索基础设施

4. Plugin registry
- 原因：MVP 先内置能力

5. 大型工具输出正文
- 原因：应以文件形式存放在 `~/.paopao/`，数据库仅保留引用

6. Memory 正文
- 原因：MVP Memory 全部存硬盘，数据库只保留索引与引用

## 9. 推荐查询路径

为支持桌面端常见页面，schema 应优先优化以下查询：

1. Task 列表页
- 按 `workspace_id + status + updated_at` 查询

2. 对话页
- 按 `conversation_id + sequence_no` 查询消息

3. Task 详情页
- 查询 `task -> task_runs(harness snapshot) -> task_steps -> agent_runs -> tool_invocations -> artifacts`

4. Inbox 页
- 按 `status + created_at` 查询未读通知

5. Tasks 视图中的定时任务筛选
- 按 `enabled + next_run_at` 查询 `task_schedules`

## 10. 初版落地建议

建议先按以下顺序实现：

1. 建表并接入 SQLite
2. 先打通 `workspaces / conversations / tasks / task_runs`
3. 在 `task_runs` 上补齐 harness phase / checkpoint / validation 基础字段
4. 再接 `conversation_messages / tool_invocations / artifacts`
5. 最后补 `memories / task_schedules / inbox_items`
6. `approval_requests` 作为后续扩展对象按需补充

## 11. 与 Claude Code Tool 兼容的数据库约束

为便于复用 Claude Code 风格工具，数据库层建议遵守以下约束：

1. `tool_name` 直接存兼容名称，不做二次映射
2. `input_json` 与 `output_json` 存工具原始协议对象
3. `tool_use_id` 全局唯一
4. Tool 定义元数据如 `isReadOnly`、`isDestructive`、`isConcurrencySafe` 在调用时快照落库，避免后续代码变更导致历史语义漂移

对第 2 条做落地约束：

- 小结果：`output_json` 可直接保存原始协议对象
- 大结果：`output_json` 只保存缩略协议对象，完整正文转为 Artifact 文件

## 12. 版本结论

SQLite schema v0.1 已覆盖以下 MVP 能力：

- 桌面聊天
- 任务与多次运行
- 多 Agent 编排
- Claude 风格工具调用记录
- 产物管理
- 记忆
- 定时任务
- Inbox
- 为后续审批对象预留扩展位

---

版本：v0.1  
状态：Draft  
数据库：SQLite
