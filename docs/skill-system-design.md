# Skill 体系设计

## 1. 这次要解决什么问题

当前 `paopaobot2` 已经有：

- `tool`：定义可执行能力边界
- `memory`：定义长期事实和偏好
- `task / subagent`：定义任务结构和 sidechain 协作
- `query loop`：定义 agent 的主执行闭环

但系统仍然缺少一层稳定的“方法论资产”：

- 同类任务没有可复用工作流
- 高价值 prompt 只能散落在代码或文档里
- agent 不能在不同任务间复用领域套路
- 桌面端没有地方看到“系统已经具备哪些技能”

从第一性原理看，`skill` 解决的不是“再加一个工具”，而是：

1. 把“这类问题通常该怎么做”沉淀成显式资产
2. 让 agent 在合适的时候按需加载，而不是把所有技能塞进 prompt
3. 让用户可见、可审计、可覆盖这些资产

## 2. 目标

本期设计目标：

1. 定义 `skill` 的一等对象模型，与 `tool / memory / task` 分层清楚
2. 支持 `builtin / user` 两层 skill 来源与覆盖，其中 `user` 是全局 skill
3. 支持渐进式加载，避免一上来注入全部 skill 内容
4. 给 runtime 留出 skill 检索、激活、深读、使用追踪的标准接入点
5. 给桌面端提供可见入口，能浏览 skill 列表并看到当前会话激活的 skill

## 3. 非目标

本期不做：

1. 在线编辑和发布 marketplace
2. 云端 skill 同步
3. skill 独立执行器
4. 自动把 skill 接进主 query loop 并改变现有执行逻辑
5. 完整的权限隔离和脚本沙箱

## 4. 概念边界

### 4.1 Tool

回答“能做什么副作用”。

例子：

- `Read`
- `Edit`
- `Write`
- `Bash`

### 4.2 Memory

回答“长期记住了什么”。

例子：

- 项目约定
- 用户偏好
- 易错点修正

### 4.3 Skill

回答“这类问题通常怎么做”。

例子：

- 编写 PRD
- 评审代码改动
- 排查构建失败
- 调研第三方 API

### 4.4 Task

回答“当前正在做什么、做到哪一步了”。

## 5. Skill 来源与覆盖规则

Skill 来源分 2 层，优先级从高到低：

1. `user`（全局安装 skill）
2. `builtin`

建议目录：

```text
<repo>/packages/runtime/skills/builtin/<skill-id>/
~/.paopao/skills/<skill-id>/
```

历史 workspace 级目录 `<workspace>/.paopao/skills/<skill-id>/` 不再作为 catalog 来源；运行时会尽量把其中尚未存在同名全局目录的 skill 迁移到 `~/.paopao/skills/`。

覆盖规则：

1. 同名 skill 只保留优先级最高的一份作为 `active` 版本
2. 被覆盖的 skill 不删除，而是保留为 `shadowed`
3. 桌面端列表默认展示激活版本，同时可切换查看被覆盖版本

## 6. Skill 包格式

每个 skill 目录必须包含：

- `SKILL.md`

可选内容：

- `reference/`
- `examples/`
- `templates/`
- `scripts/`
- `assets/`

`SKILL.md` 建议采用 frontmatter + 结构化正文：

```md
---
name: writing-prd
title: Writing PRDs
description: Drafts PRDs and feature specs. Use when the user needs a structured requirement or implementation-ready spec.
version: 0.1.0
tags: [product, docs, planning]
preferred_agents: [general-purpose]
recommended_tools: [Read, Write, Edit]
required_tools: []
file_patterns: ["**/*.md"]
---

# Writing PRDs

## Use When
- ...

## Avoid When
- ...

## Quick Start
1. ...

## Workflow
...

## Validation
...

## Resources
- Template: [templates/prd-template.md](templates/prd-template.md)
```

### 6.1 Frontmatter 最小要求

强制字段：

- `name`
- `description`

推荐字段：

- `title`
- `version`
- `tags`
- `preferred_agents`
- `recommended_tools`
- `required_tools`
- `file_patterns`

### 6.2 正文 section 约定

运行时只识别以下 section：

- `Use When`
- `Avoid When`
- `Quick Start`
- `Workflow`
- `Validation`
- `Resources`

这样做的目的不是限制写法，而是方便后续渐进式加载。

## 7. 渐进式加载模型

Skill 不能一次性全量塞进模型上下文。建议按 4 级加载：

### 7.1 L0 Metadata

仅加载：

- frontmatter
- skill 目录与资源树摘要
- 更新时间、作用域、启用状态

用途：

- skill 列表展示
- 检索候选集
- 当前会话提示“有哪些技能可用”

### 7.2 L1 Overview

在 metadata 基础上，再加载：

- `Use When`
- `Avoid When`
- `Quick Start`
- `Resources` 的索引摘要

用途：

- prompt 中注入候选 skill 摘要
- 让模型先判断是否值得深入读取

### 7.3 L2 Full

进一步加载：

- `Workflow`
- `Validation`
- 完整正文

用途：

- skill 被显式点名或高置信度自动激活时

### 7.4 L3 Resource

仅在确实需要时读取：

- `reference/*`
- `examples/*`
- `templates/*`
- `scripts/*`

用途：

- 深度执行或模板复用

## 8. 选择与激活策略

每轮 skill 处理建议分两段：

### 8.1 预检索

基于以下信号做 Top K 候选：

- 用户消息显式提到 skill 名称
- 用户消息与 `description / tags` 高相似
- 当前 agent 类型命中 `preferred_agents`
- 当前文件路径命中 `file_patterns`
- 最近使用过的 skill

建议默认 `K = 5`。

### 8.2 激活

候选 skill 不等于激活 skill。激活条件：

1. 用户显式提到 skill 名
2. 或模型通过 `SkillLoad` 明确请求
3. 或 runtime 高置信度自动激活

建议默认最多自动激活 2 个 skill，避免上下文污染。

## 9. Runtime 架构

建议新增 `packages/runtime/src/skills/` 模块，包含以下职责：

### 9.1 SkillCatalogService

职责：

- 扫描 3 层 skill 目录
- 解析 frontmatter 和 section 摘要
- 做覆盖合并
- 输出给 UI 和 runtime 的统一 skill 列表

### 9.2 SkillIndexStore

职责：

- 缓存 skill 索引
- 记录 hash / mtime / 最后索引时间
- 避免每轮全量扫盘

### 9.3 SkillSelector

职责：

- 根据 prompt、task、agent、文件路径和最近使用记录打分
- 输出候选 skill 集合

### 9.4 SkillLoader

职责：

- 按 `metadata / overview / full / resource` 加载 skill 内容
- 对返回内容做 section 级裁剪和截断

### 9.5 SkillUsageStore

职责：

- 记录某个 session 激活了哪些 skill
- 记录加载到什么级别
- 记录触发原因、最近加载时间和引用资源

## 10. Prompt 与 Tool 接入

### 10.1 Prompt 层

在 `QueryLoop -> buildQueryTurnPrompt()` 之前接一个 skill 选择步骤：

1. 取当前 prompt、task、agent、workspace 上下文
2. 从 `SkillCatalogService` 取 skill 列表
3. 由 `SkillSelector` 选 Top K 候选
4. 把候选 skill 的 `L1 overview` 注入 prompt
5. 如果本轮已有激活 skill，把激活 skill 摘要也注入 prompt

### 10.2 Tool 层

建议后续增加两个只读工具：

1. `SkillList`
2. `SkillLoad`

边界：

- `SkillList`：发现 skill
- `SkillLoad`：读取完整 `SKILL.md`，并返回 skill 根目录绝对路径
- 真正执行仍然走现有 `Read / Edit / Write / Bash / Web*`

不建议增加 `SkillExecute`。Skill 不是执行器，而是方法论资产。

## 11. 与 Memory / Compaction 的关系

Skill 不等于 memory，但 skill 使用痕迹需要可恢复。

建议在 compaction 或 session memory 里保留：

- `skillsUsed`
- `skillConstraints`
- `skillResourcesLoaded`

这样长会话 compact 之后，模型还能知道：

- 哪些 skill 已被采用
- 为什么当前工作流是这样
- 哪些引用资源已经读过

## 12. 桌面端入口

Skill 不应只藏在 Settings。

建议提供两个可见入口：

### 12.1 Skills Library

在桌面端增加一个明确入口，打开 Skill 列表面板。

建议支持：

- `All / Active / User / Builtin` 筛选
- 搜索
- 查看被覆盖的 shadowed skill
- 查看 skill 详情和资源索引

### 12.2 Active Skills

在聊天区头部或会话上下文区显示当前会话已激活的 skill chips。

建议每个 chip 至少包含：

- skill 名称
- 当前加载级别
- 触发方式

## 13. 持久化建议

建议把以下数据持久化到 `.paopao` 数据目录：

- skill 索引缓存
- 每个 session 的 skill 使用记录
- 技能最近使用时间

建议不要持久化：

- skill 正文副本
- templates / reference 的冗余拷贝

这些内容应仍以源文件为准。

## 14. 模块清单

本轮先落骨架，不接主流程。模块建议如下：

| 路径 | 职责 | 当前状态 |
| --- | --- | --- |
| `packages/shared/src/skills.ts` | 共享 skill 类型定义 | 本轮新增 |
| `packages/runtime/src/skills/types.ts` | runtime 内部 skill 类型与接口 | 本轮新增 |
| `packages/runtime/src/skills/SkillIndexStore.ts` | 索引缓存骨架 | 本轮新增 |
| `packages/runtime/src/skills/SkillCatalogService.ts` | 目录发现与列表服务骨架 | 本轮新增 |
| `packages/runtime/src/skills/SkillSelector.ts` | 候选打分骨架 | 本轮新增 |
| `packages/runtime/src/skills/SkillLoader.ts` | 渐进式加载骨架 | 本轮新增 |
| `packages/runtime/src/skills/SkillUsageStore.ts` | session 级使用追踪骨架 | 本轮新增 |
| `packages/runtime/src/skills/index.ts` | 模块导出入口 | 本轮新增 |

## 15. 分阶段落地顺序

### Phase 1

- 完成 skill 类型
- 完成 skill 目录扫描与列表输出
- 桌面端先做只读 `Skills Library`

### Phase 2

- 加 `SkillList / SkillLoad`
- 在 prompt 中注入候选 skill overview
- 会话里显示 `Active Skills`

### Phase 3

- 把 skill 使用状态纳入 compaction / session memory
- 加最近使用加权和质量反馈

### Phase 4

- 支持全局自定义 skill
- 支持脚本资源的受控执行
- 支持导入 / 导出与版本升级

## 16. 当前仓库里的骨架文件

本轮新增的骨架只解决两件事：

1. 让 `skill` 的领域模型先稳定下来
2. 让后续实现不至于边写边改边界

这些骨架故意不接入现有 query loop、desktop state、tool registry。下一步真正实现时，再分小步接入：

1. `shared` 类型
2. runtime 索引与列表
3. desktop skill 面板
4. prompt 注入
5. tool 化深读
