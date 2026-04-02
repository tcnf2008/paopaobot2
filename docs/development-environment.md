# 泡泡Bot 开发环境搭建

本文档对应当前仓库的第一条可运行纵向切片，目标是把本地环境收敛成一套可复现的桌面应用开发基线。

## 1. 这套环境要解决什么问题

当前仓库已经不是纯文档仓库，而是一个可运行的 `pnpm` monorepo：

- `apps/desktop`: `Electron + React + Vite`
- `packages/runtime`: 基于 `Node.js` 的本地 Runtime
- `packages/shared`: 桌面端和 Runtime 共享类型

所以环境建设的重点不是“随便装个 Node”，而是保证下面几件事同时成立：

1. `Electron` 能正常安装并启动桌面端
2. `Node 22` 能支持当前 Runtime 里直接使用的 `node:sqlite`
3. `pnpm workspace` 能稳定安装和执行脚本
4. 后续接入 `SQLite / Drizzle / Playwright / 模型网关` 时，不需要推翻当前基线

## 2. 固定版本

仓库已经固化以下版本：

- `Node.js`: `22.22.1`
- `pnpm`: `10.8.1`

对应配置：

- 根目录 [`.nvmrc`](/Users/wanghaipeng/github_projects/paopaobot2/.nvmrc)
- 根目录 [`package.json`](/Users/wanghaipeng/github_projects/paopaobot2/package.json)
- 根目录 [`pnpm-workspace.yaml`](/Users/wanghaipeng/github_projects/paopaobot2/pnpm-workspace.yaml)

为什么选 `Node 22`：

- Runtime 已直接使用 `node:sqlite`
- 当前依赖包含 `Electron 35`、`Vite 6`、`React 19`
- `22.x` 作为当前 LTS 线，更适合桌面端开发基线

## 3. 首次安装

### 3.1 macOS 前置条件

建议先确认：

```bash
xcode-select -p
```

如果没有安装 Command Line Tools，执行：

```bash
xcode-select --install
```

### 3.2 启用 pnpm

当前机器如果只有 `node`、没有全局 `pnpm`，直接启用 Corepack 即可：

```bash
corepack enable
pnpm -v
```

预期版本：

```bash
10.8.1
```

### 3.3 切到项目要求的 Node 版本

如果你使用 `nvm`：

```bash
nvm install
nvm use
node -v
```

预期版本：

```bash
v22.22.1
```

如果你不用 `nvm`，也至少要保证本机 `node -v` 在 `22.x`。

### 3.4 安装依赖

在仓库根目录执行：

```bash
pnpm install --frozen-lockfile
```

仓库已经把 `electron` 和 `esbuild` 加入 `pnpm` 的允许构建脚本白名单，避免在新机器上安装时被 `pnpm 10` 默认拦截。

## 4. 常用命令

### 4.1 一键安装

```bash
pnpm setup
```

### 4.2 启动桌面端开发环境

```bash
pnpm dev
```

### 4.3 构建

```bash
pnpm build
```

### 4.4 类型检查

```bash
pnpm typecheck
```

## 5. 运行时数据位置

当前 Runtime 会把本地状态写到用户目录下：

- `~/.paopao/app.db`

后续如果补充产物与日志目录，会继续收敛在 `~/.paopao/` 下。

## 6. 当前验证结果

在这台机器上已经验证：

- `node -v` 为 `v22.22.1`
- `pnpm -v` 为 `10.8.1`
- `pnpm install --frozen-lockfile` 可执行
- `pnpm build` 可执行
- `pnpm typecheck` 可执行

补充说明：

- 当前仓库仍存在未提交中的业务代码改动，但本次环境基线验证已经通过

## 7. 下一步建议

如果你准备继续按架构文档推进，实现层面的环境我建议按下面顺序补：

1. 引入 `Drizzle ORM`，把 SQLite schema 和 TypeScript 查询层收敛起来
2. 增加 `.env.example`，为模型供应商和后续浏览器能力预留配置入口
3. 在 `packages/runtime` 补最小测试与 smoke check，避免以后环境问题和业务问题混在一起
4. 等浏览器能力进入 MVP 再接入 `Playwright`，不要现在提前把依赖面铺太大
