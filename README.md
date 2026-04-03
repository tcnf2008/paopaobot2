# paopaobot

我想参考claude code 的agent能力，做一款数字助理agent系统。

目标是：
1. 能达到claude code 的编码能力。
2. 通过逐步扩展，后续能控制浏览器浏览网页，能处理复杂的任务，比如：各类自动化任务。

## 架构文档

- [系统架构文档 v0.1](./docs/system-architecture-v0.1.md)
- [领域模型与 SQLite Schema v0.1](./docs/domain-model-and-sqlite-schema-v0.1.md)
- [Artifact 与 Tool Result Persistence 机制 v0.1](./docs/artifact-and-tool-result-persistence-v0.1.md)
- [Memory 存储机制 v0.1](./docs/memory-storage-v0.1.md)
- [桌面端信息架构 v0.1](./docs/desktop-information-architecture-v0.1.md)
- [MVP UI 页面清单与关键流 v0.1](./docs/mvp-ui-page-list-and-flows-v0.1.md)
- [Runtime API 与 Event Contract v0.1](./docs/runtime-api-and-event-contract-v0.1.md)
- [Task 生命周期与状态机 v0.1](./docs/task-lifecycle-and-state-machine-v0.1.md)
- [SQLite Schema v0.1 SQL](./db/sqlite-schema-v0.1.sql)

## 可供参考的claude code 源码

- claude code 源码： /Users/wanghaipeng/github_projects/claude_code_whp/src

## 本地开发环境

这个仓库当前是 `pnpm workspace + Electron + React + TypeScript + Node runtime` 的桌面应用基线，不是纯前端页面项目。

推荐环境基线：

- `Node.js 22.22.1`
- `pnpm 10.8.1`
- macOS 开发机建议先装好 Xcode Command Line Tools

快速启动：

```bash
corepack enable
nvm install
nvm use
pnpm install --frozen-lockfile
pnpm dev

pnpm start:app
```

更多说明见 [开发环境搭建](./docs/development-environment.md)。
