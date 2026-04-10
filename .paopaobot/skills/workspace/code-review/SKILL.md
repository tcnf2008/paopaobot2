---
name: code-review
title: 代码审查 (Code Review)
description: 对代码进行系统性审查，检查代码规范、潜在bug、性能问题和安全漏洞。当用户说"帮我审查这段代码"、"review this code"、"检查代码问题"或需要代码质量评估时触发。
version: 1.0.0
tags: [code-review, quality, bug-hunting, security, performance]
preferred_agents: [general-purpose]
recommended_tools: [Read, Grep, Glob]
required_tools: [Read]
file_patterns: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.py", "*.java", "*.go", "*.rs"]
---

# 代码审查 (Code Review)

对代码进行系统性审查，识别潜在问题并提供改进建议。

## Use When
- 用户说"帮我审查这段代码"、"review this code"、"check this code"
- 用户需要代码质量评估
- 代码提交前的质量把关
- 发现潜在的bug或性能问题
- 安全代码审查

## Avoid When
- 代码尚未完成或处于草稿状态
- 用户只是想解释代码功能，而非审查问题
- 代码片段过短（少于5行）且无明显问题

## Quick Start
1. **理解上下文**：了解代码的功能、业务场景和技术栈
2. **静态分析**：检查代码风格、命名规范、类型安全
3. **逻辑审查**：检查算法正确性、边界条件、错误处理
4. **安全扫描**：检查注入风险、敏感信息泄露、权限问题
5. **性能评估**：检查时间/空间复杂度、不必要的计算、内存泄漏
6. **输出报告**：按严重程度分类问题，提供具体改进建议

## Workflow

### 1. 准备阶段
- 确认审查范围（单文件/多文件/整个PR）
- 了解项目技术栈和编码规范
- 识别关键业务逻辑和高风险代码

### 2. 分层审查

#### Level 1: 基础规范
- 代码格式和缩进
- 命名规范（变量、函数、类）
- 注释完整性
- 无用代码和导入

#### Level 2: 逻辑正确性
- 算法实现是否正确
- 边界条件处理
- 错误处理机制
- 并发安全性

#### Level 3: 代码质量
- 函数长度和复杂度
- 重复代码（DRY原则）
- 单一职责原则
- 依赖关系合理性

#### Level 4: 安全与性能
- 输入验证和过滤
- SQL/命令注入风险
- 敏感信息处理
- 性能瓶颈识别

### 3. 输出格式

```markdown
## 代码审查报告

### 概览
- 审查文件：[文件名]
- 代码行数：[行数]
- 问题总数：[数量]
- 风险等级：🔴 高 / 🟡 中 / 🟢 低

### 关键问题（Critical）
1. **[问题类型]** [具体描述]
   - 位置：[文件:行号]
   - 风险：[说明]
   - 建议：[修复方案]

### 警告（Warning）
...

### 建议（Suggestion）
...

### 正面反馈
- [代码亮点]
```

## Validation
- 所有识别的问题都有明确的代码位置
- 每个问题都提供可执行的修复建议
- 区分客观问题（如bug）和主观建议（如风格偏好）
- 对复杂问题提供代码示例

## Common Pitfalls
- 不要过度关注风格问题而忽略逻辑错误
- 避免提出无法落地的抽象建议
- 注意上下文，不要孤立地审查代码
- 区分"必须修复"和"建议优化"

## Resources
- 安全审查清单：[references/security-checklist.md](references/security-checklist.md)
- 性能优化指南：[references/performance-guide.md](references/performance-guide.md)
- 代码示例：[examples/code-review-example.md](examples/code-review-example.md)
