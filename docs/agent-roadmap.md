# 通用智能助理 Agent 路线图

## 1. 这份文档要解决什么问题

当前 `paopaobot2` 已经不是一个空白原型。

它已经具备：

- transcript 驱动的 query loop
- 统一 tool pipeline
- project / user / agent memory
- task / subagent sidechain
- browser / web / bash / file editing 能力
- desktop 容器与基础可视化

但“已经有 agent runtime”不等于“已经有通用智能助理”。

从第一性原理看，一个通用智能助理要真正可用，至少要同时满足四个条件：

1. 能稳定完成复杂任务，而不是偶尔完成
2. 能在前台会话之外持续运行后台任务
3. 能安全接入外部系统，形成复合工作流
4. 能用明确指标持续优化，而不是靠主观体验判断

这份路线图的目标，就是回答：

1. 当前系统已经完成到哪一层
2. 接下来最应该补哪几层
3. 每一阶段的交付物是什么
4. 如何判断这一阶段是否真的做成了

## 2. 当前阶段判断

### 2.1 已完成的核心能力

当前仓库已经完成了一个 `coding-oriented agent runtime` 的主骨架：

- `QueryLoop` 已形成 transcript-first 的 agent loop
- `ToolExecutionPipeline` 已形成 `tool_use -> tool_result -> next turn` 的闭环
- `MemoryStore + MemoryExtractionPipeline` 已形成长期记忆与抽取机制
- `TaskStore + Subagent` 已形成 sidechain task 执行模型
- `BrowserSessionManager` 已形成 browser session 与页面复用能力
- `SkillCatalogService` 已形成方法论资产的基础承载层

因此，本项目当前最准确的定位不是“通用智能助理”，而是：

**一个已经成型、但仍偏向 coding 工作流的本地 agent runtime。**

### 2.2 还没有完成的关键层

当前最明显的短板不是“工具太少”，而是以下四层仍不够强：

1. `Planner / Verifier`
   现在更像能连续调工具的 loop，还不够像能稳定拆解和验收复杂任务的任务系统。
2. `Automation Runtime`
   还缺定时触发、后台心跳、重试、收件箱投递等“主动运行层”。
3. `Integration Platform`
   还缺面向邮箱、日历、文档、PPT、第三方 SaaS 的统一能力接入层。
4. `Eval / Policy / Routing`
   还缺系统化评测、模型路由、权限策略、失败恢复和成本控制。

## 3. 北极星目标

建议把长期目标拆成三个层级，而不是一步追求“大而全”。

### 3.1 第一层：强 coding agent

目标：

- 对标 `Claude Code / Codex` 的核心工作流
- 在本地 workspace 中稳定完成中等复杂度代码任务
- 支持读代码、搜索、编辑、测试、复盘、子任务委派

### 3.2 第二层：强 automation agent

目标：

- 把前台聊天能力扩展为可持续执行的后台任务系统
- 支持定时任务、长任务、恢复、失败重试、结果投递

### 3.3 第三层：通用工作助理

目标：

- 通过插件或 capability adapter 连接浏览器之外的外部系统
- 支持文档、PPT、网页、日历、邮件、知识整理等复合任务

## 4. 总体策略

建议路线：

1. 先把 `coding agent` 做强
2. 再把 `automation runtime` 做实
3. 最后扩展成 `general assistant platform`

原因很简单：

- coding 任务最容易形成高质量 eval
- coding 场景最能暴露 loop、tool、memory、subagent 的真实问题
- 如果 coding 核心不稳，往上叠浏览器、PPT、自动化，只会放大不稳定性

## 5. 里程碑规划

## 5.1 M1：Coding Agent 强化版

### 目标

把当前系统从“能运行的 agent runtime”提升到“能稳定完成复杂 coding task 的 agent”。

### 交付物

- 明确的 `planner -> execute -> verify -> summarize` 四阶段运行模型
- 更强的任务分解与子任务委派策略
- 更稳定的错误恢复与重试策略
- 统一的验证器接口
- 一套真实任务评测集

### 必做项

1. 引入显式 `Plan` 对象
   当前 task 主要承载“状态”，还缺“步骤、依赖、验收条件”的显式结构。
2. 引入 `Verifier` 阶段
   模型完成修改后，不应直接结束，而应根据任务类型自动选择验证动作。
3. 增强 `Subagent` 调度策略
   让主 agent 明确知道什么时候应委派 explorer、什么时候应委派 worker。
4. 统一失败恢复
   把常见失败分为：工具失败、验证失败、模型失败、权限失败、环境失败，并定义恢复动作。
5. 建立 eval 基线
   从真实 coding 任务中构建 20 到 50 个 benchmark，用于回归。

### 验收标准

- 对同一组 coding 任务，多次运行成功率明显稳定
- 复杂任务能主动分解而不是陷入长回合试错
- 失败时能生成高质量阻塞说明，而不是泛化报错
- 每次改动都能给出明确验证结论

### 推荐 backlog

- P0: `TaskSnapshot` 增加 steps / acceptance / verification summary
- P0: 在 `QueryLoop` 中引入阶段状态，而不是只靠 session status
- P0: 新增 `VerifyTask` 或 `TaskVerify` 工具，统一封装测试与验收
- P0: 为 `Subagent` 增加调用准则与回收策略
- P0: 新增 `evals/` 目录与 scripted benchmark runner
- P1: 根据任务类型动态选择验证动作
- P1: 增加失败分类与恢复策略表
- P1: 增加“先计划后执行”的可选工作模式
- P2: 增加跨轮计划更新与阶段可视化

## 5.2 M2：Automation Runtime

### 目标

让 agent 从“用户在前台对话时工作”升级到“能在后台持续运行并按时间触发”。

### 交付物

- automation 对象模型
- cron / heartbeat 触发器
- 后台 run 队列
- 失败重试与中断恢复
- 收件箱式结果投递

### 必做项

1. 把 `session` 和 `run` 分开
   session 是对话上下文，run 是一次执行实例；后台自动化不能直接复用前台会话模型。
2. 引入 automation registry
   统一描述“做什么、何时运行、在哪个 workspace 运行、产物发到哪里”。
3. 引入后台执行器
   让 run 可以脱离当前窗口生命周期存在。
4. 引入 inbox / notification 机制
   自动化任务不能只把结果写到 transcript，还要给用户明确的结果入口。

### 验收标准

- 应用关闭再打开后，后台任务状态可恢复
- 定时任务能稳定执行，并能区分成功、失败、重试中
- 用户能查看每次自动化 run 的输入、输出、产物和错误

### 推荐 backlog

- P0: 定义 `AutomationSnapshot`、`RunSnapshot`
- P0: 增加 `AutomationStore`
- P0: 增加 cron 调度器与 run queue
- P0: 增加 run 日志与 artifact 关联
- P1: 增加 retry policy / dead-letter 机制
- P1: 桌面端增加 automation 列表与 run 详情
- P2: 增加 heartbeat 主动检查型任务

## 5.3 M3：Integration / Plugin Platform

### 目标

把工具系统从“内建工具集合”升级为“可扩展能力平台”。

### 交付物

- capability adapter 或 plugin SDK
- 权限模型
- 外部系统连接器
- 统一的 capability 生命周期

### 必做项

1. 抽象 capability contract
   统一输入、输出、artifact、权限、会话复用、失败语义。
2. 区分三类能力
   `stateless api`、`stateful session`、`long-running job`。
3. 先实现少量高价值连接器
   不要一开始铺太广，优先选择能形成闭环的文档、PPT、日历或邮件类能力。

### 验收标准

- 新接一个外部能力时，不需要侵入主 loop 的核心逻辑
- capability 能声明权限、状态和输出格式
- agent 能复用 session 型能力，而不是每轮重新初始化

### 推荐 backlog

- P0: 定义 capability manifest
- P0: 定义 adapter lifecycle
- P0: 为 python sidecar 扩展 session 型 capability
- P1: 选 1 到 2 个高价值集成做样板
- P2: 形成插件开发文档与示例

## 5.4 M4：General Assistant Layer

### 目标

把 coding agent 和 automation 平台之上，再叠加“个人助理”能力。

### 交付物

- 用户目标建模
- 主动建议与待办发现
- 日程/邮件/文档协同
- 长期偏好管理与 persona 演化

### 约束

只有在 M1 和 M2 足够稳时，才建议投入这一层。

否则会出现：

- 看起来很像助手
- 实际复杂任务完成率很低
- 主动性变成“主动制造噪音”

## 6. 接下来 4 周建议

如果只看“现在下一步最该做什么”，建议未来 4 周只聚焦 M1。

### 第 1 周：建立任务系统与评测基线

- 盘点当前 session / task / subagent 数据模型
- 定义 plan / step / acceptance / verification 的最小结构
- 收集 20 个真实 coding 任务做 benchmark

### 第 2 周：补 Planner 与 Verifier

- 在 query loop 中引入显式阶段
- 设计“什么时候必须先计划”
- 设计统一验证接口

### 第 3 周：补失败恢复与 subagent 策略

- 归类常见失败场景
- 为 explorer / worker / general-purpose 制定调用规则
- 优化 sidechain handoff 摘要结构

### 第 4 周：跑 eval 并修正主链

- 用 benchmark 回归
- 对失败 case 做针对性修复
- 输出第一版成功率、失败分类与改进结论

## 7. 优先级清单

### P0：必须先做

- 任务计划对象模型
- 验证器模型
- eval 基线
- 失败恢复策略
- subagent 调度策略

### P1：紧随其后

- automation store 与 run 模型
- 后台调度器
- 收件箱/通知中心
- capability adapter 抽象

### P2：在主链稳定后做

- 更丰富的外部集成
- 主动发现任务
- persona 与长期偏好增强
- 更复杂的 UI 工作台

## 8. 不建议现在做的事

当前阶段，不建议优先投入这些方向：

1. 大量新增零散工具
   如果 planner / verifier 不强，工具越多越容易走偏。
2. 先做很重的 UI 改造
   当前瓶颈主要在 runtime 可靠性，不在皮肤层。
3. 过早追求“大而全助理”
   建议先把 coding 场景打透，形成稳定内核。
4. 先做复杂 persona / 主动性
   没有 automation runtime 和 inbox 之前，主动性很容易变成噪音。

## 9. 第一阶段建议的具体产出

如果只选一个下一阶段目标，我建议是：

**M1：做一个“可评测、可验证、可稳定完成复杂 coding task”的 agent。**

第一阶段完成后，项目状态应升级为：

**从“功能较全的 agent runtime”升级为“可靠的 coding agent 内核”。**

只有走到这一步，再往上做 automation 和通用助理，才是稳的。
