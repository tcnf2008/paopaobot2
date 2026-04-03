# 泡泡Bot MVP UI 页面清单与关键流 v0.1

## 1. 文档目标

本文档基于当前系统架构和桌面端信息架构，定义第一版 MVP 的：

- UI 页面清单
- 关键用户流
- 基础组件清单

这里补充一个固定前提：

- UI 不是直接面向模型回复，而是面向 harness 驱动的 `task / taskRun / attention / artifact` 控制面
- transcript 是执行真相源，但默认以下沉方式在 Task Detail 中查看，而不是铺满 Chat

本文档的用途不是替代信息架构，而是把“该做哪些页面、先画哪些流、需要哪些组件”落成可直接进入线框和 Figma 的设计基线。

本文档补充以下设计文档：

- [系统架构文档 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/system-architecture-v0.1.md)
- [桌面端信息架构 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/desktop-information-architecture-v0.1.md)
- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)
- [Artifact 与 Tool Result Persistence 机制 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/artifact-and-tool-result-persistence-v0.1.md)

## 2. MVP 范围与固定约束

本阶段 UI 设计固定遵守以下约束：

1. 一级导航固定为：
- `Chat`
- `Tasks`
- `Inbox`
- `Artifacts`

2. 应用级入口固定为：
- `Workspace Switcher`
- `Settings`

3. 首版不做：
- 独立 `Approvals` 页面
- 审批流 UI
- 独立 `Schedules` 页面
- 浏览器自动化专用面板

4. 任务关系固定为：
- 一条用户消息最多关联一个主任务卡片
- 子任务不在聊天流中独立挂卡
- 子任务信息下沉到任务详情

5. 定时任务固定为：
- 作为任务来源和筛选维度并入 `Tasks`
- 不单独成为一级导航或独立页面

6. Artifact 默认曝光规则固定为：
- `diff` / `file` / `report` 作为结果产物默认上浮
- `log` / `tool_result` / `transcript` 作为执行产物默认下沉

7. Harness 控制面固定要求：
- `resume` 与 `retry` 必须是两个独立动作
- `waiting_user` / `blocked` 必须在界面中显示明确原因
- `harness phase` 必须在 Task Card、Task List、Task Detail 至少一处稳定可见

8. 首版 Figma 视觉稿固定采用 `dark` 方向：
- 当前阶段先设计 dark 主题页面
- 不要求首版同时产出 light 主题
- 该约束用于首版视觉设计，不等于后续产品只支持 dark mode

9. 首版 dark 视觉稿应满足：
- 背景、容器、分隔层级必须清晰
- 重点状态和主操作在深色背景下仍保持足够对比
- 不依赖纯黑和纯白硬碰硬解决层级问题
- 任务状态、未读、失败、运行中等反馈在 dark 主题下必须可区分

## 3. 页面清单

### 3.1 App Shell

定位：

- 所有视图共享的桌面应用壳层

主要区域：

- 左侧主导航
- 左下角工作区入口
- 左下角设置入口
- 中间主视图区
- 右侧可开合详情面板

必须支持：

- 在任意一级视图间切换
- 展示当前工作区名称
- 打开工作区切换器
- 打开设置
- 在有上下文时展开右侧详情面板

不包含：

- 多标签页
- 可自定义布局

### 3.2 首次启动 / 无工作区空状态

定位：

- 应用第一次启动或当前没有可用工作区时的首屏

目标：

- 让用户先完成“打开一个本地项目目录”

必须包含：

- 当前产品一句话说明
- `打开工作区` 主操作
- 最近工作区列表（如果有）
- 打开失败时的错误反馈

成功后跳转：

- 默认进入 `Chat`

### 3.3 Chat 页面

定位：

- 用户提出目标的主入口

中区结构：

1. `Session Rail`
- 会话列表
- 新建会话入口

2. `Conversation`
- 消息流
- 输入框
- 嵌入式任务卡片

右侧详情：

- 默认打开当前选中任务的 `Task Detail`
- 或打开当前选中产物的 `Artifact Preview`

必须包含：

- 会话列表项
- 用户消息
- assistant 消息
- 系统事件消息
- 主任务卡片
- 底部输入框
- 发送中状态

任务卡片至少还应包含：

- `UI status`
- `harness phase`
- `attention` 标记
- 主操作按钮：按状态显示 `查看` / `resume` / `retry`

必须支持：

- 发起一个新目标
- 在消息流中看到对应主任务卡片
- 点击任务卡片打开任务详情
- 在任务完成后看到总结性回复
- 在任务详情中查看 transcript 驱动的执行轨迹

明确不做：

- 在聊天流中展开完整 run / step / tool 日志
- 在聊天流中逐条铺开全部 tool use / tool result
- 在聊天流中并排展示多个子任务卡片

### 3.4 Tasks 页面

定位：

- 系统执行事实的主页面

中区结构：

1. `Task Filter Bar`
- 全部
- 运行中
- 待开始
- 待关注
- 已完成
- 失败
- 已取消
- 后台任务
- 定时任务

2. `Task List`
- 任务列表

右侧详情：

- 当前任务详情

必须包含：

- 任务列表项
- UI 状态标签
- harness phase
- attention reason
- 来源
- 执行模式
- 当前主执行 Agent
- 最近更新时间
- 关联会话入口

必须支持：

- 筛选任务
- 打开任务详情
- 从任务跳回会话
- 对失败任务执行重试
- 对 `waiting_user` / `blocked` 任务执行继续处理
- 对后台任务查看最近进度
- 对定时任务查看 `next_run_at`

### 3.5 Inbox 页面

定位：

- 异步结果回流入口

中区结构：

1. `Inbox List`
- 消息列表

右侧详情：

- Inbox Item 上下文摘要
- 对应任务或产物的快捷入口

首版支持的条目类型：

- `task_completed`
- `task_failed`
- `info`

其中：

- 需要用户继续处理的任务，可先以高优先级 `info` 呈现

必须包含：

- 未读状态
- 时间
- 标题
- 简短摘要
- 关联任务

必须支持：

- 标记已读
- 打开任务详情
- 回到原会话
- 打开关键产物

### 3.6 Artifacts 页面

定位：

- 结果层入口

中区结构：

1. `Artifact Filter Bar`
- 默认结果产物
- 执行产物
- 类型筛选

2. `Artifact List`
- 产物列表

右侧详情：

- 产物预览

默认展示：

- `diff`
- `file`
- `report`

二级筛选展示：

- `log`
- `tool_result`
- `transcript`

必须支持：

- 打开产物预览
- 跳到来源任务
- 识别不同类型的打开方式

### 3.7 Task Detail 面板

定位：

- `Chat` 和 `Tasks` 的共享详情面板

结构：

1. `Overview`
- 标题
- goal
- raw status
- UI status
- harness phase
- attention reason
- latest validation result
- final assistant result
- latest run
- trigger source
- `next_run_at`（如适用）

2. `Runs`
- 运行尝试列表

3. `Steps`
- 当前 run 的时间线

4. `Agents`
- agent 链路

5. `Tool Calls`
- 工具调用列表

6. `Artifacts`
- 当前任务产物列表

7. `Controls`
- `resume`
- `retry`
- `open conversation`

必须支持：

- 查看当前 harness phase
- 重试任务
- 继续一个等待用户输入或阻塞解除后的任务
- 查看失败原因
- 打开任务产物
- 跳回原会话

### 3.8 Artifact Preview 面板

定位：

- `Tasks` 和 `Artifacts` 的共享预览面板

必须支持的预览类型：

- `diff`
- `report`
- `file` 文本预览
- `log`
- `tool_result`
- `transcript`

必须包含：

- 标题
- 类型
- 来源任务
- 创建时间
- 大小
- preview 内容
- `打开完整文件` 或系统打开入口

### 3.9 Settings 页面

定位：

- 通过应用级入口打开的轻量设置页或设置面板

首版只做最小设置集：

- 默认工作目录
- 模型供应商
- 默认模型

可延后：

- 浏览器配置
- 连接器配置
- 高级运行参数

## 4. 关键流

### 4.1 首次启动并打开工作区

```text
应用启动
-> 发现当前无工作区
-> 展示空状态页
-> 用户点击“打开工作区”
-> 选择本地目录
-> 系统创建或激活 workspace
-> 跳转 Chat
```

设计重点：

- 空状态不能像错误页
- 成功后应明确展示当前工作区已切换

### 4.2 Chat 发起同步任务

```text
用户在 Chat 输入目标
-> assistant 进入处理态
-> 消息流出现主任务卡片
-> 卡片状态与 harness phase 更新为运行中
-> 用户可点开 Task Detail
-> 任务完成
-> assistant 返回总结
-> 任务状态更新为已完成
```

设计重点：

- 任务创建反馈必须足够快
- 聊天里只显示摘要，不堆执行细节

### 4.3 Chat 发起后台任务

```text
用户在 Chat 发起目标
-> 系统创建后台任务
-> 消息流出现主任务卡片
-> 用户离开当前会话
-> 后台任务继续执行
-> 完成或失败后写入 Inbox
-> 用户从 Inbox 回到 Task Detail 或 Artifact
```

设计重点：

- 用户离开页面后，任务仍被视为可追踪对象
- Inbox 必须成为稳定回流入口

### 4.4 在 Tasks 中查看失败任务并重试

```text
用户进入 Tasks
-> 筛选“失败”
-> 打开某个任务详情
-> 查看失败原因 / validation 结论 / 最近 run / steps
-> 点击重试
-> 生成新的 run
-> 状态切回运行中
```

设计重点：

- 失败原因要在 Overview 首屏可见
- “重试”是首版高频动作，不能藏太深

### 4.5 在 Tasks 中继续一个等待用户处理的任务

```text
用户进入 Tasks
-> 筛选“待关注”
-> 打开某个任务详情
-> 看到 attention reason 与当前 harness phase
-> 用户补充输入或确认已处理阻塞
-> 点击 resume
-> 原 taskRun 从 suspended 恢复
-> 状态回到运行中
```

设计重点：

- `resume` 必须和 `retry` 明确区分
- 用户要先理解“为什么停住”，再执行继续

### 4.6 从 Task Detail 打开结果产物

```text
用户在 Chat 或 Tasks 打开 Task Detail
-> 查看 Artifacts 区块
-> 点击某个产物
-> 右侧切换为 Artifact Preview
-> 用户继续查看 preview
-> 需要时打开完整文件或跳到 Artifacts 页面
```

设计重点：

- 任务详情和产物预览应共用同一右侧面板容器
- 结果产物优先于执行产物展示

### 4.7 查看定时任务状态

```text
用户进入 Tasks
-> 筛选“定时任务”
-> 查看任务详情
-> 看到 trigger source = schedule
-> 看到 next_run_at
-> 查看最近一次 run 和结果
```

设计重点：

- 首版不要把定时任务做成单独产品心智
- 让用户感知“它还是任务，只是触发方式不同”

## 5. 组件清单

### 5.1 应用壳层组件

- `AppSidebar`
- `PrimaryNavItem`
- `WorkspaceSwitcher`
- `SettingsEntry`
- `MainPanelLayout`
- `DetailPanel`
- `PanelHeader`

### 5.2 通用反馈组件

- `EmptyState`
- `LoadingState`
- `ErrorState`
- `InlineNotice`
- `Toast`
- `Badge`

### 5.3 Chat 组件

- `SessionList`
- `SessionListItem`
- `ConversationHeader`
- `MessageBubble`
- `SystemEventRow`
- `Composer`
- `ComposerInput`
- `TaskCard`
- `TaskCardStatus`
- `TaskCardQuickActions`

### 5.4 Tasks 组件

- `TaskFilterBar`
- `TaskFilterChip`
- `TaskList`
- `TaskListItem`
- `TaskStatusBadge`
- `HarnessPhaseBadge`
- `AttentionReasonBadge`
- `ExecutionModeBadge`
- `AgentTag`
- `ResumeButton`
- `RetryButton`

### 5.5 Task Detail 组件

- `TaskOverviewSection`
- `TaskControlBar`
- `TaskRunList`
- `RunListItem`
- `StepTimeline`
- `StepTimelineItem`
- `AgentRunList`
- `ToolCallList`
- `ToolCallRow`
- `TaskArtifactList`
- `TaskArtifactRow`

### 5.6 Inbox 组件

- `InboxList`
- `InboxItemRow`
- `UnreadDot`
- `InboxTypeBadge`
- `InboxDetailCard`

### 5.7 Artifact 组件

- `ArtifactFilterBar`
- `ArtifactList`
- `ArtifactListItem`
- `ArtifactKindBadge`
- `ArtifactPreviewHeader`
- `ArtifactPreviewBody`
- `PreviewTextBlock`
- `OpenFileButton`

### 5.8 状态映射组件

- `TaskUiStatusMapper`
- `TaskUiStatusBadge`
- `TaskStatusLegend`

说明：

- `TaskUiStatusMapper` 不是纯视觉组件，而是设计和前端共享的状态映射约束
- 需要统一处理 `raw status` 到 `UI status` 的展示规则

## 6. 设计优先级

建议按以下顺序进入 Figma：

1. `App Shell`
2. `首次启动 / 无工作区空状态`
3. `Chat`
4. `Task Detail 面板`
5. `Tasks`
6. `Inbox`
7. `Artifacts`
8. `Settings`

建议先画以下关键线框：

1. 空状态打开工作区
2. Chat 发起同步任务
3. Tasks 查看失败任务并重试
4. Inbox 回到结果
5. Task Detail 打开 Artifact Preview

## 7. 固定结论

本阶段可作为 MVP UI 开工基线的固定结论如下：

1. 首版先验证“目标输入 -> 任务执行 -> 结果回流”闭环。
2. `Chat` 是入口，`Tasks` 是执行事实主视图，`Inbox` 是异步回流入口，`Artifacts` 是结果层入口。
3. 工作区切换和设置必须进入首版，但不占一级导航。
4. 一条用户消息只承载一个主任务卡片。
5. 审批流 UI 不进入首版。
6. 定时任务不独立成页，而是并入 `Tasks`。
7. `Artifacts` 默认只上浮高语义结果产物。
8. 首版 Figma 视觉稿先按 dark 主题设计。

---

版本：v0.1  
状态：Draft  
适用阶段：第一版 MVP UI 设计
