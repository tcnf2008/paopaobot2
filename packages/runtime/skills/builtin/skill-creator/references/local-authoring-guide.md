# Local Skill Authoring Guide

本项目的 skill 运行时遵循“渐进式加载”：

1. metadata 常驻
2. skill 正文在触发后进入上下文
3. 资源文件只在需要时再读

因此作者最重要的工作不是“写多”，而是把不同类型的信息放到正确位置。

## 目录建议

```text
my-skill/
├── SKILL.md
├── references/
├── examples/
├── templates/
├── scripts/
└── assets/
```

## 什么放进 SKILL.md

放这些：

- 触发后的核心方法论
- 步骤顺序
- 成功标准
- 什么时候要去读哪些资源

不要放这些：

- 冗长背景介绍
- 大段 API 文档
- 多套框架的全部细节
- 创建过程说明
- 面向人的 README、CHANGELOG、INSTALLATION_GUIDE

## 什么时候拆资源

### references/

适合：

- 领域规则
- API 说明
- 数据模式
- 公司/项目内部约束

### examples/

适合：

- 代表性输入输出
- 好的 PRD、报告、文案、补丁样例

### templates/

适合：

- 目标产物有稳定结构
- 用户要的最终交付长得比较固定

### scripts/

适合：

- 多次重复出现的同类代码
- 容易写错但可以确定性执行的转换
- 需要稳定输出而不是每次重新推理的操作

## frontmatter 建议

推荐字段：

- `name`
- `title`
- `description`
- `version`
- `tags`
- `preferred_agents`
- `recommended_tools`
- `required_tools`
- `file_patterns`

其中最重要的是：

- `name`
- `description`

## description 设计

一个差的 description 只描述“是什么”：

- “Creates PRDs.”

一个更好的 description 会同时描述“什么时候要用”：

- “Creates product requirement documents. Use when the user asks for a PRD, feature spec, scope definition, implementation-ready requirement doc, or needs rough ideas turned into structured product requirements.”

## 本项目里应该优先考虑的适配点

- 是否需要在桌面端 Skills Library 中易于理解
- 是否需要在 Active Skills 中显示清晰名称
- 是否要让 SkillSelector 更容易通过 tag / description / file pattern 命中
- 是否要为 `SkillRun` 提供稳定脚本
