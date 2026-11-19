l# paopaobot

本项目是基于参考claude code 的agent能力，做一款功能强大的智能数字助理agent系统，能处理复杂的任务，比如：代码编写，各类自动化任务。
本项目的目标是希望开发一个通用的 智能数字助理。能按指示完成一些任务：比如编写代码、编写PPT、定时任务等。
也有人格、能更新记忆、主动找事情做。
请分析下项目的当前功能，思考一下接下来应该怎么继续优化和升级。

目标是：
1. 能达到claude code 的编码能力。
2. 通过逐步扩展，后续能控制浏览器浏览网页，能处理复杂的任务，比如：各类自动化任务。

## 架构文档

需要基于 harness agent 思想进行程序设计与开发。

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

## 打包成安装包

桌面端用 [electron-builder](https://www.electron.build/) 打包，配置写在 `apps/desktop/package.json` 的 `build` 字段里，产物统一输出到 `apps/desktop/release/`。

### 前置条件

- Node.js `22.22.1`、pnpm `10.8.1`（`package.json` 的 `engines` 要求 `>=22.22.1 <23`）
- 已执行过 `pnpm install --frozen-lockfile`
- macOS 打包需要 Xcode Command Line Tools（`sips` / `iconutil` / `codesign`）

先确认当前 Node 版本：

```bash
node -v   # 需要 v22.22.1
```

如果版本不对，或非交互 shell 里报 `pnpm: command not found`，先切到对应 node 并补 PATH：

```bash
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH"
```

> **注意 corepack 坑**：仓库根目录的 `dist:desktop` / `dist:win` / `pack:desktop` 内部走的是 `corepack pnpm`。
> 在 `node v22.11.0`（本机默认版本）下执行会直接失败，报 `Error: Cannot find matching keyid`（corepack 内置签名密钥校验不通过）。
> 解决办法二选一：切到 `node v22.22.1` 后再跑根脚本，或改用下面 `pnpm --filter` 的形式（不经过 corepack）。

### 一键打包（推荐）

切到 `node v22.22.1` 后，在仓库根目录执行：

```bash
# macOS：产出 .dmg + .zip（默认 arm64）
pnpm dist:desktop

# Windows：产出 NSIS 安装包（.exe，x64）
pnpm dist:win

# 只解包成 .app 目录，不生成安装包，用于快速自检（快很多）
pnpm pack:desktop
```

这三个脚本内部都是 `corepack pnpm --filter @paopao/desktop run ...`，会先跑 `vite build` 再调用 electron-builder。

不依赖 corepack 的等价写法（任意 node 版本可用，推荐在 node 不是 22.22.1 时使用）：

```bash
pnpm --filter @paopao/desktop run dist        # 等价于 pnpm dist:desktop
pnpm --filter @paopao/desktop run dist:win    # 等价于 pnpm dist:win
pnpm --filter @paopao/desktop run pack        # 等价于 pnpm pack:desktop
```

### 产物位置

打包完成后看 `apps/desktop/release/`：

| 文件 | 说明 |
| --- | --- |
| `泡泡Bot-0.1.0-arm64.dmg` | macOS 安装镜像，双击挂载后把 App 拖进「应用程序」 |
| `泡泡Bot-0.1.0-arm64-mac.zip` | macOS 压缩包，便于分发或配合自动更新 |
| `泡泡Bot Setup 0.1.0.exe` | Windows NSIS 安装包，支持自选安装目录、桌面/开始菜单快捷方式 |
| `mac-arm64/泡泡Bot.app` | 未压缩的 App 目录，可直接双击验证 |

`release/` 已在 `.gitignore` 里，不会进版本库。

### 分步执行

想单独控制每一步时，可以直接在 `apps/desktop` 里跑：

```bash
cd apps/desktop

pnpm build          # 只做 vite 构建，产出 dist/ 和 dist-electron/，不生成安装包
pnpm dist           # build + electron-builder（当前平台默认产物）
pnpm dist:win       # build + electron-builder --win
pnpm pack           # build + electron-builder --dir（只出目录）
```

指定其它平台或架构时，把参数透传给 electron-builder：

```bash
# 在 apps/desktop 下
pnpm exec electron-builder --mac --arm64      # 已验证
pnpm exec electron-builder --mac --x64        # 交叉构建，未验证
pnpm exec electron-builder --win --x64        # 已验证（在 macOS 上也能交叉构建）
```

### 修改版本号

安装包文件名和 App 内的 `CFBundleShortVersionString` 都取自 **`apps/desktop/package.json` 的 `version`**（根 `package.json` 的同名字段不参与打包）。改完再重新打包即可：

```bash
# 把 0.1.0 改成目标版本，然后重新打包
# apps/desktop/package.json -> "version": "0.1.0"
pnpm dist:desktop
```

### 修改图标

图标源文件是 `apps/desktop/public/icon.svg`，构建用的三份产物在 `apps/desktop/build/`（`icon.icns` / `icon.ico` / `icon.png`）。换图后重新生成：

```bash
pnpm --filter @paopao/desktop generate:icons
```

该脚本依赖 macOS 的 `sips`、`iconutil` 和 Python 的 Pillow，只在 macOS 上可跑。

### 打包内容说明

`build.files` 只收 `dist/**`、`dist-electron/**`、`build/**`、`package.json`，其余源码不进包体。

内置技能通过 `extraResources` 单独放进 App 的资源目录：

```
apps/desktop/release/mac-arm64/泡泡Bot.app/Contents/Resources/builtin-skills/
```

来源是 `packages/runtime/skills/builtin`。新增内置技能后重新打包才会生效。

### 签名与公证

当前配置没有设置证书，electron-builder 走 **ad-hoc 签名**（`Signature=adhoc`、`TeamIdentifier=not set`），也没有做 Apple 公证。所以：

- 本机双击可用
- 分发给别人时，对方会被 Gatekeeper 拦截，需要手动执行 `xattr -dr com.apple.quarantine <App路径>` 或到「系统设置 → 隐私与安全性」里放行
- 要正式分发，需要配置 Apple Developer ID 证书与公证（`CSC_LINK` / `CSC_KEY_PASSWORD` / `APPLE_ID` 等环境变量），并验证 `codesign` 与 `spctl` 结果

### 常见问题

- **`pnpm build` 之后没看到安装包**：`build` 只执行 vite 构建，出安装包要用 `dist:desktop` / `dist:win`。
- **`pnpm dist:desktop` 报找不到 electron-builder 或 Electron 下载超时**：确认依赖已装好，并且能访问 Electron 的下载源；必要时配置镜像。
- **只想要 arm64、却打出了多余架构**：显式传 `--mac --arm64`。
- **怀疑内置资源没进包**：打包后直接 `ls` App 的 `Contents/Resources/builtin-skills` 核对。

更多说明见 [开发环境搭建](./docs/development-environment.md)。
