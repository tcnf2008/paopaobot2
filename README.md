<div align="center">

<img src="apps/desktop/public/icon.svg" alt="PaopaoBot Logo" width="88" height="88" />

# 泡泡Bot (PaopaoBot)

**面向复杂任务与本地自动化的桌面端 Agent 运行时平台**

[![Node.js](https://img.shields.io/badge/Node.js-22.22.1-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![pnpm](https://img.shields.io/badge/pnpm-10.8.1-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Electron](https://img.shields.io/badge/Electron-35-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

</div>

---

## 项目简介

**PaopaoBot（泡泡Bot）** 是一个基于 **Agent Harness（可控执行框架）** 思想构建的本地智能数字助理平台，采用 `pnpm workspace` 三层解耦架构，完整打通了 **Electron 桌面端、跨层协议层、Agent Runtime、工具执行管线、MCP 动态扩展、长期记忆、子代理协作与浏览器自动化**。

它不是一个仅用于多轮对话的“聊天外壳”，而是一套具备工程级可靠性、可扩展性与本地落盘能力的完整 Agent 系统，适用于**代码工程辅助、网页交互自动化、个人知识记忆沉淀与本地任务编排**等复杂场景。

---

## 界面预览

### 主工作台与多工作区管理
支持多工作区/会话树管理、实时上下文 Token 占用监控、底部模型切换与文件拖拽/粘贴输入。

<p align="center">
  <img src="docs/images/home.png" alt="PaopaoBot 主界面" width="90%" />
</p>

### 复杂任务执行与浏览器实测验证
Agent 可自主完成编码、无头浏览器验证并生成结果截图附件，直接在会话流中提供可视化预览与下载。

<p align="center">
  <img src="docs/images/dowork01.png" alt="复杂任务执行与验证效果" width="90%" />
</p>

### 多模型配置、安全策略与全局指令
支持 Anthropic / OpenAI 兼容多模型接入与思考强度调节，并提供工作区权限边界控制与全局 `AGENTS.md` 指令注入。

<p align="center">
  <img src="docs/images/setting.png" alt="应用设置与安全权限控制" width="90%" />
</p>

---

## 核心技术亮点

- **三段式可控 Agent Loop**：将每轮交互解耦为 `TurnContextAssembler`（上下文装配）→ `QueryLoop`（模型推理与流式调度）→ `ToolExecutionPipeline`（并发/串行工具执行与安全校验），全链路以强类型 Snapshot 与事件流驱动 UI。
- **高可靠上下文与模型网关**：
  - 支持原生 Anthropic SSE Streaming 与 **Prompt Caching**。
  - 内置面向中文场景优化的 **CJK Token Budget** 预算控制与 **Reactive Compaction（响应式上下文压缩）**。
  - 内置 **Doom-Loop Guard（防死循环守卫）** 与错误分类重试机制，防止工具调用陷入无效循环。
- **内置工具矩阵 + MCP 动态发现**：
  - 提供 27 个开箱即用的内置工具（文件读写、Shell、代码检索、Web 抓取、记忆、任务、技能、浏览器、子代理、附件）。
  - 通过 `McpClientHost` 接入外部 MCP Server，并结合 `ToolSearch` 实现按需发现与动态注册（`registerDynamicTools`），避免全量工具 Schema 撑爆上下文窗口。
- **权限引擎与生命周期 Hooks**：
  - `PermissionPolicyEngine` 对高风险命令与跨路径操作提供细粒度权限控制。
  - `LifecycleHookRegistry` 支持在会话与工具执行关键节点挂载钩子扩展。
- **长期记忆与多代理协作**：
  - 支持工作区级的持久化记忆系统（`MemoryRead / Search / Write / Consolidate`）与会话摘要沉淀。
  - 支持 `Subagent` 隔离执行子任务，配合 `Task` 系统与任务面板实现多步骤进度追踪。
- **跨平台桌面端体验**：
  - 基于 Electron 35 + React 19 构建，支持**多文件夹工作区**（按 `workspace.id` 统一寻址）、命令面板（`CommandPalette`）、技能库管理、自动化中心与 `paopao-attachment://` 本地附件安全预览。

---

## 系统架构

```mermaid
flowchart TB
    subgraph Desktop["apps/desktop (Electron + React 19)"]
        UI["Chat / Sidebar / Tasks / Skills / Automation / Settings"]
        Store["paopaoStore (状态与事件订阅)"]
        IPC["Electron Main & Preload (IPC + paopao-attachment://)"]
        UI <--> Store <--> IPC
    end

    subgraph Shared["packages/shared (跨层协议层)"]
        Proto["BuiltinToolName / Snapshot / AppSettings / Runtime Events"]
    end

    subgraph Runtime["packages/runtime (Agent 核心运行时)"]
        Entry["PaopaoRuntime"]
        Loop["TurnContextAssembler + QueryLoop + ToolExecutionPipeline"]
        Guard["CJK TokenBudget / Reactive Compaction / Doom-Loop Guard"]
        ToolMCP["ToolRegistry (27 Builtins) + ToolSearch + McpClientHost"]
        Cap["Memory / Subagent / Task / Skills / Browser & WebFetch"]
        Sec["PermissionPolicyEngine + LifecycleHookRegistry"]
        Persist["StorageLayout (~/.paopao/workspaces/<workspaceId>/)"]

        Entry --> Loop
        Loop --> Guard
        Loop --> ToolMCP
        Loop --> Sec
        ToolMCP --> Cap
        Entry --> Persist
    end

    IPC <--> Proto <--> Entry
```

---

## 内置能力一览

### 1. 内置工具（27 个核心工具 + 动态 MCP 工具）

| 能力域 | 内置工具 | 说明 |
| --- | --- | --- |
| **文件与终端** | `Read`, `Edit`, `Write`, `Bash`, `Grep`, `Glob` | 本地代码/文件精准读写、正则检索、模式匹配与命令执行 |
| **Web 与浏览器** | `WebFetch`, `WebSearch`, `BrowserOpen`, `BrowserInspect`, `BrowserAction`, `BrowserScreenshot` | HTTP + Playwright 网页正文提取、搜索及可视化浏览器交互操控 |
| **记忆系统** | `MemoryRead`, `MemorySearch`, `MemoryWrite`, `MemoryConsolidate` | 工作区级长期记忆读写、检索与自动整理归并 |
| **任务与子代理** | `TaskCreate`, `TaskList`, `TaskRead`, `TaskUpdate`, `TaskCancel`, `Subagent` | 结构化任务状态管理与独立上下文子代理委派 |
| **技能与扩展** | `SkillList`, `SkillLoad`, `SkillRun`, `AttachFile`, `ToolSearch` | 内置/用户技能加载执行、文件附件输出、MCP 动态工具检索激活 |

### 2. 内置 Skills（`packages/runtime/skills/builtin/`）

- `browser-operator` / `browser-form-filler`：浏览器操作与表单自动填写工作流
- `bug-triage`：缺陷定位与问题分诊流程
- `repo-onboarding`：新代码库快速上手与架构梳理
- `release-readiness`：发布前质量与依赖检查
- `find-skills` / `skill-creator`：技能发现与自定义技能生成

---

## 仓库结构

```text
paopaobot2/
├── apps/desktop/                 # Electron + React 桌面客户端
│   ├── electron/                 # 主进程、preload 与自定义资源协议
│   └── src/
│       ├── state/                # paopaoStore 全局状态管理
│       └── components/           # Sidebar、Chat、Tasks、SkillsLibrary、AutomationCenter 等
├── packages/shared/              # 跨层共享类型、ToolName 与 Snapshot 协议
├── packages/runtime/             # Agent 核心运行时
│   ├── skills/builtin/           # 内置技能包
│   └── src/
│       ├── session/              # QueryLoop、TurnContextAssembler、ToolExecutionPipeline、tokenBudget
│       ├── tooling/              # 内置工具实现与动态注册中心
│       ├── mcp/                  # McpClientHost（MCP 客户端托管）
│       ├── security/             # PermissionPolicyEngine（权限策略引擎）
│       ├── hooks/                # LifecycleHookRegistry（生命周期钩子）
│       ├── memory/               # 跨会话记忆与整合
│       ├── agents/               # Subagent 注册与协调
│       ├── capabilities/         # WebFetch 等能力模块
│       ├── browser/              # 浏览器会话管理
│       ├── planning/             # Prompt、上下文压缩与自定义指令管理
│       └── persistence/          # StorageLayout 与各类本地持久化 Store
└── scripts/                      # 启动、图标生成与跨平台构建脚本
```

本地运行时数据默认统一落盘在 `~/.paopao/` 下，按工作区 `workspaceId` 隔离存储会话 Transcript（`*-session.jsonl`）、任务、浏览器状态、附件与长期记忆。

---

## 快速开始

### 环境要求

- **Node.js**：`22.22.1`（`package.json` 要求 `>=22.22.1 <23`）
- **pnpm**：`10.8.1`（推荐通过 `corepack enable` 管理）
- **macOS 开发/打包**：建议安装 Xcode Command Line Tools

### 1. 安装依赖

```bash
corepack enable
pnpm install --frozen-lockfile
```

### 2. 配置环境变量

复制 `.env.example` 为 `.env`，按需填入兼容的 LLM 接口信息（也可启动桌面端后在 **Settings** 面板中可视化配置）：

```bash
cp .env.example .env
```

```env
PAOPAO_LLM_BASE_URL=https://your-llm-endpoint/v2
PAOPAO_LLM_API_KEY=your-api-key
PAOPAO_LLM_MODEL=your-model-name
PAOPAO_LLM_TIMEOUT_MS=60000
```

### 3. 本地开发与启动

```bash
# 仅启动前端 Vite 开发服务
pnpm dev

# 启动完整桌面端应用（macOS / Windows / Linux 通用）
pnpm start:app
```

### 4. 类型检查与测试

```bash
# 全量 TypeScript 类型检查
pnpm typecheck

# 运行 shared 与 runtime 全部单元测试
pnpm test:runtime

# 定向运行单个模块测试（开发调试推荐）
npx tsx --tsconfig tsconfig.json --test packages/runtime/src/session/QueryLoop.test.ts
```

---

## 桌面端打包与分发

本项目使用 `electron-builder` 进行桌面端打包，配置位于 `apps/desktop/package.json`，构建产物默认输出至 `apps/desktop/release/`，且会自动将 `packages/runtime/skills/builtin` 打入应用资源目录。

```bash
# 切到 Node 22.22.1 后执行：
pnpm dist:desktop    # macOS：生成 .dmg 与 .zip
pnpm dist:win        # Windows：生成 NSIS 安装包 (.exe, x64)
pnpm pack:desktop    # 仅生成解包后的 .app 目录，适合快速本地验证
```

> **提示**：若本机默认 Node 版本与 `22.22.1` 不一致导致 `corepack pnpm` 校验失败，可直接调用 filter 脚本绕过 corepack：
> `pnpm --filter @paopao/desktop run dist` / `dist:win` / `pack`。
> 当前默认使用 ad-hoc 签名；macOS 分发给其他设备时如遇 Gatekeeper 拦截，可执行 `xattr -dr com.apple.quarantine <App路径>` 放行。

---

## 致谢与参考

本项目在 Agent Loop、上下文压缩、记忆系统与工具安全边界的设计上，参考了现代命令行/桌面端 Agent（如 Claude Code）的优秀工程实践，并结合本地桌面端与多工作区场景进行了独立实现与扩展。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
