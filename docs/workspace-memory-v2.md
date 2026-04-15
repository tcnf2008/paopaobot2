# Workspace Memory V2

## 1. 这次要解决什么问题

当前 `paopaobot2` 的 workspace memory 设计更偏 runtime 抽象层：

- taxonomy 是 `fact | feedback | reference | strategy`
- `MEMORY.md` 同时承担索引和派生摘要职责
- extraction / consolidation prompt 偏薄，很多规则依赖 runtime 代码补齐

这和参考实现 Claude Code 的长期记忆机制有明显偏差。CC 的核心不是“模型给 proposals，runtime 再落盘”，而是：

1. 用 prompt 明确规定什么值得记、怎么记、什么绝对不能记
2. 用 `MEMORY.md + topic files` 的文件系统表达长期记忆
3. 把 `MEMORY.md` 保持为薄索引，把正文放在 topic file
4. 用 extraction 与 dream 两条路径持续维护该目录

`workspace memory v2` 的目标，就是先把这套规范作为项目内的 source of truth 立起来，为后续 Phase 2+ 的运行时改造提供统一边界。

## 2. 设计目标

Phase 1 只立规范，不改主链行为。需要明确的内容有：

1. workspace memory 的目标 taxonomy
2. extraction subagent 的目标 prompt 结构
3. dream / consolidation 的目标 prompt 结构
4. recall 时该如何信任、忽略、验证 memory
5. `MEMORY.md` 与 topic file 的目标数据约束

## 3. 目标 taxonomy

workspace memory v2 采用与 CC workspace auto-memory 对齐的四类：

- `user`
- `feedback`
- `project`
- `reference`

这和现有 `fact | feedback | reference | strategy` 的区别在于：

- 不再用抽象的“事实/策略”切分，而是直接围绕用户画像、工作反馈、项目上下文、外部入口这四类高价值 durable knowledge 建模
- `project` 负责承载“不是代码里直接能看出来，但未来对决策仍然重要”的上下文
- `user` 允许显式保存用户背景和协作偏好，这一点是当前 workspace memory 缺失的

## 4. 目标数据形态

workspace memory v2 的长期目标是：

- `MEMORY.md` 只做 index，不直接承载正文
- 每条 durable memory 独立存放在一个 topic file 中
- 每个 topic file 都带 frontmatter：
  - `title`
  - `description`
  - `type`
  - `updatedAt`

`MEMORY.md` 的目标格式：

```md
- [Title](file.md) - one-line hook
```

原则：

- 每行约 150 字符以内
- 不把详细内容堆进 `MEMORY.md`
- stale / wrong / superseded 的 pointer 要及时删掉

## 5. Extraction Prompt 目标

workspace extraction 的目标行为对齐 CC：

1. extraction agent 只看最近一段消息
2. 不去读代码库、查 git 或重新验证对话内容
3. 先检查已有 memory，再决定 update 还是 create
4. 显式 remember / forget 指令立即生效
5. 强约束“什么不能保存”
6. topic file 与 `MEMORY.md` 的写法在 prompt 中明确写死

因此 Phase 1 新增的目标 prompt 必须直接包含：

- opener
- available tools
- limited turn budget
- only use the last N messages
- remember / forget rules
- types of memory
- what not to save
- how to save memories

## 6. Dream Prompt 目标

workspace dream / consolidation 的目标行为也对齐 CC：

1. 先读 memory directory 和 `MEMORY.md`
2. 再看现有 topic files 是否 stale / contradictory / duplicated
3. 必要时窄范围搜索 transcript 作为证据
4. 直接 rewrite / merge / delete memory files
5. 最后回写瘦身后的 `MEMORY.md`

这和当前“模型输出 JSON proposals，runtime 再 apply”的方案不同。Phase 1 不切行为，但 dream prompt 草案必须先确定下来。

## 7. Recall 规则

workspace memory v2 明确要求主 agent 在 recall 时遵守以下规则：

1. memory 是 durable context，不是当前事实的保证
2. 用户明确要求 recall / remember / check memory 时，必须 consult memory
3. 用户明确要求 ignore memory 时，必须把 memory 当空处理
4. 如果 memory 提到具体文件、函数、flag、当前项目状态，推荐前先验证
5. 如果 memory 与当前观察冲突，以当前证据为准，并推动修正 stale memory

## 8. Phase 1 交付物

Phase 1 的代码交付物应当只有两类：

1. 新的 source-of-truth prompt / rule 模块
2. 设计文档与测试

Phase 1 不做：

- 替换现有 extraction pipeline
- 替换现有 manifest 生成逻辑
- 替换现有 consolidation pipeline
- 批量迁移旧 memory 数据

这些属于后续阶段。

## 9. Phase 6 Migration Strategy

workspace memory v2 上线后，旧的 project memory 需要一次幂等迁移，避免旧 taxonomy 与新 prompt 长期冲突。

迁移目标：

1. 旧 `fact` project topics 统一提升为 `project`
2. 旧 `strategy` project topics 按启发式提升为 `feedback` 或 `project`
3. 旧 `MEMORY.md` 统一重建为 thin index
4. 在 workspace memory 目录里写入 schema marker，避免重复迁移

当前约定：

- schema marker 文件：`.memory-schema.json`
- 当前 project memory schema version：`2`
- 迁移触发时机：workspace 打开时
- 迁移要求：幂等、可重复执行、不依赖用户手动操作
