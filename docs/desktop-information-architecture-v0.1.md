# 泡泡Bot 桌面端信息架构 v0.1

## 1. 文档目标

本文档定义 `paopaobot` 桌面端在 MVP 阶段的信息架构，用于回答以下问题：

- 桌面 App 的核心页面如何划分
- 聊天、任务、执行细节、产物、通知之间如何组织
- 用户如何从“说一句话”进入“看见任务执行”
- 多任务、多会话、异步结果如何在界面中被理解
- 桌面端如何显式呈现 harness 的控制状态，而不把系统做成纯聊天记录或日志浏览器

本文档补充以下主设计文档：

- [系统架构文档 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/system-architecture-v0.1.md)

相关子设计文档：

- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)
- [Artifact 与 Tool Result Persistence 机制 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/artifact-and-tool-result-persistence-v0.1.md)
- [Memory 存储机制 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/memory-storage-v0.1.md)
- [MVP UI 页面清单与关键流 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/mvp-ui-page-list-and-flows-v0.1.md)

## 2. 设计目标

桌面端信息架构必须满足：

1. 用户能自然地从聊天进入任务执行视角
2. 用户能区分“系统说了什么”和“系统实际做了什么”
3. 用户能同时管理多个任务，而不依赖一个线性的对话流
4. 异步任务完成后，用户能通过 Inbox 或任务视图回到结果
5. 复杂执行细节存在，但默认不打扰普通聊天体验
6. 用户能看见 harness 当前在做什么，以及下一步是“继续执行 / 等用户 / 可重试 / 已验证完成”
7. 当用户需要时，能看到 assistant/tool transcript 这条执行真相链，而不是只看 summary

## 3. 核心原则

### 3.1 聊天是入口，不是全部

用户通常从聊天发起目标，但聊天视图不应承载全部执行细节。

因此桌面端必须把：

- `Conversation`
- `Task`
- `Artifact`
- `Inbox`

拆成不同层级的可访问对象。

### 3.2 任务必须可见

同一个聊天里可能触发多个任务，因此任务必须作为独立信息单元展示，而不是仅藏在 assistant 回复中。

### 3.3 Harness 状态必须可见

既然系统采用 `agent harness` 模式，桌面端就不能只显示最终任务状态。

至少要让用户看见：

- 当前 `UI status`
- 当前 `harness phase`
- 是否处于 `attention required`
- 下一步主动作是 `resume`、`retry`、`open artifact` 还是等待完成

### 3.4 默认简洁，按需展开

默认界面只显示高价值摘要：

- 任务状态
- 最近一步
- 结果概述

更细的执行信息按需展开：

- step
- tool calls
- assistant/tool transcript
- agent runs
- artifacts

### 3.5 Inbox 是异步入口

异步任务不能只依赖原聊天线程找回。

因此需要单独的 Inbox，承载：

- 任务完成
- 任务失败
- 系统提醒

## 4. 顶层信息架构

桌面端 MVP 采用 4 个一级视图：

1. `Chat`
2. `Tasks`
3. `Inbox`
4. `Artifacts`

推荐整体布局：

```text
┌────────────────────────────────────────────────────────────────┐
│ Sidebar                    │ Main Panel       │ Detail Panel   │
│                            │                  │                │
│ Chat                       │ Session Rail +   │ Task Detail    │
│ Tasks                      │ Conversation     │ Artifact Detail│
│ Inbox                      │ Task / Inbox /   │ Run Trace      │
│ Artifacts                  │ Artifact List    │                │
│ ------------------------   │                  │                │
│ Workspace Switcher         │                  │                │
│ Settings Entry             │                  │                │
└────────────────────────────────────────────────────────────────┘
```

说明：

- 左侧是固定导航和应用级入口
- 中间是当前一级视图的列表或主内容，必要时可在内部再分成“列表 + 内容”
- 右侧是可开合的上下文详情面板

右侧详情面板的设计目标不是“把所有日志都塞进去”，而是承担 harness 控制面：

- 当前 phase
- 挂起/阻塞原因
- validation 结果
- 关键证据与可执行动作

补充约束：

- 默认聊天流不展开完整 transcript
- 但任务详情必须能查看 transcript 驱动的执行轨迹

- `Workspace Switcher` 与 `Settings` 不单独作为一级视图
- 第一版 MVP 不做独立 `Approvals` 页面
- 第一版 MVP 不做独立 `Schedules` 页面

## 5. 一级导航设计

### 5.1 `Chat`

作用：

- 作为用户发起目标的主入口
- 展示对话历史
- 在消息流中嵌入任务卡片
- 展示最小 harness 反馈，而不是完整执行追踪

### 5.2 `Tasks`

作用：

- 全局查看任务
- 按状态筛选
- 查看任务执行详情
- 支持失败重试、继续执行
- 成为 harness 控制状态的主视图

### 5.3 `Inbox`

作用：

- 收取异步结果
- 告知用户哪些任务需要注意
- 作为“回到某个任务/结果”的二次入口

### 5.4 `Artifacts`

作用：

- 统一查看任务产物
- 浏览 diff、报告、导出内容和执行产物

### 5.5 `Workspace & Settings`

作用：

- 在侧边栏底部展示当前工作区
- 支持切换或打开本地工作区
- 提供 `Settings` 入口

首版要求：

- 首次启动时必须先处理“选择/打开工作区”空状态
- 进入应用后，所有会话、任务、Inbox、Artifacts 默认绑定当前工作区

## 6. Chat 视图

### 6.1 目标

Chat 视图不是仅仅显示对话文本，而是“对话 + 任务嵌入流”。

### 6.2 结构

Chat 视图整体仍服从“左导航 + 中主视图 + 右详情”三栏结构。

其中中主视图内部再分为两块：

1. 会话列表
2. 当前对话流

右侧详情面板按需打开，默认展示与当前消息相关的任务详情或 Artifact 预览。

### 6.3 会话列表

会话列表显示：

- 标题
- 最近更新时间
- 关联任务数量
- 是否有未读异步结果

### 6.4 对话流

消息流中显示：

- 用户消息
- assistant 回复
- 系统事件消息
- 与该消息关联的主任务卡片

说明：

- 聊天里的 assistant 回复默认显示高价值内容
- tool use / tool result 不要求全部在聊天流铺开
- 但它们必须作为任务详情中的可查看 transcript 存在

任务卡片应显示：

- 任务标题
- 当前状态
- 当前 harness phase
- attention 标记
- 最近一步
- 最近更新时间
- 快速操作入口

### 6.5 聊天中的任务呈现

同一对话里的任务不直接展开所有执行日志，而是以卡片形式嵌入。

v0.1 固定约束：

- 一条用户消息最多关联一个主任务卡片
- 子任务不在聊天流中独立挂卡
- 子任务信息进入任务详情中的 `Runs / Steps / Agents` 层查看

卡片点击后：

- 右侧打开任务详情
- 或跳转到 Tasks 视图并聚焦该任务

### 6.6 Chat 视图适合展示的内容

- 高层结果总结
- 简短执行进度
- 任务卡片

不适合直接长期堆叠：

- 大量工具调用日志
- 大量 step 明细
- 大型 Artifact 正文

## 7. Tasks 视图

### 7.1 目标

Tasks 视图是“系统实际做了什么”的主视图。

### 7.2 结构

Tasks 视图分为：

1. 任务筛选栏
2. 任务列表
3. 任务详情

### 7.3 任务列表字段

每条任务至少显示：

- 标题
- UI 状态
- harness phase
- attention reason
- 来源
- 执行模式
- 当前主执行 Agent
- 最近更新时间
- 关联会话

### 7.4 筛选维度

MVP 支持：

- 全部
- 运行中
- 待开始
- 待关注
- 已完成
- 失败
- 已取消
- 后台任务
- 定时任务

v0.1 固定 UI 状态映射：

- `draft` / `planned` / `queued` -> `待开始`
- `running` -> `运行中`
- `waiting_user` / `blocked` -> `待关注`
- `succeeded` -> `已完成`
- `failed` -> `失败`
- `cancelled` -> `已取消`

设计稿需要为上述 UI 状态提供固定颜色、图标和可操作按钮。

同时固定：

- `waiting_user` 和 `blocked` 必须在列表上有显式“待处理原因”
- `resume` 与 `retry` 必须是不同语义的按钮，不允许混成一个“再试一次”

### 7.5 任务详情结构

任务详情按层级展示：

1. `Overview`
- goal
- raw status
- UI status
- harness phase
- attention reason
- latest validation result
- final assistant result
- latest run
- trigger source
- 若为定时任务，显示 `next_run_at`

2. `Runs`
- 每次尝试的 run 列表

3. `Steps`
- 当前 run 的 step 时间线

4. `Agents`
- 当前 run 的 agent 链路

5. `Tool Calls`
- 当前 run 的工具调用列表

6. `Artifacts`
- 该任务产物列表

7. `Controls`
- `resume`
- `retry`
- 跳回会话
- 打开关键 Artifact

### 7.6 任务详情默认视图

默认优先显示：

- Overview
- Steps 时间线
- Artifacts
- Controls

Agent 和 Tool Call 作为二级展开内容。

Overview 首屏至少要回答四个问题：

1. harness 当前处在哪个 phase
2. 任务为什么停住或为什么成功
3. 用户现在可以做什么
4. 哪些 Artifact/证据最值得先看

## 8. Inbox 视图

### 8.1 目标

Inbox 是异步结果入口，不是聊天副本。

### 8.2 支持的 Inbox 类型

- `task_completed`
- `task_failed`
- `info`
- `attention_required` 可作为 `info` 的一种高优先级样式呈现

### 8.3 每条 Inbox Item 显示

- 标题
- 简短摘要
- 关联任务
- 时间
- 已读/未读状态

### 8.4 用户动作

用户点击后应能：

- 打开任务详情
- 回到原会话
- 直接打开关键 Artifact
- 如果该项对应 `waiting_user`，直接进入 `resume` 动作入口

## 9. Artifacts 视图

### 9.1 目标

Artifacts 视图是结果层入口。

### 9.2 支持的产物类型

默认结果产物：

- `diff`
- `file`
- `report`

执行产物：

- `log`
- `tool_result`
- `transcript`

浏览器能力进入第二版 MVP 后再扩展：

- `screenshot`
- `web_extract`

### 9.3 列表字段

- 标题
- 类型
- 来源任务
- 创建时间
- 大小

默认列表行为：

- 全局 `Artifacts` 视图默认只展示结果产物
- `log / tool_result / transcript` 进入“执行产物”筛选后再展示

### 9.4 打开行为

根据类型不同：

- 文本类：内置预览
- diff：结构化 diff 视图
- 文件：打开系统文件或内置查看器
- log/tool_result：显示 preview，并支持打开完整文件

## 10. 关键对象之间的跳转

### 10.1 Conversation -> Task

在聊天中点击任务卡片，进入任务详情。

### 10.2 Task -> Conversation

在任务详情中可回跳到触发它的聊天消息。

### 10.3 Task -> Artifact

在任务详情中直接打开任务产物。

### 10.4 Inbox -> Task / Artifact / Conversation

Inbox 条目应支持至少一个主跳转目标，并保留次级跳转入口。

如果任务当前需要人工继续，主跳转目标应优先落到 `Task Detail` 的控制面，而不是只回聊天。

## 11. 默认用户流

### 11.1 同步任务

```text
Chat 发起目标
-> 消息流出现任务卡片
-> 卡片状态与 harness phase 持续更新
-> 用户点击卡片看任务详情
-> 完成后在聊天中看到总结
```

### 11.2 后台任务

```text
Chat 发起后台任务
-> 用户离开当前对话
-> 任务完成后进入 Inbox
-> 用户从 Inbox 打开任务结果
```

如果后台任务进入 `waiting_user` 或 `blocked`：

```text
后台任务执行中
-> harness 进入 attention required
-> Inbox 出现提醒
-> 用户打开 Task Detail
-> 用户点击 resume 或查看阻塞证据
```

### 11.3 多任务会话

```text
同一 Conversation 中连续发出多条用户消息
-> 每条消息最多创建一个主 Task
-> 用户在聊天流里看到各自主任务卡片
-> 更细的子任务信息在 Tasks 视图统一查看
```

## 12. 信息层级

桌面端的信息层级应固定为：

1. `Conversation`
- 用户和 assistant 的对话层

2. `Task`
- 工作单元层

3. `Harness Control`
- phase
- validation
- checkpoint / attention
- resume / retry actions

4. `Run / Step / Agent / Tool`
- 执行追踪层

5. `Artifact`
- 结果层

6. `Inbox`
- 异步入口层

其中：

- Chat 侧重第 1 层和第 2 层
- Tasks 侧重第 2 层、第 3 层和第 4 层
- Artifacts 侧重第 5 层
- Inbox 作为跨层导航入口

## 13. MVP 范围约束

第一版 MVP 必做：

- Chat
- Tasks
- Inbox
- Artifacts
- Workspace Switcher 与 Settings 入口
- 任务卡片嵌入聊天流
- Task 详情中的 run/step/tool/artifact 展示
- 一条用户消息对应一个主任务卡片
- 定时任务并入 Tasks 视图

第一版 MVP 可延后：

- 自定义布局
- 多标签页
- 复杂可视化执行图
- 浏览器自动化专用面板
- 独立 Schedules 页面
- 审批流 UI
- 高级筛选与搜索

## 14. 固定决策

本阶段固定以下信息架构决策：

1. 聊天是入口，但不是执行细节主视图。
2. 任务必须以独立视图和独立详情存在。
3. 对话流中必须嵌入任务卡片。
4. 桌面端必须显式呈现 harness 的 phase、attention 和可执行动作。
5. 异步任务结果必须通过 Inbox 回流。
6. Artifacts 必须作为独立一级视图存在。
7. 默认界面采用“左导航 + 中主视图 + 可开合右详情”的三栏结构。
8. `Workspace Switcher` 与 `Settings` 放在应用级入口，不单独占一级导航。
9. 一条用户消息最多关联一个主 Task，子 Task 不在聊天流单独挂卡。
10. 定时任务首版并入 `Tasks`，不单独做页面。
11. 全局 `Artifacts` 默认只展示高语义结果产物，执行产物默认下沉。
12. 第一版 MVP 不做审批流 UI。
13. 浏览器自动化面板不进入第一版 MVP。

---

版本：v0.1  
状态：Draft  
适用阶段：第一版 MVP
