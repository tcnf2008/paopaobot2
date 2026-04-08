# 侧边栏多 Workspace / Session 升级方案

## 1. 这次要解决什么问题

当前桌面端的侧边栏仍然是单 `workspace` 视角：

- 一次只承载一个当前 workspace
- 只能看当前 workspace 下的 session
- 没有跨 workspace 快速切换
- 没有 workspace 排序、关闭、菜单操作
- 没有“启动后恢复上次对话”的全局入口

这会导致一个根本问题：

**用户真正想管理的是“正在进行的多个项目上下文 + 每个项目下最近的会话”，而不是反复先切 workspace、再找 session。**

从第一性原理看，侧边栏的职责不是“展示当前 workspace 的补充信息”，而是：

1. 承载用户当前所有活跃工作上下文
2. 让用户以最低切换成本回到任意一个历史会话
3. 在不打断主操作区的前提下完成项目级管理

所以本次改造的目标不是单点加按钮，而是把侧边栏升级成一个轻量的“工作区导航器”。

## 2. 我对需求的理解

你希望侧边栏对齐 Codex 的核心体验，具体包括：

1. 默认同时展示多个已打开的 workspace，新打开的置顶
2. 每个 workspace 有自己的菜单，可关闭、Open in Finder，并有新建 session 的快捷入口
3. 每个 workspace 默认展示 10 个归属 session，超出部分折叠；整个 session 列表也可折叠
4. workspace 支持拖拽排序
5. 启动应用时默认恢复上次对话；每个 session 支持删除，且需要二次确认
6. 点击任何已有 session，无论属于哪个 workspace，都可以快速切换

我做了两个假设：

- “关闭 workspace” 指的是从当前侧边栏的打开列表中移除，不删除该 workspace 的本地会话数据
- “打开上次对话” 指的是恢复“上一次活跃的 workspace + session 组合”，而不是每个 workspace 各自最后一次 session

如果这两个假设不对，后面的状态模型需要调整。

## 3. 设计原则

### 3.1 导航优先，不是信息堆叠

侧边栏第一职责是“切换”，不是展示大量属性。所以默认信息密度应控制在：

- workspace 层：名称、展开状态、快捷动作
- session 层：标题、最近更新时间、必要状态标识

### 3.2 全局状态与局部状态分离

这次最容易跑偏的地方，是把所有数据都塞进现有 `AppSettingsStore` 或单个 `workspace.json`。

更合理的边界是：

- `SessionStore`：只管单 workspace 内 session 的元数据与当前 session
- `workspace.json`：只管 workspace 本地状态
- 新增 `WorkspaceRegistryStore`：只管跨 workspace 的打开列表、顺序、折叠状态、最后活跃指针

### 3.3 恢复优先级清晰

应用重启后，用户最关心的是“回到刚才干到一半的上下文”。恢复逻辑必须是确定的，而不是模糊的“随便打开一个最近项目”。

### 3.4 常用操作一跳完成

用户最常见动作应保证一跳完成：

- 新建 session
- 切换到某个 session
- 折叠/展开 workspace
- 关闭 workspace
- 删除 session

## 4. 目标与非目标

### 4.1 目标

- 支持多个已打开 workspace 在侧边栏共存
- 支持跨 workspace 快速切换 session
- 支持 workspace 级折叠、排序、菜单操作
- 支持 session 默认只展示前 10 个
- 支持启动后恢复上次活跃会话
- 支持 session 删除与二次确认

### 4.2 非目标

- 本期不处理多窗口协同
- 本期不做 workspace 分组、收藏夹、标签体系
- 本期不做 session 搜索
- 本期不做 session 多选、批量删除
- 本期不改变主聊天区和任务区的信息结构

## 5. 信息架构

推荐把侧边栏拆成三层：

### 5.1 全局层

- 顶部应用导航
- 全局“打开 workspace”入口
- 可选的全局“新建 session”入口

### 5.2 Workspace 分组层

每个 workspace 是一个分组卡片/分组行，包含：

- 展开/折叠箭头
- workspace 名称
- 悬浮或常显的 `...` 菜单
- “新建 session”快捷按钮

### 5.3 Session 列表层

每个 workspace 下挂一组 session：

- 默认展示最近 10 个，按 `updatedAt` 倒序
- 超出 10 个显示“展开其余 N 个”
- 当前激活 session 高亮
- 每个 session 支持行内删除入口

## 6. 核心交互设计

## 6.1 多 Workspace 默认并列展示

### 交互规则

- 用户打开一个新 workspace 后，立即加入侧边栏顶部
- 已经打开过的 workspace 再次打开时，不重复创建，只移动到顶部并激活
- 默认按“最近打开/最近激活”排序，用户手动拖拽后进入“用户自定义顺序”

### 设计原因

“新打开的在上面”符合最近使用心智，也能降低新上下文切换成本。

## 6.2 Workspace 头部动作区

每个 workspace 头部建议包含两个显式动作：

- `...`：打开 workspace 菜单
- “纸笔/加号”图标：在该 workspace 下新建 session

菜单项建议为：

- `Open in Finder`
- `新建 Session`
- `重命名 Workspace`，如果当前支持自定义别名
- `关闭 Workspace`

不建议首期放 `Archive threads` 这类大动作，先把基础导航做稳。

### 快捷键建议

- 建议 `Cmd/Ctrl + Shift + N`：在当前激活 workspace 下新建 session

这样能避开未来可能的 `Cmd/Ctrl + N = 新窗口` 语义冲突。

## 6.3 Workspace 下的 Session 展开规则

### 默认展示

- 每个 workspace 默认展开
- 默认展示该 workspace 最近 10 个 session
- 超出 10 个时，列表底部展示：
  - `展开其余 N 个`
  - 展开后变为 `收起`

### 二级折叠

workspace 支持整体折叠：

- 折叠后只显示 workspace 头部
- 再次展开后，保留之前“是否展开其余 session”的状态

### 推荐默认值

- `workspace.isCollapsed = false`
- `workspace.isOverflowExpanded = false`

这能保证信息不至于过载，同时不破坏用户已打开的上下文。

## 6.4 Workspace 拖拽排序

### 交互规则

- 拖拽手柄区域建议就是整个 workspace 头部
- 仅支持 workspace 级拖拽，不支持 session 在不同 workspace 间拖动
- 拖拽完成后立即持久化顺序

### 技术建议

- 前端优先用 `@dnd-kit/sortable`
- 不建议使用原生 HTML5 DnD 直接硬做，键盘可访问性和拖拽反馈通常更差

### 排序优先级

- 未发生手动拖拽前：按最近打开时间倒序
- 发生过手动拖拽后：按用户自定义顺序
- 新打开 workspace：插入顶部，不打乱其余自定义顺序

## 6.5 启动时恢复上次对话

### 恢复目标

启动时恢复：

- 上次活跃的 workspace
- 该 workspace 下上次活跃的 session

### 恢复流程

1. 读取全局 `WorkspaceRegistryStore`
2. 恢复“打开中的 workspace 列表”
3. 选中 `lastActiveWorkspaceId`
4. 尝试选中该 workspace 对应的 `lastActiveSessionId`
5. 如果 session 不存在，回退到该 workspace 最近 session
6. 如果 workspace 不存在，回退到最近打开的可用 workspace
7. 如果没有可恢复 workspace，进入 landing 状态

### 边界处理

- workspace 路径已不存在：提示该项目不可用，并自动跳过
- session 文件缺失：自动回退到最近 session
- 没有 session：自动创建一个新的 primary session

## 6.6 Session 删除

### 交互规则

- 删除按钮默认仅在 hover 当前行时出现
- 首次点击进入“确认删除”态
- 3 秒内再次点击才真正删除；或者显示行内确认文案 `再次点击删除`

### 约束

- 正在运行中的 session 不允许删除
- 若删除的是当前激活 session：
  - 优先切到同 workspace 的下一个最近 session
  - 若该 workspace 已无 session，则自动折叠为空状态，或创建新 session，二选一

### 推荐决策

建议：

- 当前 workspace 删除最后一个 session 时，自动创建一个空的新 session

原因是侧边栏与主面板都默认依赖一个活跃 session，避免把主界面打回半空状态更稳。

## 6.7 跨 Workspace Session 快速切换

### 交互规则

- 点击任意 session 行，立即切换到对应 workspace + session
- 若该 session 所属 workspace 当前不是激活 workspace：
  - 先激活目标 workspace
  - 再激活目标 session
  - 主聊天面板与任务面板同步刷新

### 反馈

- 当前激活 session 行高亮
- 所属 workspace 头部有更明显的激活态

## 7. 推荐的视觉与布局规则

### 7.1 Workspace 行

建议结构：

- 左：折叠箭头 + 文件夹图标 + workspace 名称
- 右：`...` + 新建 session 图标

交互细节：

- hover 整行出现轻微底色
- 激活 workspace 背景比普通 hover 更强
- 菜单与新建按钮在 hover 时增强显著性

### 7.2 Session 行

建议展示：

- 标题
- 最近更新时间，例如 `2 小时前`
- 可选状态点或轻量状态文本
- hover 时显示删除按钮

不建议首期在 session 行塞过多统计字段，否则会影响列表可扫描性。

## 8. 状态模型设计

这里是本次升级最关键的部分。

## 8.1 为什么不能只改 `AppSettingsStore`

当前 `AppSettingsStore` 只适合承载全局业务设置，例如权限模式：

- `accessPermission`

而本次新增的是“应用壳层导航状态”，它具有这些特征：

- 与具体业务配置无关
- 频繁变化
- 需要和 workspace/session 的恢复逻辑协同
- 有一部分是纯 UI 状态

所以更合理的方案是新增单独存储，例如：

- `workspace-registry.json`

## 8.2 推荐新增的全局存储

建议新增 `WorkspaceRegistryStore`，负责持久化：

- 当前打开的 workspace 列表
- workspace 显示顺序
- 每个 workspace 是否折叠
- 每个 workspace 的 session overflow 是否展开
- 上次活跃的 workspace
- 每个 workspace 最后活跃的 session
- 全局最后活跃的 session

推荐数据结构：

```ts
type WorkspaceRegistryState = {
  workspaceOrder: string[]; // workspaceId[]
  openWorkspaceIds: string[];
  lastActiveWorkspaceId: string | null;
  lastActiveSessionId: string | null;
  workspaceUiState: Record<
    string,
    {
      isCollapsed: boolean;
      isOverflowExpanded: boolean;
      lastActiveSessionId: string | null;
    }
  >;
};
```

说明：

- `workspaceId` 继续从 `rootPath` 稳定导出即可
- `SessionStore` 仍保留每个 workspace 自己的 `currentSessionId`
- `WorkspaceRegistryStore` 决定“应用启动后先恢复哪个 workspace/session”

## 8.3 现有存储边界如何调整

### `workspace.json` 继续负责

- `workspace`
- `currentSessionId`
- `sessionIds`

### `session.json` 继续负责

- 单个 session 的元数据

### 新增 `workspace-registry.json` 负责

- 多 workspace 打开列表
- workspace 顺序
- workspace UI 折叠态
- 全局恢复指针

这个边界最稳，因为：

- 单 workspace 数据仍按项目目录隔离
- 跨 workspace 导航状态集中管理
- 不会把“UI 状态”污染到每个项目自己的状态文件

## 9. API / Runtime 改造建议

当前运行时的核心问题是：

- `openWorkspace(rootPath)` 会直接把 renderer 切到这个 workspace
- 前端只有一个 `workspace`、一个 `sessions` 列表
- `selectSession` 只能在当前 workspace 语义下工作

要支持新侧边栏，建议引入“应用壳层快照”。

## 9.1 推荐新增快照模型

```ts
type WorkspaceSidebarGroup = {
  workspace: WorkspaceSnapshot;
  sessions: SessionSnapshot[];
  currentSessionId: string | null;
  isCollapsed: boolean;
  isOverflowExpanded: boolean;
};

type SidebarSnapshot = {
  groups: WorkspaceSidebarGroup[];
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
};
```

Renderer 不再只拿单个 `workspace + sessions`，而是拿整个 sidebar 快照，再从中派生当前主面板展示对象。

## 9.2 推荐新增 Runtime / IPC 能力

- `bootstrapApp()`
  - 启动时读取 registry，恢复打开的 workspaces 与最后活跃 session
- `openWorkspace(rootPath)`
  - 打开 workspace，并更新 sidebar 快照
- `closeWorkspace(workspaceId)`
  - 仅从打开列表移除
- `selectSessionGlobal({ workspaceId, sessionId })`
  - 支持跨 workspace 直接切换
- `createSession({ workspaceId, ... })`
  - 语义保留，但返回 sidebar 快照和当前会话快照
- `deleteSession({ workspaceId, sessionId })`
  - 删除 session，并返回切换后的活跃状态
- `reorderWorkspaces({ workspaceIds })`
  - 持久化拖拽顺序
- `toggleWorkspaceCollapse({ workspaceId })`
- `toggleWorkspaceOverflow({ workspaceId })`
- `openWorkspaceInFinder({ workspaceId })`

## 9.3 事件建议

现有事件如 `workspace.updated`、`session.selected` 更偏单 workspace。

建议追加或逐步收敛到：

- `sidebar.updated`
- `active.session.changed`
- `session.deleted`
- `workspace.closed`
- `workspace.reordered`

这样 renderer 会更容易维护一致状态。

## 10. 关键边界场景

### 10.1 删除当前正在运行的 session

建议禁止，并提示：

- `该 session 正在运行，需等待本轮结束后再删除`

### 10.2 关闭当前激活 workspace

处理顺序建议为：

1. 关闭该 workspace
2. 若仍有其他打开 workspace，切到列表顶部或最近活跃 workspace
3. 若没有，进入 landing 状态

### 10.3 被关闭的 workspace 再次打开

- 不新建重复项
- 恢复其原有 session 数据
- 放到顶部
- 记为当前活跃 workspace

### 10.4 同一路径 workspace 重复打开

- 直接激活已有项
- 不重复插入

### 10.5 session 数量很多

- 默认只渲染前 10 个
- 展开更多时再完整渲染
- 如后续 session 规模继续增长，可再加虚拟列表

## 11. 用户任务流

### 11.1 在新项目中开始工作

1. 用户点击 `Open Workspace`
2. 新 workspace 插入顶部并自动展开
3. 自动打开该 workspace 上次活跃 session；若没有则创建新 session
4. 用户可以直接继续工作，或点击 workspace 右侧按钮新建 session

### 11.2 在已有项目间切换

1. 用户在侧边栏看到多个 workspace
2. 点击任意目标 session
3. 主面板立即切到对应 workspace/session

### 11.3 清理旧 session

1. hover 某个 session
2. 点击删除按钮
3. 行内进入确认态
4. 再次点击后执行删除
5. 侧边栏与主面板自动回退到合法的下一个活跃对象

## 12. 分阶段落地建议

不建议一口气全改。更稳的拆法如下。

### Phase 1：数据层与启动恢复

- 新增 `WorkspaceRegistryStore`
- 新增 `bootstrapApp()`
- 支持恢复多个打开 workspace
- renderer 改成消费 `SidebarSnapshot`

交付结果：

- 应用重启后可恢复“多个 workspace + 上次活跃 session”

### Phase 2：核心交互补齐

- workspace 分组渲染
- workspace 菜单
- workspace 内新建 session
- session 默认 10 条与 overflow 展开
- 跨 workspace session 切换

交付结果：

- 侧边栏可日常使用

### Phase 3：高级操作

- workspace 拖拽排序
- session 删除
- 关闭 workspace
- Open in Finder

交付结果：

- 体验接近目标图

### Phase 4：细节打磨

- 键盘导航
- hover 反馈
- loading / skeleton
- 异常恢复提示

## 13. 验收标准

满足以下行为即可认为本轮升级达标：

- 打开两个以上 workspace 后，侧边栏稳定展示多个 workspace 分组
- 新打开 workspace 默认出现在顶部
- 每个 workspace 都能独立展开/折叠 session 列表
- 每个 workspace 默认只显示 10 个 session，且可展开更多
- 点击任意 workspace 下任意 session，主面板都能正确切换
- 重启应用后，能恢复到上次活跃的 workspace + session
- session 删除需要二次确认，且不会误删
- workspace 顺序拖拽后，重启应用仍保持

## 14. 我建议的技术路线

如果目标是“尽快做出可用版本”，最稳妥的路线不是先重做所有 UI，而是：

1. 先补全全局 `WorkspaceRegistryStore`
2. 再让 runtime 输出 `SidebarSnapshot`
3. 最后重写 `Sidebar.tsx`

原因很直接：

- 这次真正复杂的是状态模型，不是按钮摆放
- 如果继续沿用现在“一个 workspace + 一个 sessions 数组”的前端状态，UI 会很快写成补丁地狱
- 先把数据模型拉直，后面的拖拽、折叠、恢复、删除都会简单很多

## 15. 和当前代码的直接关系

基于当前仓库实现，以下模块会直接受影响：

- `/apps/desktop/src/components/Sidebar.tsx`
- `/apps/desktop/src/hooks/usePaopaoRuntime.ts`
- `/apps/desktop/src/App.tsx`
- `/packages/runtime/src/index.ts`
- `/packages/runtime/src/persistence/SessionStore.ts`
- `/packages/runtime/src/persistence/AppSettingsStore.ts`

其中建议新增：

- `/packages/runtime/src/persistence/WorkspaceRegistryStore.ts`

同时建议不要把 sidebar 的跨 workspace 状态继续塞进：

- `/packages/runtime/src/persistence/AppSettingsStore.ts`

因为它的职责已经不对了。

## 16. 最后结论

这次升级本质上是在把侧边栏从“当前 workspace 的附属面板”升级成“应用级工作区导航器”。

如果只按 UI 需求逐条打补丁，短期能做出来，但后面一定会卡在：

- 启动恢复逻辑混乱
- 跨 workspace 切换状态不一致
- 删除与关闭动作互相打架
- 拖拽顺序无法稳定持久化

更优解是：

- 用 `WorkspaceRegistryStore` 承载跨 workspace 壳层状态
- 用 `SidebarSnapshot` 统一驱动前端
- 分阶段补齐切换、恢复、折叠、删除、排序

这样改一次，后面再加搜索、收藏、归档、筛选，结构都还是稳的。
