# 泡泡Bot Memory 存储机制 v0.1

## 1. 文档目标

本文档定义 `paopaobot` 在 MVP 阶段的 Memory 存储机制。

本阶段固定策略：

- Memory 正文全部存硬盘文件
- 不将 Memory 正文存入数据库
- 单个 Memory 文件正文最大 `4000` 字符
- 超出后按主题拆分为子 Memory 文件
- 主 Memory 文件只保留总览、索引和子文件描述

本文档补充以下文档：

- [系统架构文档 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/system-architecture-v0.1.md)
- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)

## 2. 设计目标

这套机制要同时满足四个目标：

1. Memory 对用户可读、可改、可备份
2. Runtime 可按结构化方式检索和加载
3. 单个文件不失控，避免形成超长垃圾记忆
4. Memory 能自然扩展成树状知识结构
5. Memory 的读取与写入要能被 harness 明确控制，而不是由 Agent 任意扩写

## 3. 核心决策

### 3.1 存储介质

MVP 阶段：

- Memory 正文只存文件
- 数据库只存索引、引用和层级关系

### 3.2 单文件长度限制

固定规则：

- 单个 Memory 文件的正文最大 `4000` 字符

说明：

- 这里的“正文”指 Markdown frontmatter 之后的正文部分
- 不包含 frontmatter 字段本身

### 3.3 拆分策略

当正文超过 `4000` 字符时：

- 不允许简单截断
- 必须按主题拆分成多个子 Memory 文件
- 父文件转为核心主文件

### 3.4 主文件职责

主 Memory 文件的角色是：

- 核心记忆
- 索引入口

因此主 Memory 文件不保存全部细节，但必须保存：

- Memory 总览
- 核心稳定事实
- 子 Memory 索引
- 每个子 Memory 的用途描述

### 3.5 子文件职责

子 Memory 文件保存某一主题的具体内容。

如果子文件仍然超过 `4000` 字符，则继续递归拆分。

## 4. 目录布局

Memory 文件全部位于：

- `~/.paopao/memory/`

推荐目录结构：

```text
~/.paopao/memory/
  user/
    mem_user_preferences.md
    mem_user_workstyle.md
  workspace/
    {workspace_id}/
      mem_architecture_overview.md
      mem_architecture_auth.md
      mem_architecture_api.md
  procedure/
    mem_release_workflow.md
    mem_debug_workflow.md
  task/
    {task_id}/
      mem_task_context.md
```

目录含义：

- `user/`
  - 用户级偏好与长期事实

- `workspace/{workspace_id}/`
  - 项目级约束、架构、约定

- `procedure/`
  - 可复用工作流与方法论

- `task/{task_id}/`
  - 任务级临时或半长期记忆

## 5. 文件角色

每个 Memory 文件必须属于以下三种角色之一：

### 5.1 `single`

适用于正文不超过 `4000` 字符的普通 Memory 文件。

特点：

- 独立存在
- 无子 Memory
- 可直接完整加载

### 5.2 `core_index`

适用于被拆分后的主 Memory 文件。

特点：

- 不保存全部细节
- 保存核心稳定记忆
- 保存总览和子 Memory 索引
- 通常是进入某个主题树的入口文件

### 5.3 `child`

适用于主 Memory 文件下面的子主题文件。

特点：

- 保存局部主题内容
- 由某个父 Memory 引用
- 可继续递归拆分

## 6. 文件格式

### 6.1 Frontmatter 规范

每个 Memory 文件必须使用 Markdown + YAML frontmatter。

示例：

```md
---
id: mem_architecture_overview
title: 系统架构总览
scope: workspace
memory_type: fact
role: core_index
workspace_id: ws_001
parent_id:
summary: 项目整体架构和关键模块索引
tags:
  - architecture
  - overview
updated_at: 2026-04-02T10:00:00Z
---
```

### 6.2 必填字段

- `id`
- `title`
- `scope`
- `memory_type`
- `role`
- `summary`
- `updated_at`

### 6.3 可选字段

- `workspace_id`
- `task_id`
- `parent_id`
- `tags`

## 7. 正文结构规范

### 7.1 `single` 文件正文模板

```md
# {title}

## Summary

一句话总结。

## Content

具体内容正文。
```

### 7.2 `core_index` 文件正文模板

```md
# {title}

## Summary

该主题的总览说明。

## Core Memory

该主题必须长期保留的核心事实、核心约束和核心判断。

## Child Memories

- [子主题 A](./mem_xxx_a.md) - 该文件包含 A 主题的具体事实、规则和边界条件
- [子主题 B](./mem_xxx_b.md) - 该文件包含 B 主题的设计约束和实现细节
- [子主题 C](./mem_xxx_c.md) - 该文件包含 C 主题的操作流程和例外情况

## Retrieval Guidance

需要总体背景时先读本文件；需要细节时按主题进入对应子文件。
```

### 7.3 `child` 文件正文模板

```md
# {title}

## Summary

该子主题的摘要。

## Content

该子主题的详细内容。
```

## 8. 超长内容拆分规则

### 8.1 触发条件

如果一个 Memory 的正文超过 `4000` 字符，则必须拆分。

### 8.2 禁止的拆分方式

以下方式禁止使用：

- 按字符长度生硬切块
- 按“上半部分/下半部分”切块
- 按时间顺序随意切块

### 8.3 正确拆分方式

必须按语义主题拆分。

优先维度：

1. 子系统
2. 业务主题
3. 操作流程
4. 规则与例外
5. 外部依赖

### 8.4 递归拆分

如果某个子主题仍超过 `4000` 字符：

- 该子文件升级为 `core_index`
- 再继续生成它的子 Memory 文件

也就是说，Memory 可以形成多层树状结构。

### 8.5 主文件的内容控制

`core_index` 主文件正文建议控制在：

- 目标值：`1500` 字符以内
- 硬上限：`4000` 字符

理由：

- 主文件的职责是导航和摘要，不应再次膨胀

## 9. 文件命名规则

### 9.1 命名原则

文件名必须：

- 可读
- 稳定
- 可追踪
- 避免依赖用户原始句子

### 9.2 命名格式

统一格式：

```text
mem_{topic_slug}.md
```

示例：

```text
mem_user_preferences.md
mem_architecture_overview.md
mem_architecture_auth.md
mem_architecture_auth_session_rules.md
```

### 9.3 子文件命名规则

子文件必须保留父主题前缀。

示例：

- 父文件：`mem_architecture_auth.md`
- 子文件：
  - `mem_architecture_auth_login_flow.md`
  - `mem_architecture_auth_session_rules.md`
  - `mem_architecture_auth_error_cases.md`

## 10. 数据库索引设计

虽然正文不入库，但数据库仍需索引 Memory。

### 10.1 `memories` 表职责

数据库中的 `memories` 表只负责：

- 记录 Memory 元数据
- 记录文件位置
- 记录层级关系
- 支持检索排序
- 支持 harness 判断哪些记忆应进入当前上下文

### 10.2 建议字段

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
- `source_ref`
- `importance`
- `tags_json`
- `content_size_chars`
- `last_accessed_at`

### 10.3 不入库字段

以下内容不入库：

- Memory 正文全文
- 子 Memory 正文全文
- Markdown 原文

## 11. Runtime 读写流程

### 11.1 创建 Memory

1. Harness 在 validation 通过后决定是否生成长期 Memory
2. Runtime 生成 Memory 内容
3. 标记来源任务、来源 step 和来源摘要
4. 计算正文字符数
5. 如果正文 `<= 4000`
   - 写单文件
   - 写 `memories` 索引记录
6. 如果正文 `> 4000`
   - 先按主题拆分
   - 写多个子文件
   - 再写主索引文件
   - 写多条 `memories` 索引记录

补充约束：

- 未经验证的中间猜测、失败推理和临时日志，不得直接写入长期 Memory
- Task 失败时允许写任务级临时 Memory，但默认不升级为 workspace / user 级长期 Memory

### 11.2 读取 Memory

1. Harness 的 `Context Builder` 先从数据库按 `scope/tags/summary` 找候选
2. 优先读取 `index` 或 `single` 文件
3. 如需细节，再按索引进入 `child` 文件
4. 严禁默认一次性把整棵 Memory 树灌进模型上下文

### 11.3 更新 Memory

更新时必须：

1. 先读取当前 Memory 树结构
2. 判断是局部更新还是需要重构拆分
3. 保持文件名和 id 尽量稳定
4. 同步更新数据库索引

### 11.4 Harness 使用边界

固定边界：

1. Agent 可以建议“写什么记忆”，但不能绕过 harness 直接落长期 Memory
2. 是否读取哪些 Memory，由 harness 基于任务目标和上下文预算统一裁决
3. 写入后的 Memory 必须能回溯到 `task_id` 或其他稳定来源

## 12. 检索策略

### 12.1 默认策略

默认不要一次性加载整棵 Memory 树。

推荐顺序：

1. 先加载 `summary`
2. 再加载 `core_index` 文件
3. 最后按需加载少数 `child` 文件

### 12.2 适合的读取模式

- 总览问题：读 `core_index`
- 细节问题：读 `child`
- 小主题：直接读 `single`

## 13. 示例

假设“认证系统记忆”过长。

则应拆成：

```text
mem_architecture_auth.md
mem_architecture_auth_login_flow.md
mem_architecture_auth_session_rules.md
mem_architecture_auth_error_cases.md
```

其中主文件 `mem_architecture_auth.md` 内容示例：

```md
---
id: mem_architecture_auth
title: 认证系统
scope: workspace
memory_type: fact
role: core_index
workspace_id: ws_001
summary: 认证系统总览及子主题索引
updated_at: 2026-04-02T10:00:00Z
---

# 认证系统

## Summary

认证系统包含登录流程、会话规则和异常场景三部分。

## Core Memory

认证系统的核心结构由登录入口、会话续期规则和异常处理边界组成。需要先把握这三部分，再进入子主题文件读取实现细节。

## Child Memories

- [登录流程](./mem_architecture_auth_login_flow.md) - 用户登录、登出、重定向和回跳流程
- [会话规则](./mem_architecture_auth_session_rules.md) - token 生命周期、刷新和过期处理
- [异常场景](./mem_architecture_auth_error_cases.md) - 认证失败、权限不足和边界条件

## Retrieval Guidance

需要整体背景时先读本文件；需要实现细节时进入对应子文件。
```

## 14. 固定决策

本阶段固定以下决策：

1. MVP Memory 正文全部存硬盘。
2. 单个 Memory 文件正文最大 `4000` 字符。
3. 超长内容必须按语义主题拆分，不允许机械切块。
4. 主文件角色是 `core_index`，同时承担核心记忆与索引入口职责。
5. 数据库中的 `memories` 表不保存正文，只保存索引与引用。
6. Memory 允许形成多层树状结构。

---

版本：v0.1  
状态：Draft  
适用阶段：MVP
