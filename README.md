l# paopaobot

本项目是基于参考claude code 的agent能力，做一款功能强大的智能数字助理agent系统，能处理复杂的任务，比如：代码编写，各类自动化任务。
本项目的目标是希望开发一个通用的 智能数字助理。能按指示完成一些任务：比如编写代码、编写PPT、定时任务等。
也有人格、能更新记忆、主动找事情做。
请分析下项目的当前功能，思考一下接下来应该怎么继续优化和升级。

目标是：
1. 能达到claude code 的编码能力。
2. 通过逐步扩展，后续能控制浏览器浏览网页，能处理复杂的任务，比如：各类自动化任务。

## 架构文档

- [Claude Code 核心架构与设计分析](./ccDesgin.md)
- [Claude Code 记忆机制调研](./ccMemory.md)
- [Claude Code 上下文压缩机制调研](./ccContextCompact.md)
- [Skill 体系设计](./docs/skill-system-design.md)
- [多 Workspace / Session 侧边栏升级方案](./docs/sidebar-workspace-session-redesign.md)
- [通用智能助理 Agent 路线图](./docs/agent-roadmap.md)


## 可供参考的claude code 源码

- claude code 源码： /Users/wanghaipeng/github_projects/claude_code_whp/src

## 本地开发环境

这个仓库当前是 `pnpm workspace + Electron + React + TypeScript + Node runtime` 的桌面应用基线，不是纯前端页面项目。

推荐环境基线：

- `Node.js 22.22.1`
- `pnpm 10.8.1`
- macOS 开发机建议先装好 Xcode Command Line Tools

mac快速启动：

```bash
corepack enable
nvm install
nvm use
pnpm install --frozen-lockfile
pnpm dev

pnpm start:app
```

windows快速启动：

```bash
node .\scripts\start-app.mjs

```

更多说明见 [开发环境搭建](./docs/development-environment.md)。
