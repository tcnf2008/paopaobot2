---
name: skill-creator
title: Skill Creator
description: Creates new skills, revises existing skills, and improves skill triggering quality for the local PaoPao runtime. Use when the user wants to turn a workflow into a reusable skill, refine a skill package, add scripts or references, improve SKILL.md metadata, or adapt an external skill to this project's local skill system.
version: 1.0.0
tags: [skills, authoring, metadata, evaluation, prompts]
preferred_agents: [general-purpose, worker]
recommended_tools: [Read, Write, Edit, Glob, Grep, Bash, SkillList, SkillLoad, SkillRun]
required_tools: [Read, Write]
file_patterns: [SKILL.md, .paopao/skills/**, packages/runtime/skills/**]
---

# Skill Creator

将一个一次性的操作流程，抽象成可以反复复用的本地 skill。

这个 skill 适用于两类工作：

1. 从零创建 skill
2. 基于真实使用反馈，改进已有 skill 的触发质量、结构、资源和约束

在当前项目里，skill 是一个本地目录，至少包含 `SKILL.md`，可选包含 `references/`、`examples/`、`templates/`、`scripts/`、`assets/`。运行时会先读取 metadata，再按需加载正文和资源，因此写 skill 的核心不是“把东西写多”，而是“把必须让模型知道的东西写准”。

## Use When
- 用户说“帮我做一个 skill”。
- 用户要把当前会话里的流程沉淀成可复用能力。
- 用户要改进已有 skill 的触发描述、目录结构或资源。
- 用户要把外部 skill 适配到当前项目的本地 skill 体系。
- 用户要补一个 `SKILL.md` 模板、脚本骨架或引用资料。

## Avoid When
- 用户只是想解决一次性任务，并不需要抽象成长期能力。
- 用户只是想写一个普通 prompt，不需要本地 skill 包。
- 用户只是要修改某个工具实现，而不是 skill 层方法论。

## Quick Start
1. 先澄清：skill 要解决什么问题，什么时候应该触发，输出应长成什么样。
2. 决定哪些信息放在 `description`，哪些放在 `SKILL.md` 正文，哪些拆到 `references/` 或 `scripts/`。
3. 先写一个能工作的最小版本，再用 2 到 3 个真实提示词做前向验证。
4. 如果 skill 已经存在，优先基于真实失败案例改，而不是凭空加规则。

## Workflow

### 1. 捕获意图

优先从当前对话里提取，而不是立刻反问用户。先尝试回答这些问题：

- 这个 skill 应该让代理稳定完成什么事？
- 它应该在什么用户表述、上下文或文件模式下触发？
- 它的输出形态是什么？
- 它依赖哪些工具、脚本、模板或参考资料？
- 这个能力是高自由度方法论，还是低自由度固定流程？

如果对话已经包含可复用流程，先抽取：

- 已使用的工具
- 操作顺序
- 用户纠正过的点
- 关键输入输出格式
- 哪些步骤必须稳定，哪些步骤允许代理自行判断

### 2. 先设计边界，再写内容

在这个项目里，推荐始终先明确这四层边界：

- `Tool`：有什么副作用能力
- `Memory`：要长期记住什么事实
- `Skill`：这类任务通常该怎么做
- `Task`：这轮当前要做什么

不要把 skill 写成 tool 清单的重复描述，也不要把所有参考资料都塞进 `SKILL.md`。

### 3. 写好 metadata

frontmatter 里最重要的是 `name` 和 `description`。

#### `name`

- 只用小写、数字、连字符
- 尽量短，表达动作或职责
- 推荐长度小于 64 个字符

#### `description`

这是触发质量的第一决定因素。要同时写清楚：

- 这个 skill 做什么
- 什么时候该用
- 哪些用户表达即使没提到 skill 名，也应该触发

写法上应略微“主动”一点，减少 undertrigger。与其写：

- “Helps with dashboards.”

不如写：

- “Builds internal dashboards and data views. Use whenever the user asks for dashboards, charts, metrics views, reporting panels, KPI pages, or any lightweight internal data visualization workflow, even if they do not explicitly say dashboard.”

“何时触发”的信息优先放进 `description`，不要依赖正文里的 `Use When` 才被看到。

### 4. 按渐进式加载组织正文

正文只保留：

- 决策原则
- 核心工作流
- 输出约束
- 何时读取哪些附加资源

把变体、案例、模板、细节拆到单独资源：

- `references/`：需要按需读入上下文的资料
- `examples/`：示例输入输出或优秀样例
- `templates/`：最终产物模板
- `scripts/`：需要稳定复用的确定性脚本

如果某段内容不是“skill 触发后每次大概率都需要知道”的，就不要放进主正文。

### 5. 选择合适的自由度

按任务脆弱度决定 skill 的约束强度：

- 高自由度：原则性说明，适合多种解法都成立的问题
- 中自由度：推荐流程 + 模板/伪代码，适合有偏好路径但允许变化的问题
- 低自由度：脚本、固定步骤、严格模板，适合易错且必须一致的问题

如果一个流程每次都在重写相同脚本，或者步骤非常脆弱，就应当把它固化进 `scripts/` 或 `templates/`。

### 6. 验证而不是自我感动

写完草稿后，至少准备 2 到 3 个真实用户会说的话，检查：

- skill 是否真的应该被这些提示词触发
- `description` 是否足以把这类请求召回出来
- 正文是否给出了足够但不过量的指引
- 有没有把本该放进资源文件的内容塞进主正文

如果在当前环境中能实际跑：

- 用 skill 处理真实任务
- 看 transcript，确认它有没有浪费上下文，或者诱导模型做无意义步骤
- 关注失败案例，而不是只看成功例子

### 7. 迭代已有 skill

改已有 skill 时，重点看这三类问题：

1. 不触发
2. 触发了但正文太空，代理还是不会做
3. 触发了但正文太重，代理被迫执行低价值步骤

遇到问题时，优先从这些方向改：

- 重写 `description`，补足真实触发语境
- 删掉不产生价值的笼统说明
- 把重复劳动提炼为脚本或模板
- 把易混淆的边界写清楚：什么时候用、什么时候不要用
- 用“为什么重要”替代生硬的全大写命令

### 8. 适配本项目本地 skill 系统

当前项目的 skill 目录优先级是：

- `workspace`: `<workspace>/.paopao/skills/<skill-name>/`
- `user`: `~/.paopao/skills/<skill-name>/`
- `builtin`: `packages/runtime/skills/builtin/<skill-name>/`

如果是在仓库里创建内置 skill，直接放到 `packages/runtime/skills/builtin/`。

如果是在用户或 workspace 中创建 skill，保证目录内至少有：

- `SKILL.md`

推荐同时创建：

- `references/`
- `examples/`
- `templates/`
- `scripts/`

这个 skill 自带了初始化脚本和模板，优先复用，而不是手敲重复目录。

## Validation
- `SKILL.md` frontmatter 必须有 `name` 和 `description`。
- `description` 必须同时说明“做什么”和“何时用”。
- 正文应保持精简，避免把大段参考资料塞进主文件。
- 资源路径要从 `SKILL.md` 直接可发现，避免深层跳转。
- 如果有脚本，尽量让脚本承担确定性工作，而不是让模型每次重写。
- 对已有 skill 的修改，应能指出具体改进的是触发、结构、资源还是验证链路。

## Resources
- Authoring guide: [references/local-authoring-guide.md](references/local-authoring-guide.md)
- Evaluation guide: [references/evaluation-guide.md](references/evaluation-guide.md)
- Template: [templates/SKILL.template.md](templates/SKILL.template.md)
- Example: [examples/minimal-file-transform-skill.md](examples/minimal-file-transform-skill.md)
- Init script: [scripts/init-skill.sh](scripts/init-skill.sh)
- Validation script: [scripts/validate-skill.sh](scripts/validate-skill.sh)
