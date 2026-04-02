# 泡泡Bot Runtime API 与 Event Contract v0.1

## 1. 文档目标

本文档定义 `paopaobot` 在第一版 MVP 中桌面端与 Assistant Runtime 之间的最小通信契约。

它要解决的问题不是“选什么传输协议”，而是固定：

- 哪些命令可以从桌面端发给 Runtime
- Runtime 会推送哪些事件给桌面端
- 这些事件的最小 payload 是什么
- 哪些对象以快照形式读取，哪些对象以事件驱动更新

本文档补充以下设计文档：

- [系统架构文档 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/system-architecture-v0.1.md)
- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)

## 2. 固定决策

v0.1 固定采用：

- 本地 IPC 作为桌面端与 Runtime 的首选通信方式
- `命令 RPC + 事件流推送` 的双通道模型
- 所有命令入参和事件 payload 均由共享 schema 定义
- 桌面端 UI 不自行推断任务状态，统一以 Runtime 事件和快照为准

当前阶段不固定：

- Electron 具体采用 `ipcMain/ipcRenderer` 还是 preload bridge
- 是否额外提供调试用本地 HTTP 适配层

## 3. 设计原则

1. 命令负责“请求做事”，事件负责“通知发生了什么”。
2. 任务、运行、步骤、产物、Inbox 都以 Runtime 为单一事实来源。
3. 桌面端允许本地缓存视图状态，但不维护独立业务状态机。
4. 对用户可见的重要对象必须能通过事件增量更新，也能通过快照全量读取。

## 4. 传输模型

### 4.1 命令通道

命令通道采用 request/response 语义。

命令必须满足：

- 有明确的 `commandName`
- 有结构化 `payload`
- 返回 `success` / `error`
- 如产生业务对象，应返回关键 id

### 4.2 事件通道

事件通道采用单向推送语义。

事件必须满足：

- 有稳定 `eventType`
- 有 `occurredAt`
- 有 `workspaceId`
- 有事件对应对象的最小快照
- payload 只包含当前 UI 需要的关键信息，不传全文大对象

## 5. 最小命令集

v0.1 首批固定命令：

1. `workspace.open`
- 输入：本地目录路径
- 输出：`workspaceId`

2. `conversation.create`
- 输入：`workspaceId`
- 输出：`conversationId`

3. `chat.sendMessage`
- 输入：`workspaceId`、`conversationId`、`content`
- 输出：`messageId`、`taskId`

4. `task.retry`
- 输入：`taskId`
- 输出：`taskId`、`taskRunId`

5. `task.list`
- 输入：`workspaceId`、筛选条件
- 输出：任务快照列表

6. `task.getDetail`
- 输入：`taskId`
- 输出：任务详情聚合快照

7. `artifact.list`
- 输入：`workspaceId`、筛选条件
- 输出：Artifact 快照列表

8. `artifact.get`
- 输入：`artifactId`
- 输出：Artifact 详情快照

9. `inbox.list`
- 输入：`workspaceId`、筛选条件
- 输出：InboxItem 快照列表

10. `inbox.markRead`
- 输入：`inboxItemId`
- 输出：更新后的 `status`

## 6. 最小事件集

v0.1 首批固定事件：

1. `conversation.message.created`
- 用户消息创建
- assistant 总结消息创建
- 必要系统消息创建

2. `task.created`
- 新主任务创建

3. `task.updated`
- 任务状态、摘要、错误摘要、最近更新时间变化

4. `task.run.created`
- 新执行尝试创建

5. `task.run.updated`
- 某次运行状态变化

6. `task.step.created`
- 时间线步骤创建

7. `task.step.updated`
- 步骤状态或输出摘要变化

8. `artifact.created`
- 新 Artifact 创建

9. `inbox.item.created`
- 新 InboxItem 创建

10. `workspace.updated`
- 当前工作区切换或元数据变化

## 7. Payload 最小结构

### 7.1 通用事件 envelope

```ts
type RuntimeEvent<TPayload> = {
  eventId: string
  eventType: string
  workspaceId: string
  occurredAt: string
  payload: TPayload
}
```

### 7.2 `task.created`

```ts
type TaskCreatedPayload = {
  task: {
    id: string
    conversationId?: string
    title: string
    goal: string
    status: "draft" | "planned" | "queued" | "running" | "waiting_user" | "blocked" | "succeeded" | "failed" | "cancelled"
    executionMode: "interactive" | "background"
    triggerSource: "conversation" | "manual" | "schedule" | "event" | "retry" | "system"
    assigneeAgent: string
    updatedAt: string
  }
}
```

### 7.3 `task.updated`

```ts
type TaskUpdatedPayload = {
  task: {
    id: string
    status: string
    outputSummary?: string
    errorSummary?: string
    latestRunId?: string
    updatedAt: string
  }
}
```

### 7.4 `task.step.updated`

```ts
type TaskStepUpdatedPayload = {
  step: {
    id: string
    taskId: string
    taskRunId: string
    stepIndex: number
    kind: "plan" | "tool" | "agent" | "verification" | "user_wait" | "summary"
    title: string
    status: "pending" | "running" | "succeeded" | "failed" | "skipped"
    outputPreview?: string
  }
}
```

### 7.5 `artifact.created`

```ts
type ArtifactCreatedPayload = {
  artifact: {
    id: string
    taskId: string
    taskRunId?: string
    kind: "diff" | "file" | "screenshot" | "web_extract" | "report" | "log" | "tool_result" | "transcript"
    title: string
    mimeType?: string
    sizeBytes?: number
    createdAt: string
  }
}
```

## 8. 快照读取策略

以下对象必须支持“列表快照 + 详情快照”读取：

- `Task`
- `Artifact`
- `InboxItem`

以下对象默认通过任务详情聚合读取，不单独暴露一级列表命令：

- `TaskRun`
- `TaskStep`
- `AgentRun`
- `ToolInvocation`

## 9. UI 同步规则

1. Chat 发消息成功后，UI 不等待完整回答才显示任务卡片；以 `task.created` 立即落卡。
2. Tasks 列表中的状态、最近更新时间、错误摘要一律跟随 `task.updated`。
3. Task Detail 中的时间线、运行尝试、Artifact 列表优先由事件增量刷新，必要时补一次 `task.getDetail`。
4. Inbox 页面只消费 `inbox.item.created` 和快照读取结果，不从 Chat 消息反推异步结果。

## 10. 固定决策

本阶段固定以下决策：

1. 桌面端与 Runtime 采用 `命令 RPC + 事件流推送`。
2. 本地 IPC 是首选传输，不以 HTTP 作为 MVP 主通道。
3. Runtime 是任务、运行、步骤、产物、Inbox 的单一事实来源。
4. 事件 payload 传快照，不传超长全文内容。
