---
name: browser-form-filler
title: Browser Form Filler
description: Fills and reviews browser forms with the Browser tools. Use when the user needs repeated field entry, settings changes, or structured web form completion in a live browser session.
version: 1.0.0
tags: [browser, forms, ui, data-entry]
preferred_agents: [worker]
recommended_tools: [BrowserInspect, BrowserAction, BrowserScreenshot]
required_tools: [BrowserInspect, BrowserAction]
file_patterns: []
---

# Browser Form Filler

## Use When
- 需要在网页表单里输入一组结构化字段
- 需要修改后台设置页、配置页或资料页
- 需要提交前先复核字段

## Avoid When
- 页面还没打开
- 用户只要读取信息，不要改任何表单

## Quick Start
1. Inspect 当前表单页
2. 按字段逐个填写
3. 提交前截图
4. 只有在用户明确需要时才做最终提交

## Workflow
- 优先按字段名、标签、按钮文本理解页面
- 一次只改一个区域，减少误改
- 对提交按钮保持谨慎
- 提交后再 inspect 一次确认结果页

## Validation
- 关键字段值应已写入
- 提交前应有截图或明确的页面校验
- 如果没有提交，明确说明停在了哪一步

## Resources
- Reference: [references/submission-checklist.md](references/submission-checklist.md)
