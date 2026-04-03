# 泡泡Bot Task 生命周期与状态机 v0.1

## 1. 文档目标

本文档定义 `paopaobot` 在第一版 MVP 中 `Task`、`TaskRun`、`TaskStep`、`InboxItem` 与 `ConversationMessage` 的最小生命周期规则。

它要解决的问题是：

- 任务状态如何流转
- 哪些状态变更会创建 `TaskRun`
- 哪些场景应复用同一个 `TaskRun` checkpoint 恢复
- 哪些阶段要写 `TaskStep`
- 什么时候写 assistant/tool transcript
- 什么时候写 Inbox

本文档补充以下设计文档：

- [系统架构文档 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/system-architecture-v0.1.md)
- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)

## 2. 生命周期原则

1. `Task` 表达业务级进度，不直接等同于某一次执行尝试。
2. `TaskRun` 表达一次 harness 执行尝试；每次真正 retry 都必须创建新的 `TaskRun`，但挂起恢复应复用原 `TaskRun`。
3. `TaskStep` 表达给用户可见的阶段性进展，不要求记录 every token，但必须支撑时间线。
4. 生命周期迁移由 harness 状态机统一驱动，Agent 只能产出建议和执行结果，不能直接改写任务最终状态。
5. `ConversationMessage` 必须保留最小 assistant/tool 执行轨迹，因为它是恢复与重放的真相源。
6. `TaskStep`、`ToolInvocation` 和 `output_summary` 都是对 transcript 的控制投影，不是独立真相源。
7. `InboxItem` 只承担异步回流，不重复充当消息流副本。

## 3. Task 状态

v0.1 固定原始状态：

- `draft`
- `planned`
- `queued`
- `running`
- `waiting_user`
- `blocked`
- `succeeded`
- `failed`
- `cancelled`

状态语义：

- `draft`
  - 任务对象已创建，但尚未进入计划或排队

- `planned`
  - 已完成初步任务建模或计划生成

- `queued`
  - 已满足执行条件，等待调度器或 worker 执行

- `running`
  - 当前存在活跃 `TaskRun`

- `waiting_user`
  - 等待用户补充输入、确认或解除阻塞

- `blocked`
  - 由于外部条件、工具失败或依赖缺失无法继续

- `succeeded`
  - 最终目标已完成

- `failed`
  - 当前任务以失败结束，且未进入等待用户或重试中

- `cancelled`
  - 被用户或系统终止

## 4. 允许的状态迁移

### 4.1 主链路

- `draft -> planned`
- `draft -> queued`
- `planned -> queued`
- `queued -> running`
- `running -> waiting_user`
- `running -> blocked`
- `running -> succeeded`
- `running -> failed`
- `running -> cancelled`

### 4.2 恢复链路

- `waiting_user -> queued`
- `blocked -> queued`
- `failed -> queued`

说明：

- `failed -> queued` 仅在用户显式重试或系统重试策略触发时允许
- 从 `waiting_user` 或 `blocked` 回到 `queued` 时，默认表示继续当前 harness attempt，而不是自动新开 `TaskRun`
- 只有 `failed -> queued` 且触发源为显式重试或系统 retry policy 时，才必须创建新的 `TaskRun`

## 5. TaskRun 规则

### 5.1 创建时机

以下情况必须创建新的 `TaskRun`：

1. 任务首次真正进入执行
2. 用户点击重试
3. 定时模板触发新的任务实例后的首次执行

以下情况不得创建新的 `TaskRun`，而应恢复已有 attempt：

1. 用户补充了 `waiting_user` 所需信息后继续执行
2. 外部依赖恢复后从 `blocked` 继续执行
3. Runtime 重启后恢复到最近 checkpoint

### 5.2 固定规则

- `attempt_no` 从 `1` 开始递增
- 同一 `Task` 任意时刻最多只有一个 `running` 的 `TaskRun`
- `TaskRun.status` 只允许：`running` / `suspended` / `succeeded` / `failed` / `cancelled`
- `TaskRun` 结束时必须回写 `ended_at`

补充约束：

- 当 `tasks.status = waiting_user` 或 `blocked` 时，最新 `TaskRun.status` 必须为 `suspended`
- `suspended` 表示 harness 已完成 checkpoint，等待用户输入、依赖恢复或 Runtime 重新调度

### 5.3 Harness phase 与 checkpoint 规则

`TaskRun` 除了最终状态，还必须具备最小内部 phase 语义，用于恢复和观测。

v0.1 固定 phase：

- `context_loading`
- `model_turn`
- `executing`
- `validating`
- `persisting`
- `waiting_user`
- `blocked`
- `completed`

固定规则：

1. 进入 `waiting_user` 或 `blocked` 前，必须先落 checkpoint
2. checkpoint 至少要包含当前 phase、最近一步输入输出摘要、待恢复原因
3. 从 `suspended` 恢复时，必须优先读取最近 checkpoint 与已持久化 transcript，而不是完全从零重新推理

## 6. TaskStep 规则

v0.1 固定 `kind`：

- `context`
- `safety`
- `assistant_turn`
- `tool`
- `agent`
- `verification`
- `memory`
- `retry`
- `user_wait`
- `commit`

### 6.1 最小要求

一个成功完成的任务，原则上至少应出现以下步骤中的若干项：

1. `context` 或 `assistant_turn`
2. `tool` 或 `agent`
3. `verification`（如该任务需要验证）
4. `commit`

### 6.2 写入规则

- 步骤创建时先写 `pending` 或 `running`
- 步骤完成后写 `succeeded` / `failed` / `skipped`
- `output_json` 只保留轻量结构化结果与摘要，不写超长正文
- `safety`、`verification`、`retry` 属于 harness 控制步骤，不由业务 Agent 自行决定是否写入

## 7. ConversationMessage 规则

### 7.1 必写消息

1. 用户发起目标时，创建 `role = user`
2. assistant 产生工具调用意图时，创建对应 assistant transcript 消息
3. 每次工具完成后，创建 `tool_result` 或等价消息
4. 任务完成后，保留最终 `role = assistant` 结果消息
5. 必要时可创建少量 `role = system` 事件消息

### 7.2 不写入聊天流的内容

以下内容默认不进入聊天主消息流：

- 全量 `TaskStep` 明细
- 全量 `ToolInvocation` 明细
- 大结果正文
- 子任务逐条展开日志

但以下内容必须进入 transcript：

- 用户输入
- assistant 最终回答
- assistant 的 tool use 决策
- tool result 的最小可恢复结果

## 8. InboxItem 规则

### 8.1 创建时机

仅以下情况默认创建 `InboxItem`：

1. 后台任务完成
2. 后台任务失败
3. 定时任务完成
4. 定时任务失败
5. 需要系统级提醒的 `info`

### 8.2 不创建 Inbox 的情况

- 用户正在当前 Chat 中等待的同步任务成功完成
- 仅产生中间步骤更新的任务

## 9. 固定副作用规则

### 9.1 创建任务

当用户从 Chat 发起目标时，固定执行：

1. 写入 `conversation_messages(user)`
2. 创建 `tasks`
3. 发出 `task.created`

### 9.2 任务进入执行

当任务从 `queued` 进入 `running` 时，固定执行：

1. 如不存在可恢复的 `suspended task_run`，创建新的 `task_runs`
2. 如存在可恢复的 `suspended task_run`，恢复该 run 并读取最近 checkpoint
3. 回写 `tasks.status = running`
4. 创建首个 `TaskStep` 或更新已有 assistant turn 步骤
5. 发出 `task.run.created` 或 `task.run.updated`，并同步发出 `task.updated`

### 9.3 任务进入等待用户

当任务从 `running` 进入 `waiting_user` 时，固定执行：

1. 回写 `task_runs.status = suspended`
2. 回写当前 harness phase 为 `waiting_user`
3. 持久化 checkpoint
4. 创建或更新 `user_wait` 步骤
5. 发出 `task.run.updated` 与 `task.updated`

### 9.4 任务进入阻塞

当任务从 `running` 进入 `blocked` 时，固定执行：

1. 回写 `task_runs.status = suspended`
2. 回写当前 harness phase 为 `blocked`
3. 持久化 checkpoint
4. 更新阻塞相关步骤
5. 发出 `task.run.updated` 与 `task.updated`

### 9.5 任务成功

当任务成功结束时，固定执行：

1. 回写 `task_runs.status = succeeded`
2. 回写 `tasks.status = succeeded`
3. 回写 `tasks.output_summary`
4. 完成 `verification` 和 `commit` 等收尾步骤
5. 确保最终 `conversation_messages(assistant)` 已写入
6. 如需要，写入 `memory` 步骤并提交长期 Memory
7. 若任务为后台或定时触发，创建 `inbox_items(task_completed)`

### 9.6 任务失败

当任务失败结束时，固定执行：

1. 回写 `task_runs.status = failed`
2. 回写 `tasks.status = failed`
3. 回写 `tasks.error_summary`
4. 更新失败步骤或创建失败总结步骤
5. 若任务为后台或定时触发，创建 `inbox_items(task_failed)`

### 9.7 重试任务

当用户点击重试时，固定执行：

1. 原 `Task` 保持不变
2. `tasks.status` 更新为 `queued`
3. `trigger_source` 更新为 `retry`
4. 创建新的 `TaskRun`
5. 发出新的 `task.run.created`

## 10. UI 映射

桌面端固定采用以下聚合状态映射：

- `draft` / `planned` / `queued` -> `待开始`
- `running` -> `运行中`
- `waiting_user` / `blocked` -> `待关注`
- `succeeded` -> `已完成`
- `failed` -> `失败`
- `cancelled` -> `已取消`

## 11. 固定决策

本阶段固定以下决策：

1. `Task` 是业务主对象，`TaskRun` 是执行尝试对象。
2. 每次真正重试必须创建新的 `TaskRun`，挂起恢复不得新建 run。
3. `waiting_user` / `blocked` 的恢复依赖 checkpoint，不依赖重新从零推理。
4. 聊天流只保留高价值消息，不承载完整执行追踪。
5. `InboxItem` 只承担异步结果回流。
6. 状态迁移和副作用由 Runtime 中的 harness 统一负责，不下放到 UI。
