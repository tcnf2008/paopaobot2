# AGENTS.md

## 项目定位

`paopaobot2` 是一个基于 `pnpm workspace + Electron + React + TypeScript + Node runtime + Python sidecar` 的本地智能助理 / agent 平台。

它不是纯前端项目，也不是单一后端项目。改动时要默认这是一个跨层系统：

- `apps/desktop` 负责桌面端 UI 和 Electron 壳
- `packages/runtime` 负责 agent runtime、tool pipeline、memory、task、skill、browser 等核心逻辑
- `packages/shared` 负责跨层共享类型与数据
- `python_sidecar` 负责 Python 能力，当前主要是网页抓取类 capability

## 先看什么

开始做任务时，优先查看这些文件：

1. `README.md`
2. `docs/agent-roadmap.md`
3. `docs/skill-system-design.md`
4. `docs/sidebar-workspace-session-redesign.md`
5. `ccDesgin.md`
6. `ccMemory.md`
7. `ccContextCompact.md`

这些文档已经包含了当前系统的设计方向、能力边界和后续演进路线。

## 目录职责

### `apps/desktop`

桌面端主应用，包含：

- React 界面
- Electron main / preload
- 侧边栏、聊天面板、任务面板、技能库等 UI

优先关注：

- `apps/desktop/src/App.tsx`
- `apps/desktop/src/main.tsx`
- `apps/desktop/src/state/paopaoStore.ts`
- `apps/desktop/src/components/`
- `apps/desktop/electron/main.ts`
- `apps/desktop/electron/preload.ts`

### `packages/runtime`

核心运行时，包含：

- `QueryLoop`
- tool 执行流水线
- memory / consolidation / extraction
- task / subagent
- skill catalog
- browser session
- model provider
- persistence

优先关注：

- `packages/runtime/src/index.ts`
- `packages/runtime/src/session/`
- `packages/runtime/src/tooling/`
- `packages/runtime/src/skills/`
- `packages/runtime/src/memory/`
- `packages/runtime/src/agents/`
- `packages/runtime/src/persistence/`
- `packages/runtime/src/browser/`

### `packages/shared`

跨层共享代码，当前主要是：

- skill 相关的共享定义
- 浏览器端共享逻辑
- 公共导出入口

### `python_sidecar`

Python 侧车服务，当前主要提供：

- FastAPI 服务
- `web.fetch` capability
- session 管理

优先关注：

- `python_sidecar/app/main.py`
- `python_sidecar/app/capabilities/web_fetch.py`
- `python_sidecar/app/session_store.py`
- `python_sidecar/tests/`

## 环境基线

- Node.js `22.22.1`
- pnpm `10.8.1`
- Python `3.13.*`

仓库使用 `pnpm workspace`，不要把它当成单包工程。

## 常用命令

### 安装依赖

```bash
pnpm install --frozen-lockfile
```

### 本地开发

```bash
pnpm dev
```

### 启动桌面应用

```bash
pnpm start:app
```

Windows 下也可以直接：

```bash
node scripts/start-app.mjs
```

### 构建

```bash
pnpm build
```

### 运行类型检查

```bash
pnpm typecheck
```

### 运行运行时测试

```bash
pnpm test:runtime
```

### Python sidecar 自检

```bash
node scripts/check-python-sidecar.mjs
```

## 修改原则

1. 先找最小改动面，再扩大范围。
2. 不要在没有必要时跨越多个层级重构。
3. 如果改动影响 `runtime` 和 `desktop` 两侧，优先保证接口稳定，再改 UI。
4. 如果涉及 Python sidecar，要同时考虑启动脚本、自检脚本和 FastAPI 路由。
5. 不要删除看起来“暂时没用”的能力，除非确认它是死代码。

## 代码约定

- TypeScript 代码默认按 `strict` 约束处理。
- 使用现有的模块边界和导出入口，不要直接绕过 `packages/*/src/index.ts` 乱引用内部实现。
- 优先复用已有工具、store 和 service，而不是重复造新模块。
- 新增文件前先确认是否已有同类实现。

## 验证顺序

做完改动后，优先按这个顺序验证：

1. 相关单测
2. `pnpm typecheck`
3. `pnpm test:runtime`
4. 桌面端手动启动验证
5. 如果碰到 Python 能力，补跑 `node scripts/check-python-sidecar.mjs`

## 排错原则

- 如果同类报错反复出现，先回头检查方案是否跑偏，而不是继续堆修补。
- 优先判断问题属于 UI、runtime、sidecar、还是数据模型层。
- 如果一个修复需要改很多地方，先补一条清晰的设计边界，再动手。

## 额外说明

这个仓库里已经有若干设计文档和历史分析文档。做较大的改动时，先对齐文档里的方向，再动代码。
改动后

