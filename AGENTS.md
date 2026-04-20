# AGENTS.md

## 项目定位

`paopaobot2` 当前不是一个“只有聊天 UI 的壳”，而是一个已经打通了桌面端、runtime、工具系统、持久化、技能、任务、记忆、浏览器会话和自动化的本地 agent 平台。

当前代码形态可以概括为：

- `apps/desktop`：Electron + React 桌面应用，负责工作区侧边栏、聊天区、任务区、技能库、自动化中心、设置面板、附件预览等交互。
- `packages/runtime`：真正的 agent runtime。负责 session/query loop、tool pipeline、memory、task、subagent、automation、browser、skill catalog、persistence、model gateway。
- `packages/shared`：跨层共享类型、快照结构、工具名、浏览器/附件/自动化/任务等协议定义。

请默认这是一个跨层系统。很多改动表面在 UI，实质会牵到 shared snapshot 和 runtime 事件流；很多改动表面在 runtime，也会牵到 desktop 展示和 IPC。

## 当前已实现的主要功能

基于当前代码，项目已经有这些落地能力：

- 工作区管理：打开工作区、关闭工作区、侧边栏排序、折叠、会话切换。
- 会话系统：创建会话、选择会话、重命名、删除、继续会话、取消运行中的会话。
- 聊天与流式渲染：runtime 通过事件流把消息、stream delta、任务更新推给 renderer。
- 工具调用体系：已接入 `Read`、`Edit`、`Write`、`Bash`、`Grep`、`Glob`、`WebFetch`、`WebSearch`、`AttachFile`、memory tools、task tools、skill tools、browser tools、subagent tool。
- 任务系统：显式 task 创建、更新、取消、列表展示；桌面端已有独立任务面板。
- 子代理系统：runtime 内已实现 agent registry、subagent context/handoff、sidechain session 与持久化。
- 记忆系统：session memory、project memory、agent/global memory、memory extraction、memory consolidation、auto dream pipeline。
- 技能系统：builtin skill + user/global skill catalog，支持 reload、import、export、load、run、usage tracking。
- 浏览器能力：BrowserOpen / Inspect / Action / Screenshot，底层通过 Puppeteer 驱动无头浏览器并持久化 browser session snapshot。
- Web 内容抓取：`web.fetch` capability，包含 HTTP provider、Playwright fallback、article/portal extractor、markdown/text 转换。
- 自动化：自动化创建、更新、删除、立即触发、运行历史查询；桌面端已有 Automation Center。
- 附件系统：会话附件导入、存储、预览、打开、另存；Electron 注册了 `paopao-attachment://` 协议。
- 应用设置：LLM 基础配置、上下文窗口/输出 token、任务面板折叠状态等。
- 持久化：workspace、session、transcript、task、artifact、attachment、memory、browser session、automation、skill usage 都已落盘。
- 日志：runtime 和 desktop main 都已接入统一 logger。

不要把 roadmap 或设计文档里的目标直接当成“已经实现”。优先以当前代码和入口文件为准。

## 开始任务时先看什么

先建立事实，再决定改动边界。建议按下面顺序看：

1. `README.md`
2. `AGENTS.md`
3. `packages/runtime/src/index.ts`
4. `packages/shared/src/index.ts`
5. `apps/desktop/src/App.tsx`
6. `apps/desktop/src/state/paopaoStore.ts`
7. `apps/desktop/electron/main.ts`
8. `apps/desktop/electron/preload.ts`

如果任务偏设计对齐，再补看这些文档：

1. `docs/agent-roadmap.md`
2. `docs/skill-system-design.md`
3. `docs/sidebar-workspace-session-redesign.md`
4. `ccDesgin.md`
5. `ccMemory.md`
6. `ccContextCompact.md`

原则是：先看代码入口确认“现在怎么跑”，再看文档确认“为什么这样设计、后面想演进到哪”。

## 目录职责

### `apps/desktop`

桌面端主应用，当前已经覆盖：

- 侧边栏工作区/会话树
- 聊天面板与流式消息展示
- 任务面板
- 技能库
- 自动化中心
- 设置面板
- 附件选择、预览、打开、另存
- Electron IPC 与 runtime 桥接

优先关注：

- `apps/desktop/src/App.tsx`
- `apps/desktop/src/state/paopaoStore.ts`
- `apps/desktop/src/components/Sidebar.tsx`
- `apps/desktop/src/components/chat/ChatPanel.tsx`
- `apps/desktop/src/components/tasks/TaskPanel.tsx`
- `apps/desktop/src/components/SkillsLibrary.tsx`
- `apps/desktop/src/components/AutomationCenter.tsx`
- `apps/desktop/electron/main.ts`
- `apps/desktop/electron/preload.ts`

### `packages/runtime`

核心运行时。当前已经实现的主干包括：

- `PaopaoRuntime` 总入口
- `QueryLoop`
- `ToolExecutionPipeline`
- tool registry 与工具实现
- task / subagent / handoff
- skill catalog / load / run / usage
- memory extraction / consolidation / dream
- browser session manager
- automation store 与 automation run
- transcript / session / attachment / artifact / workspace persistence
- model gateway

优先关注：

- `packages/runtime/src/index.ts`
- `packages/runtime/src/session/QueryLoop.ts`
- `packages/runtime/src/session/ToolExecutionPipeline.ts`
- `packages/runtime/src/tooling/registry.ts`
- `packages/runtime/src/tooling/tools/`
- `packages/runtime/src/agents/`
- `packages/runtime/src/skills/`
- `packages/runtime/src/memory/`
- `packages/runtime/src/browser/`
- `packages/runtime/src/persistence/`

### `packages/shared`

不是简单的“types 包”，而是 desktop 和 runtime 之间的协议层。这里定义了：

- tool name 枚举
- session/task/automation/browser/attachment/skill 等 snapshot
- app settings
- runtime event 协议
- 部分共享文本处理与展示辅助函数

优先关注：

- `packages/shared/src/index.ts`

### `packages/runtime/src/capabilities`

当前 capability 层主要是 `web.fetch`，但这块已经不只是简单 HTTP 请求，而是包含：

- HTTP provider
- Playwright provider fallback
- article / portal extractor
- HTML 清洗
- markdown / text 归一化

优先关注：

- `packages/runtime/src/capabilities/webFetch/WebFetchService.ts`
- `packages/runtime/src/capabilities/webFetch/providers/`
- `packages/runtime/src/capabilities/webFetch/extractors/`
- `packages/runtime/src/capabilities/webFetch/transform/`

## 当前内建工具与能力边界

当前 runtime 已注册的工具包括：

- 文件与命令：`Read`、`Edit`、`Write`、`Bash`、`Grep`、`Glob`
- Web：`WebFetch`、`WebSearch`
- Memory：`MemoryRead`、`MemorySearch`、`MemoryWrite`、`MemoryConsolidate`
- Task：`TaskCreate`、`TaskList`、`TaskRead`、`TaskUpdate`、`TaskCancel`
- Skill：`SkillList`、`SkillLoad`、`SkillRun`
- Browser：`BrowserOpen`、`BrowserInspect`、`BrowserAction`、`BrowserScreenshot`
- Agent 与附件：`Subagent`、`AttachFile`

如果你在改 agent 行为、工具注入、system prompt、工具权限、工具执行结果落盘，请同时检查：

- `packages/shared/src/index.ts` 里的 `ToolName`
- `packages/runtime/src/tooling/registry.ts`
- `packages/runtime/src/agents/AgentRegistry.ts`
- `packages/runtime/src/session/QueryLoop.ts`
- `packages/runtime/src/session/ToolExecutionPipeline.ts`

## 当前内建 skills

仓库里当前 builtin skills 在：

- `packages/runtime/skills/builtin/browser-form-filler`
- `packages/runtime/skills/builtin/browser-operator`
- `packages/runtime/skills/builtin/bug-triage`
- `packages/runtime/skills/builtin/find-skills`
- `packages/runtime/skills/builtin/release-readiness`
- `packages/runtime/skills/builtin/repo-onboarding`
- `packages/runtime/skills/builtin/skill-creator`

如果任务涉及 skill 发现、导入导出、展示、激活、运行，不要只改 UI 或只改 store，要把 catalog、loader、usage 和 builtin/user scope 一起看清楚。

## 数据与落盘位置

默认数据根目录是用户主目录下的 `.paopao`。

重点路径：

- 日志：`~/.paopao/logs/app.log`
- app settings：`~/.paopao/app-settings.json`
- workspace registry：`~/.paopao/workspace-registry.json`
- automations：`~/.paopao/automations/`
- global skills：`~/.paopao/skills/`
- project 数据：`~/.paopao/projects/<sanitized-root>/`

单个 project/session 下面当前会持久化这些内容：

- `workspace.json`
- `session.json`
- `*-session.jsonl` transcript
- `attachments/`
- `tool-results/`
- `other/tasks/`
- `other/browser/session.json`
- `other/session-memory.md`
- `memory/`

如果改了存储结构、文件命名、兼容旧路径的逻辑，要同步检查 `StorageLayout` 和各 store 的迁移/回退路径。

## 环境基线

- Node.js `22.22.1`
- pnpm `10.8.1`

这是 `pnpm workspace` 仓库，不要按单包项目理解，也不要随意绕开 workspace script。

## 常用命令

安装依赖：

```bash
pnpm install --frozen-lockfile
```

本地开发：

```bash
pnpm dev
```

启动桌面应用：

```bash
pnpm start:app
```

Windows 也可以直接：

```bash
node scripts/start-app.mjs
```

构建：

```bash
pnpm build
```

类型检查：

```bash
pnpm typecheck
```

运行 shared + runtime 测试：

```bash
pnpm test:runtime
```

## 修改原则

1. 先从最小改动面入手，再决定是否扩大范围。
2. 改动前先判断问题主要落在哪一层：desktop、shared、runtime、capability、persistence、memory、automation。
3. 如果同时影响 runtime 和 desktop，优先稳住 shared snapshot / IPC / runtime event 边界，再改 UI。
4. 不要把设计文档里的未来形态直接补进代码；先尊重当前实现，再做增量演进。
5. 不要删除看起来“暂时没用”的能力，除非确认是死代码并确认没有持久化兼容成本。
6. 如果一个修复开始牵很多地方，先明确边界：到底是在修协议、修状态流，还是修展示层。
7. 基于第一性原理判断问题，不要在同一条错误链路上持续堆补丁。

## 代码约定

- TypeScript 默认按 `strict` 心态处理。
- 优先复用现有 store、service、snapshot、tool、pipeline，不要重复造轮子。
- 新增 shared 类型前，先确认现有 snapshot/event 是否已覆盖。
- 修改 runtime 对外行为时，优先从 `packages/runtime/src/index.ts` 的公开方法和事件出发，不要绕过总入口乱接。
- 修改 desktop 行为时，优先沿着 `preload.ts -> paopaoStore.ts -> component` 这条链路看，不要跳过状态层直接分散访问 IPC。
- 新增文件前，先确认现有目录中是否已经有同类实现。

## 验证策略

遵循仓库约定：开发一个大需求时，修改过程中不要反复跑测试，所有改动完成后再统一跑一轮验证。

建议验证顺序：

1. 相关单测
2. `pnpm typecheck`
3. `pnpm test:runtime`
4. `pnpm start:app` 做桌面端手动验证
5. 如果涉及 browser、attachment、automation、skill import/export 或流式事件，补做对应手工链路验证

## 排错原则

- 同类错误反复出现时，先回头检查方案是否跑偏，不要只继续打补丁。
- 先分层判断：是 UI 显示错、store 状态错、runtime 事件错、持久化数据错，还是 tool/capability 行为错。
- 如果某个问题同时影响 transcript、task、automation、memory 等多种快照，优先怀疑 shared 协议或 runtime 入口，而不是组件本身。
- 如果桌面端看起来“没更新”，先查 renderer store 是否收到 runtime event，再查 runtime 是否真的发出了事件。
- 如果附件、截图、浏览器能力异常，除了业务逻辑，还要检查 Electron 协议、Puppeteer 可执行路径和本地文件路径是否正确。

## 额外说明

- `paopaobot2` 参考的 claude code 代码地址：`/Users/wanghaipeng/github_projects/claude_code_whp/src`
- 做较大改动时，先对齐当前代码事实，再参考设计文档判断是否符合演进方向。
- 写方案或开始实现前，先用自己的话复述：要解决什么问题、交付物是什么、哪里有假设。
