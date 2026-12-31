# AGENTS.md

## 1. 项目定位与架构

`paopaobot2` 是一个打通桌面端、Agent Runtime、工具系统、MCP、持久化、技能、任务、记忆、浏览器会话与自动化的本地 Agent 平台。

仓库采用 `pnpm workspace` 三层架构（跨层改动需同步检查边界）：

- `apps/desktop`：Electron + React 桌面端。负责工作区/会话树、聊天流式渲染、任务面板、技能库、自动化中心、命令面板、多文件夹工作区弹窗、设置与附件预览。
- `packages/shared`：跨层协议层。定义 `ToolName`、各类 Snapshot（session / task / automation / browser / attachment / skill）、`AppSettings`、Runtime 事件协议及共享辅助函数。
- `packages/runtime`：核心运行时。负责 `QueryLoop`、`TurnContextAssembler`、`ToolExecutionPipeline`、模型网关（含原生 Anthropic SSE streaming 与 Prompt Caching）、MCP Client Host、生命周期 Hooks、权限策略、记忆系统、任务与子代理、浏览器与 Web 抓取、自动化与持久化。

> **基本原则**：不要把 `docs/` 或根目录设计文档里的未来规划直接当成已实现；一切以当前代码和入口文件为准。

> **模型与 Runtime 的职责边界**：由模型结合上下文和真实工具结果理解需求、判断是否继续及如何交付。Runtime 负责工具执行、协议校验、权限审批、资源与循环保护、持久化和展示。禁止用正则或关键词推断业务语义、授权变化或任务状态，禁止据此改写工具选择或最终回复。计划仅用于展示进度，不设置强制验收或证据引用门槛。

---

## 2. 快速导航（先看代码再看文档）

### 核心入口（按排查顺序）
1. `packages/shared/src/index.ts` — 跨层协议、工具名与 Snapshot 定义
2. `packages/runtime/src/index.ts` — `PaopaoRuntime` 对外总入口与事件流
3. `apps/desktop/electron/main.ts` & `preload.ts` — Electron 主进程、自定义协议与 IPC 桥接
4. `apps/desktop/src/state/paopaoStore.ts` & `App.tsx` — 前端状态中心与视图入口

### 核心运行时模块
- **会话与循环**：`packages/runtime/src/session/`（`QueryLoop.ts`、`TurnContextAssembler.ts`、`ToolExecutionPipeline.ts`、`tokenBudget.ts`、`messageProtocol.ts`、`transcriptProtocol.ts`）
- **工具与 MCP**：`packages/runtime/src/tooling/registry.ts`、`packages/runtime/src/tooling/tools/`、`packages/runtime/src/mcp/McpClientHost.ts`
- **安全与钩子**：`packages/runtime/src/security/PermissionPolicyEngine.ts`、`packages/runtime/src/hooks/LifecycleHookRegistry.ts`
- **规划与指令**：`packages/runtime/src/planning/`（`prompt.ts`、`CustomInstructionsManager.ts`、`compactPrompt.ts` 等）
- **记忆与子代理**：`packages/runtime/src/memory/`、`packages/runtime/src/agents/`
- **能力与浏览器**：`packages/runtime/src/capabilities/webFetch/`（HTTP + Playwright fallback + extractor）、`packages/runtime/src/browser/`
- **持久化**：`packages/runtime/src/persistence/`（`storageLayout.ts` 与各 Store）

### 设计文档（需要对齐演进方向时参考）
- `docs/agent-roadmap.md`、`docs/skill-system-design.md`、`docs/sidebar-workspace-session-redesign.md`、`docs/workspace-memory-v2.md`
- `ccDesgin.md`、`ccMemory.md`、`ccContextCompact.md`

---

## 3. 内建工具、技能与能力边界

### 内建工具（`BuiltinToolName` + 动态 MCP 工具）
修改工具注入、Prompt、权限或落盘时，需同步检查 `packages/shared/src/index.ts`、`tooling/registry.ts`、`agents/AgentRegistry.ts`、`PermissionPolicyEngine.ts`、`QueryLoop.ts` 与 `ToolExecutionPipeline.ts`：

- **文件与命令**：`Read`、`Edit`、`Write`、`Bash`、`Grep`、`Glob`
- **Web 能力**：`WebFetch`、`WebSearch`
- **当前会话历史**：`ContextSearch`、`ContextRead`，仅查询当前会话可见正文。V4 压缩快照保存历史用户原文节选及工具执行证据，旧快照按需升级。
- **记忆系统**：`MemoryRead`、`MemorySearch`、`MemoryWrite`、`MemoryConsolidate`
- **任务系统**：主会话用 `UpdatePlan` 按 promptId 保存和展示最新计划。模型管理步骤和交付判断，Runtime 不根据自然语言推断业务状态或强制验收。
- **技能系统**：`SkillList`、`SkillLoad`、`SkillRun`
- **浏览器**：`BrowserOpen`、`BrowserInspect`、`BrowserAction`、`BrowserScreenshot`
- **代理与附件**：`Subagent`、`AttachFile`
- **动态工具发现**：`ToolSearch`（配合 `McpClientHost` 与 `registerDynamicTools` 按需激活 MCP 工具）

### 内建 Skills（`packages/runtime/skills/builtin/`）
`browser-form-filler`、`browser-operator`、`bug-triage`、`find-skills`、`release-readiness`、`repo-onboarding`、`skill-creator`。
涉及 skill 改动时，需同时关注 catalog、loader、usage tracking 与 builtin/user scope。

### 运行时可靠性机制
- 支持多文件夹工作区（按 `workspace.id` 统一寻址）。
- 内置 CJK token 预算控制（`tokenBudget.ts`）、响应式上下文压缩（reactive compaction）与防死循环守卫（doom-loop guard）。
- 桌面端附件预览依赖 Electron 注册的 `paopao-attachment://` 协议；主要 UI 组件位于 `apps/desktop/src/components/`（含 `Sidebar.tsx`、`CommandPalette.tsx`、`OnboardingPanel.tsx`、`WorkspaceFoldersModal.tsx`、`SkillsLibrary.tsx`、`AutomationCenter.tsx`、`SettingsPanel.tsx`、`chat/`、`tasks/`）。

---

## 4. 数据与落盘位置

默认数据根目录为 `~/.paopao`（由 `StorageLayout` 统一管理）：

- 全局配置与状态：`~/.paopao/app-settings.json`、`workspace-registry.json`、`logs/app.log`、`automations/`、`skills/`
- 工作区与会话数据：`~/.paopao/workspaces/<workspaceId>/`
  - `workspace.json`、`session.json`、`*-session.jsonl`（transcript）
  - `attachments/`、`tool-results/`
  - `other/tasks/`、`other/browser/session.json`、`other/session-memory.md`
  - `memory/`

修改存储结构、命名或迁移逻辑时，务必同步检查 `StorageLayout` 及对应 Store 的向后兼容逻辑。

---

## 5. 环境基线与常用命令

- **Node.js**：`>=22.22.1 <23`（基线 `22.22.1`）
- **pnpm**：`10.8.1`（`pnpm workspace` 仓库，勿绕开 workspace scripts）

```bash
pnpm install --frozen-lockfile   # 安装依赖（或 pnpm setup）
pnpm dev                         # 本地开发
pnpm start:app                   # 启动桌面应用（跨平台通用）
pnpm build                       # 构建 desktop
pnpm typecheck                   # 类型检查
pnpm test:runtime                # 运行 shared + runtime 全量测试
```

定向运行单个测试文件（推荐在开发局部模块时使用）：
```bash
npx tsx --tsconfig tsconfig.json --test packages/runtime/src/<path>.test.ts
```

---

## 6. 修改、验证与排错原则

### 开发与修改约定
1. **先明确边界再动手**：写方案或编码前，先用自己的话复述要解决的问题、交付物与隐含假设；判断问题属于 UI、Store、Shared 协议、Runtime 还是 Persistence。
2. **尊重分层入口**：
   - 改 Runtime 对外能力，从 `PaopaoRuntime`（`packages/runtime/src/index.ts`）和事件协议出发，不绕过主入口。
   - 改 Desktop 交互，沿 `preload.ts -> paopaoStore.ts -> component` 链路推进，不跳过状态层直连 IPC。
   - 跨层变更先稳住 `packages/shared` 的类型与 Snapshot 定义，再改上下游。
3. **增量与复用**：按 `strict` TypeScript 标准编写；优先复用现有 Store / Service / Pipeline，不重复造轮子；不随意删除看似未用的持久化兼容代码。
4. **第一性原理排错**：同类问题反复出现时，停下来检视整体方案是否跑偏，不要在同一条错误链路上堆补丁。

### 验证策略
开发大需求时，不在修改中途频繁跑全量测试；所有改动完成后统一按顺序验证：
1. 定向运行受影响模块的单测
2. `pnpm typecheck`
3. `pnpm test:runtime`
4. `pnpm start:app` 做桌面端手工链路验证（涉及 browser、attachment、automation、skill、流式事件时必测）

### 分层排错清单
- **多个 Snapshot（transcript / task / memory 等）同时异常** → 优先查 `shared` 协议或 `PaopaoRuntime` 入口。
- **UI 看起来“没更新”** → 先查 `paopaoStore` 是否收到 runtime event，再查 runtime 是否发出事件。
- **附件 / 截图 / 浏览器异常** → 排查业务逻辑外，同步检查 `paopao-attachment://` 协议、Puppeteer 可执行路径与本地路径解析。

---

## 7. 参考资料

- 参考 Claude Code 源码目录：`/Users/wanghaipeng/github_projects/claude_code_whp/src`
