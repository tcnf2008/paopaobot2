# 泡泡Bot Task 生命周期与状态机 v0.1

## 1. 文档目标

本文档定义 `paopaobot` 在第一版 MVP 中 `Task`、`TaskRun`、`TaskStep`、`InboxItem` 与 `ConversationMessage` 的最小生命周期规则。

它要解决的问题是：

- 任务状态如何流转
- 哪些状态变更会创建 `TaskRun`
- 哪些阶段要写 `TaskStep`
- 什么时候写总结消息
- 什么时候写 Inbox

本文档补充以下设计文档：

- [系统架构文档 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/system-architecture-v0.1.md)
- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)

## 2. 生命周期原则

1. `Task` 表达业务级进度，不直接等同于某一次执行尝试。
2. `TaskRun` 表达一次实际执行尝试；每次重试都必须创建新的 `TaskRun`。
3. `TaskStep` 表达给用户可见的阶段性进展，不要求记录 every token，但必须支撑时间线。
4. `ConversationMessage` 只保留聊天层高价值信息，不承担完整执行追踪。
5. `InboxItem` 只承担异步回流，不重复充当消息流副本。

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
- 一旦重新进入 `queued`，必须创建新的 `TaskRun`

## 5. TaskRun 规则

### 5.1 创建时机

以下情况必须创建新的 `TaskRun`：

1. 任务首次真正进入执行
2. 用户点击重试
3. 定时模板触发新的任务实例后的首次执行

### 5.2 固定规则

- `attempt_no` 从 `1` 开始递增
- 同一 `Task` 任意时刻最多只有一个 `running` 的 `TaskRun`
- `TaskRun.status` 只允许：`running` / `succeeded` / `failed` / `cancelled`
- `TaskRun` 结束时必须回写 `ended_at`

## 6. TaskStep 规则

v0.1 固定 `kind`：

- `plan`
- `tool`
- `agent`
- `verification`
- `user_wait`
- `summary`

### 6.1 最小要求

一个成功完成的任务，原则上至少应出现以下步骤中的若干项：

1. `plan`
2. `tool` 或 `agent`
3. `verification`（如该任务需要验证）
4. `summary`

### 6.2 写入规则

- 步骤创建时先写 `pending` 或 `running`
- 步骤完成后写 `succeeded` / `failed` / `skipped`
- `output_json` 只保留轻量结构化结果与摘要，不写超长正文

## 7. ConversationMessage 规则

### 7.1 必写消息

1. 用户发起目标时，创建 `role = user`
2. 任务完成后，创建总结性 `role = assistant`
3. 必要时可创建少量 `role = system` 事件消息

### 7.2 不写入聊天流的内容

以下内容默认不进入聊天主消息流：

- 全量 `TaskStep` 明细
- 全量 `ToolInvocation` 明细
- 大结果正文
- 子任务逐条展开日志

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

1. 创建新的 `task_runs`
2. 回写 `tasks.status = running`
3. 创建首个 `TaskStep` 或更新已有计划步骤
4. 发出 `task.run.created` 与 `task.updated`

### 9.3 任务成功

当任务成功结束时，固定执行：

1. 回写 `task_runs.status = succeeded`
2. 回写 `tasks.status = succeeded`
3. 回写 `tasks.output_summary`
4. 创建 `summary` 步骤或完成已有 `summary` 步骤
5. 写入总结性 `conversation_messages(assistant)`
6. 若任务为后台或定时触发，创建 `inbox_items(task_completed)`

### 9.4 任务失败

当任务失败结束时，固定执行：

1. 回写 `task_runs.status = failed`
2. 回写 `tasks.status = failed`
3. 回写 `tasks.error_summary`
4. 更新失败步骤或创建失败总结步骤
5. 若任务为后台或定时触发，创建 `inbox_items(task_failed)`

### 9.5 重试任务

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
2. 每次重试必须创建新的 `TaskRun`。
3. 聊天流只保留高价值消息，不承载完整执行追踪。
4. `InboxItem` 只承担异步结果回流。
5. 状态迁移和副作用由 Runtime 统一负责，不下放到 UI。
