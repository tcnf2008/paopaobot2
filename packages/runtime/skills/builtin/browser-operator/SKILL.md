---
name: browser-operator
title: Browser Operator
description: Uses the built-in Browser tools to navigate, inspect, and interact with live websites or internal web apps. Use when the task requires real browser state, clicking, typing, logging in, reading dynamic content, taking screenshots, or working with pages that WebFetch cannot reliably represent.
version: 1.0.0
tags: [browser, web, automation, ui]
preferred_agents: [general-purpose, worker]
recommended_tools: [BrowserOpen, BrowserInspect, BrowserAction, BrowserScreenshot]
required_tools: [BrowserOpen, BrowserInspect]
file_patterns: []
---

# Browser Operator

## Use When
- 用户要求直接打开网站并操作页面
- 需要点击、输入、滚动、截图或读取动态页面内容
- 任务依赖真实登录态、浏览器状态或单页应用内容

## Avoid When
- 只需要静态网页内容，`WebFetch` 就够了
- 有稳定 API 或本地文件数据，没必要引入浏览器状态

## Quick Start
1. 先 `BrowserOpen`
2. 立刻 `BrowserInspect`，确认当前页面结构
3. 再执行最小必要的 `BrowserAction`
4. 关键节点用 `BrowserScreenshot` 留证据

## Workflow
- 每轮优先复用当前 browser session，不要反复开页
- 先 inspect 再 action，避免盲点 selector
- 对外部副作用操作保持克制
- 页面跳转、登录成功、提交前后，尽量截图或 inspect 一次

## Validation
- 当前 URL、标题和页面正文预览要与预期一致
- 关键交互后，页面状态应发生可解释变化
- 需要交付证据时，附带截图路径或关键页面元素

## Resources
- Reference: [references/browser-safety.md](references/browser-safety.md)
