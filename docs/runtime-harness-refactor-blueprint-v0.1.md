# 泡泡Bot Runtime / Harness 重构蓝图 v0.1

## 1. 文档目标

本文档将当前代码现状，收敛为一份可执行的 Runtime / Harness 重构蓝图。

它要解决的问题不是“要不要重构”，而是：

- 为什么现在需要重构
- 哪些边界必须先收拢
- 重构应按什么顺序推进
- 如何避免一边重构一边把 MVP 功能做散

本文档是工程实施蓝图，不替代主架构文档。

相关文档：

- [系统架构文档 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/system-architecture-v0.1.md)
- [Runtime API 与 Event Contract v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/runtime-api-and-event-contract-v0.1.md)
- [Task 生命周期与状态机 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/task-lifecycle-and-state-machine-v0.1.md)
- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)

## 2. 结论

结论不是“推倒重写”，而是“立即做一轮边界重构”。

当前代码已经证明以下方向成立：

- 任务是主对象，不是普通聊天回复
- Harness 已经开始统一驱动执行闭环
- Task / Run / Step / ToolInvocation / Artifact 的最小持久化链路已经打通
- conversation / message 已经具备承载执行轨迹的基础结构

但当前实现还没有真正达到主架构文档定义的分层目标，核心问题是：

1. `PaopaoRuntime` 承担了过多职责，已经接近 God Object。
2. `HarnessRunner` 虽然存在，但内部仍是“大循环 + 若干分支”，且核心还是 planner-first，不是 transcript-first。
3. Runtime API、Capability、Memory、Schedule、Inbox 这些边界在文档和 schema 中已经存在，但代码实现还没有形成对应服务。
4. 如果继续直接叠加 Browser、Memory、更多 Tool 或专用 Agent，后续重构成本会明显上升。

因此建议：

- 不做大爆炸重写
- 不先扩大量新功能
- 先完成 Runtime / Harness 的职责切分
- 在切分完成后，再继续扩工具、定时任务、记忆和子 Agent

## 3. 当前问题复盘

### 3.1 根问题

从第一性原理看，Agent 系统的核心不是“某次 planning prompt 选中了工具”，而是“系统能否围绕 assistant/tool 消息轨迹稳定推进、挂起、恢复、验证和沉淀状态”。

如果这个闭环没有被稳定收进同一套 harness 控制面里，后面每加一项能力，都会新增一条旁路。

当前代码最主要的问题不是功能不能用，而是“控制面还没有被收紧”。

### 3.2 现状症状

1. `packages/runtime/src/index.ts` 同时负责：
- 初始化数据目录
- 初始化数据库
- 组装 Harness 依赖
- Workspace / Conversation / Task 查询
- Task / Run / Step / ToolInvocation 写入
- Artifact 持久化
- Checkpoint 持久化
- Runtime 事件分发

2. `HarnessRunner` 负责了：
- LLM 回合上下文组装
- assistant / tool loop
- step 创建与更新
- attention 挂起
- 结束整理
- 错误恢复分支

3. Capability 层仍偏薄：
- 实际注册工具只有 `Read`、`Grep`、`Bash`
- Tool Registry 还没有形成更稳定的 capability bus

4. 文档中已存在但代码层尚未形成独立模块的能力包括：
- Memory
- Task Schedule / Scheduler
- Inbox
- Artifact 查询与读取
- 更完整的 Runtime API 控制面

### 3.3 如果不重构会发生什么

若直接继续做新功能，最容易出现 4 类后果：

1. 新功能继续回填进 `PaopaoRuntime`
- Runtime 会越来越像“全功能脚本类”

2. 新的控制逻辑继续回填进 `HarnessRunner`
- assistant turn、retry、browser、memory 逻辑会全部堆进一个执行循环

3. 不同能力各自维护自己的状态变化
- 任务状态机会逐步失真

4. UI 与 Runtime 之间的契约会逐渐漂移
- schema 有、表有、界面想要，但 API 不完整

## 4. 重构目标

本轮重构只追求 4 个目标。

### 4.1 目标一：Runtime 只保留“托管与控制面”

`Assistant Runtime` 只负责：

- 进程级初始化与生命周期
- 命令入口
- 事件出口
- Workspace 级会话托管
- 将任务请求投递给 Harness

它不再直接承载大量领域写逻辑。

### 4.2 目标二：Harness 成为唯一执行闭环

所有任务执行相关动作，都必须经由 Harness 控制：

- intake
- context build
- assistant turn
- tool act
- tool result 回注
- validation
- checkpoint / recovery
- commit

不能再让“某个新模块直接改任务状态”成为常态。

### 4.3 目标三：持久化能力形成明确 store / repository 层

所有 Task / Run / Step / ToolInvocation / Artifact / Memory / Inbox / Schedule 的读写，必须收敛到清晰的持久化边界上。

### 4.4 目标四：先把扩展点做稳，再继续扩功能

本轮重构的价值，不是立刻多做几个页面，而是为这些能力铺平路径：

- `Edit` / `Write` / `Glob` / `WebFetch` / `WebSearch`
- Memory 读写
- Schedule / Cron
- Inbox
- Artifact 面板
- Browser automation
- 专用 Agent / 子任务

## 5. 目标架构

建议把 `packages/runtime` 收敛为如下结构：

```text
packages/runtime/src/
  index.ts
  runtime/
    PaopaoRuntime.ts
    RuntimeApi.ts
    RuntimeEventBus.ts
    WorkspaceSessionService.ts
  harness/
    HarnessRunner.ts
    TaskIntake.ts
    ContextBuilder.ts
    LoopController.ts
    ValidationGate.ts
    SafetyGuard.ts
    CommitPipeline.ts
    RecoveryManager.ts
    types.ts
  persistence/
    SqliteRuntimeStore.ts
    TaskQueryStore.ts
    TaskCommandStore.ts
    ArtifactStore.ts
    MemoryStore.ts
    InboxStore.ts
    ScheduleStore.ts
    CheckpointStore.ts
  tooling/
    registry.ts
    types.ts
    tools/
  model/
  logging/
```

这里的关键不是目录美观，而是边界明确。

## 6. 模块职责建议

### 6.1 Runtime 层

#### `PaopaoRuntime`

只做装配与 API 暴露：

- 初始化数据库、logger、event bus、各类 store
- 初始化 harness
- 暴露 `openWorkspace`、`sendMessage`、`resumeTask`、`retryTask`
- 暴露 `listTasks`、`getTaskDetail`
- 后续再补 `listArtifacts`、`getArtifact`、`listInbox`、`markInboxRead`

#### `WorkspaceSessionService`

负责：

- 打开工作区
- 维护当前工作区元信息
- 获取或创建默认 conversation
- 管理工作区级上下文服务

它不负责运行任务。

#### `RuntimeEventBus`

负责：

- 统一发出 RuntimeEvent
- 统一订阅 / 反订阅
- 后续可接日志、指标、UI 推送桥接

### 6.2 Harness 层

#### `TaskIntake`

负责把输入标准化为执行请求：

- Chat message
- Resume
- Retry
- Schedule trigger
- Event trigger

固定产出：

- `taskId`
- `conversationId`
- `workspaceId`
- `executionIntent`
- `executionMode`

#### `ContextBuilder`

负责：

- 读取 task / conversation transcript / workspace / recent artifacts / memories
- 控制上下文预算
- 明确哪些上下文进入下一轮 assistant turn
- 为不同任务类型提供最小必要上下文

本模块引入后，`HarnessRunner` 不再自己拼 planner prompt，而是只消费统一 transcript 上下文。

#### `LoopController`

负责：

- 驱动 `assistant turn -> tool use -> tool result -> next turn`
- 管理 iteration 上限
- 管理 tool / agent / browser 等行动节点
- 明确何时 break、何时 suspend、何时继续

它是 `HarnessRunner` 最应被抽出的核心。

固定约束：

- transcript 是 loop 的主状态
- `TaskStep`、`ToolInvocation`、`Artifact` 都从 transcript 中投影出来
- `plan` 如果存在，也只是中间产物，不是执行真相源

#### `ValidationGate`

负责：

- 判断目标是否完成
- 判断结果是否只是“执行了工具”但未完成任务
- 决定成功、失败、待补充信息还是继续迭代

当前代码中的 `validating` 更接近“总结阶段”，不是真验证；这一点必须补上。
同时要明确，ValidationGate 不是主回答生成器；最终回答应优先来自最后一次 assistant turn。

#### `SafetyGuard`

负责：

- 在工具调用前进行统一安全检查
- 处理高危命令拦截
- 后续扩展 approval request 的前置判断

不要把安全规则散落在每个 Tool 内部。

#### `CommitPipeline`

继续保留，但职责更纯：

- 写 Task / Run / Step / ToolInvocation / Artifact
- 触发 event bus
- 在验证通过后统一写 summary / memory / inbox

### 6.3 Persistence 层

#### `TaskQueryStore`

只负责读：

- `listTasks`
- `getTaskDetail`
- `getConversationMessages`
- `getWorkspaceSnapshot`

#### `TaskCommandStore`

只负责任务执行态的写：

- create / queue / mark running / mark blocked / mark succeeded / mark failed
- createRun / resumeRun / updateRun
- createStep / updateStep
- createToolInvocation / finalizeToolInvocation

#### `ArtifactStore`

负责：

- artifact 元数据写入
- artifact 查询
- artifact 文件定位

#### `CheckpointStore`

负责：

- checkpoint 文件写入
- checkpoint 读取

#### `MemoryStore`

先只做最小实现：

- workspace memory 写入
- task summary memory 写入
- 查询接口预留

#### `InboxStore`

负责：

- task 完成 / 失败生成 inbox item
- mark read / archive

#### `ScheduleStore`

负责：

- task schedule CRUD
- next_run_at / last_run_at 更新

## 7. 迁移顺序

建议分 4 个阶段推进，每个阶段都必须可运行、可回滚。

### Phase 1：拆 Runtime 持久化边界

目标：

- 从 `index.ts` 中抽出 store 层
- 保持现有对外 API 不变
- 不改变现有 UI 行为

具体动作：

1. 抽 `TaskQueryStore`
2. 抽 `TaskCommandStore`
3. 抽 `ArtifactStore`
4. 抽 `CheckpointStore`
5. `PaopaoRuntime` 改为组合这些 store，而不是自己持有大量私有写方法

完成标准：

- `packages/runtime/src/index.ts` 显著缩小
- `HarnessPersistenceAdapter` 不再由大量 runtime 私有方法临时拼出
- 现有 typecheck 通过

### Phase 2：拆 Harness 内部角色

目标：

- 从 `HarnessRunner` 中抽出最关键控制模块

具体动作：

1. 抽 `ContextBuilder`
2. 抽 `LoopController`
3. 抽 `ValidationGate`
4. 抽 `SafetyGuard`
5. `HarnessRunner` 退化为 orchestration facade

完成标准：

- `HarnessRunner` 不再持有大段 prompt 构造、planner 分支和验证细节
- `validating` 阶段具备真实判断逻辑，而非仅 summary

### Phase 3：补 Runtime API 契约空缺

目标：

- 让文档中的 API 不再只是文档

具体动作：

1. 增加 `artifact.list`
2. 增加 `artifact.get`
3. 增加 `inbox.list`
4. 增加 `inbox.markRead`
5. 预留 `schedule` API

完成标准：

- Electron IPC 与 shared schema 对齐
- UI 可以开始独立做 Artifacts / Inbox 面板

### Phase 4：再扩能力，不再反向污染边界

目标：

- 在稳定边界上增加功能

优先顺序建议：

1. `Edit` / `Write` / `Glob`
2. `GitStatus` / `GitDiff` / `GitCommit`
3. Memory 最小闭环
4. Scheduler 最小闭环
5. `WebFetch` / `WebSearch`
6. Browser tool
7. 专用 Agent / 子任务

## 8. 不建议现在做的事

本轮重构不建议同时做以下事情：

1. 不建议同时重写桌面 UI
2. 不建议先引入复杂状态管理
3. 不建议先做多 Agent Swarm
4. 不建议先做复杂权限系统
5. 不建议先做云端 / 多租户

这些都会把“边界重构”稀释成“新需求并行开发”，风险太高。

## 9. 风险与控制

### 9.1 最大风险

最大的风险不是技术难，而是“拆到一半，功能继续往旧入口里加”。

如果边拆边继续把新逻辑塞回 `PaopaoRuntime` 或 `HarnessRunner`，重构很快会失效。

### 9.2 控制办法

1. 每个阶段都先收口，再加新能力
2. 新功能只允许落在新边界上
3. 尽量保持现有 API 不变，先做内部迁移
4. 每阶段结束后都检查：
- task 状态机是否仍闭合
- event contract 是否仍成立
- typecheck 是否通过

## 10. 验收标准

完成本轮重构后，至少应达到以下状态：

1. Runtime 不再直接持有大部分 SQL 写逻辑
2. Harness 的 `context / message loop / validation / safety / commit / recovery` 职责可定位到独立模块
3. Runtime API 与文档中的 MVP 契约基本对齐
4. 后续新增 Tool、Memory、Schedule、Inbox 时，不需要继续改动核心大文件的主流程
5. `packages/runtime/src/index.ts` 与 `HarnessRunner.ts` 的体量和职责显著收缩

## 11. 建议的下一步

如果按“投入最小、收益最大”的原则推进，建议下一步直接做：

1. Phase 1：拆出 `TaskQueryStore`、`TaskCommandStore`、`ArtifactStore`、`CheckpointStore`
2. 在此基础上，再进入 Phase 2，把 `LoopController` 和 `ValidationGate` 从 `HarnessRunner` 中拆出

原因：

- 这两步最直接降低结构耦合
- 不会影响当前桌面端 MVP 的基本使用
- 能为后续功能扩展提供稳定落点

一句话总结：

这轮重构的本质，不是为了“代码更漂亮”，而是为了让 `paopaobot` 真正从“planner 驱动的任务 demo”过渡到“message-loop 驱动的可持续 harness 系统”。
