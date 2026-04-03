# 泡泡Bot Artifact 与 Tool Result Persistence 机制 v0.1

## 1. 文档目标

本文档定义 `paopaobot` 的 Artifact 与 Tool Result Persistence 机制 v0.1，用于约束：

- 哪些工具的大结果必须落盘
- preview 大小
- 文件命名规则
- `tool_invocations -> artifacts` 的写入顺序
- `~/.paopao/` 的清理和保留策略

本文档是以下文档的具体化补充：

- [系统架构文档 v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/system-architecture-v0.1.md)
- [领域模型与 SQLite Schema v0.1](/Users/wanghaipeng/github_projects/paopaobot2/docs/domain-model-and-sqlite-schema-v0.1.md)

## 2. 设计目标

该机制要解决的核心问题不是“怎么存文件”，而是“如何防止大结果污染上下文，同时又不丢失完整执行事实”。

因此必须同时满足：

1. 模型上下文只看到必要摘要和 preview
2. 完整结果可追溯、可查看、可重新分析
3. 数据库存轻量元数据，不充当大对象仓库
4. 桌面端可直接打开对应产物
5. Runtime 崩溃或恢复后，结果仍可引用
6. Artifact 与 tool result 的写入必须由 harness 统一裁决，成为可恢复的执行证据
7. 大结果落盘后，assistant/tool transcript 仍必须保留最小可恢复引用，不能只剩 summary

## 3. 核心原则

### 3.1 文件系统是大对象仓库

`paopaobot` 中所有大结果都应优先落到 `~/.paopao/` 下的持久化文件。

数据库只保存：

- Artifact 元数据
- 文件引用
- preview
- 统计信息
- 关联关系

### 3.2 Tool Result 与 Artifact 分离

不是所有工具结果都必须成为 Artifact。

约束如下：

- 小结果：直接保存在 `tool_invocations.output_json`
- 大结果：完整内容落盘，并创建 `artifacts` 记录
- `tool_invocations.output_json` 只保留缩略结果

补充边界：

- Tool 本身只返回结果，不直接决定是否升级为 Artifact
- 是否落盘、如何分类、何时暴露给 UI，由 harness 的 `Commit Pipeline` 统一决定
- transcript 中应保留 `artifact_id`、`storage_uri`、preview 或等价引用，作为后续恢复与再分析入口

### 3.3 Read 工具特殊处理

`Read` 工具不使用“整结果持久化替换”机制。

原因：

- `Read` 的正确用法是分段读取
- 如果把 `Read` 的结果再次落盘，会形成“读文件 -> 生成结果文件 -> 再读结果文件”的循环
- 对源码、日志、配置文件等文本，应该依靠 `offset/limit` 或搜索工具，而不是依赖通用大结果持久化

结论：

- `Read` 超限时应报错并引导分段读取
- 不自动把 `Read` 大文本转存为 persistence artifact

## 4. 目录约定

所有文件均位于 `~/.paopao/` 根目录下。

### 4.1 目录用途

```text
~/.paopao/
  app.db
  artifacts/
    tasks/
      {task_id}/
        {artifact files}
  tool-results/
    {tool result files}
  sessions/
  memory/
  logs/
  tmp/
```

### 4.2 目录职责

- `artifacts/`
  - 面向业务语义的持久化产物
  - 如 diff、截图、报告、网页提取结果、导出文件

- `tool-results/`
  - 面向 Runtime 内部的大结果落盘目录
  - 如 Bash 超长输出、WebFetch 正文、Grep 大结果

### 4.3 目录边界

- `artifacts/` 是产品层对象，对 UI 可见
- `tool-results/` 是执行层对象，可由 UI 透传查看，但不一定默认展示
- 如果某个大结果对用户明确有价值，应额外创建业务 Artifact，而不只保留在 `tool-results/`

## 5. 哪些工具的大结果必须落盘

以下规则中的“必须落盘”，指的是当结果超过阈值时，完整结果必须写入文件，并在数据库中建立 Artifact 引用。

### 5.1 必须启用大结果落盘的工具

1. `Bash`
- 长日志
- 测试输出
- 构建输出
- 命令执行回显

2. `WebFetch`
- 网页正文
- 抓取后的原始文本

3. `WebSearch`
- 搜索结果很多时的结构化结果集合

4. `Grep`
- 命中结果过多时

5. `Glob`
- 匹配结果过多时

6. `BrowserExtract`（第二版 MVP）
- 页面文本提取
- DOM 提取
- 表格/列表抓取结果

7. `TaskOutput`
- 子任务返回内容过大时

8. `Agent`
- 子 Agent 总结超长时

9. 未来的连接器工具
- 邮件批量抓取
- Notion 文档导出
- GitHub issue/PR 批量拉取
- 飞书消息批量同步

### 5.2 不使用通用大结果落盘机制的工具

1. `Read`
- 走分段读取，不走自动持久化

2. `Write`
- 输出通常较小，且其价值在写入目标文件本身

3. `Edit`
- 输出通常是 patch/summary，可直接存小结果

4. `BrowserScreenshot`（第二版 MVP）
- 直接产出 Artifact 文件，不经过文本 preview 持久化流程

5. 图片、二进制、下载文件类工具
- 直接作为 Artifact 文件处理

## 6. 阈值与 preview 规则

### 6.1 单工具结果落盘阈值

v0.1 固定如下：

- 文本结果大于 `32 KB` 时，触发大结果落盘

这里的 `32 KB` 指 UTF-8 编码后的字节数。

理由：

- 比 Claude Code 默认的 50k chars 更保守
- 更适合桌面 Agent 的长任务和多工具场景
- 能更早避免上下文膨胀

### 6.2 单消息聚合预算

v0.1 固定如下：

- 单条消息中的全部 tool results 总量大于 `96 KB` 时
- 需要从大到小优先落盘，直到消息内可见总量低于预算

这条规则用于处理并行工具调用。

### 6.3 preview 大小

v0.1 固定如下：

- preview 最大为 `4096 bytes`

preview 规则：

- 优先按换行边界截断
- 如果 4096 bytes 内没有合适换行，则按字节上限截断
- preview 不追加全文，只显示开头片段

### 6.4 preview 必须包含的元数据

preview 或缩略结果必须包含：

- `persisted: true`
- `artifact_id`
- `storage_uri`
- `original_size_bytes`
- `preview_size_bytes`
- `content_type`

对于文本类结果，还应包含：

- `truncated: true`

## 7. Artifact 分类规则

### 7.1 Artifact kind 枚举

v0.1 使用以下分类：

- `log`
- `report`
- `web_extract`
- `diff`
- `file`
- `screenshot`
- `transcript`
- `tool_result`

### 7.2 大结果默认 kind

工具超长结果默认创建：

- `kind = tool_result`

如果该结果同时具备更强业务语义，可升级分类：

- Bash 测试日志：`log`
- 网页正文提取：`web_extract`
- 子 Agent 最终报告：`report`
- 生成 patch：`diff`

### 7.3 v0.1 UI 默认曝光规则

为避免全局 `Artifacts` 视图被执行噪音淹没，v0.1 固定采用以下默认曝光规则：

- `diff` / `file` / `report` 作为结果产物，默认在全局 `Artifacts` 列表展示
- `log` / `tool_result` / `transcript` 作为执行产物，默认下沉到“执行产物”筛选
- 所有 Artifact 仍可在所属 `Task Detail` 中完整访问
- 第二版 MVP 的 `screenshot` / `web_extract` 默认也应归入结果产物

## 8. 文件命名规则

### 8.1 命名原则

命名必须满足：

- 唯一
- 稳定
- 可追踪到任务和调用来源
- 不依赖用户输入原文
- 不暴露过长或不安全文件名

### 8.2 tool-results 命名

`~/.paopao/tool-results/` 下的文件命名规则固定为：

```text
{tool_use_id}.{ext}
```

示例：

```text
toolu_01ABCDEF1234567890.txt
toolu_01ABCDEF1234567890.json
```

扩展名规则：

- 纯文本：`.txt`
- JSON 结构化结果：`.json`
- HTML 原文：`.html`
- Markdown：`.md`

### 8.3 artifacts 命名

`~/.paopao/artifacts/tasks/{task_id}/` 下的文件命名规则固定为：

```text
{artifact_id}-{kind}.{ext}
```

示例：

```text
art_01HXYZ-log.txt
art_01HXYZ-web_extract.json
art_01HXYZ-screenshot.png
art_01HXYZ-diff.patch
```

### 8.4 artifact_id 与文件名关系

数据库中的 `artifact_id` 是主标识，文件名只是便于人类查看。

系统逻辑应始终以：

- `artifact_id`
- `storage_uri`

作为真实引用，不依赖用户可读文件名。

## 9. tool_invocations -> artifacts 的写入顺序

### 9.1 总原则

必须先确保文件落盘成功，再把数据库状态标记为“已持久化完成”。

不能反过来。

并且：

- 工具执行证据、校验证据、最终结果产物可以共用同一套持久化机制
- 但其分类和曝光级别必须由 harness 统一控制

### 9.2 小结果写入顺序

对于不需要持久化的小结果：

1. Tool 执行完成
2. 生成轻量 `output_json`
3. 更新 `tool_invocations.status = succeeded`

### 9.3 大结果写入顺序

对于需要持久化的大结果，固定顺序如下：

1. 创建 `tool_invocations` 初始记录
- `status = running`

2. Tool 执行完成，拿到完整输出

3. 生成 preview 和基础元数据
- 计算 `original_size_bytes`
- 判断 `content_type`
- 生成 `preview`

4. 将完整结果写入目标文件
- 先写临时文件到 `~/.paopao/tmp/`
- 写入成功后原子移动到最终路径

5. 创建 `artifacts` 记录
- 写入 `kind`
- 写入 `storage_uri`
- 写入 `mime_type`
- 写入 `metadata_json`

6. 更新 `tool_invocations`
- `status = succeeded`
- `output_artifact_id = artifact_id`
- `output_json = preview + artifact reference`

7. 如有需要，再把该 Artifact 提升为任务级产物
- 让任务详情页可直接展示

8. 如该结果被 validation 或 summary 明确引用
- 在对应 `TaskStep.output_json` 中写入 Artifact 引用
- 让 harness 恢复时能重建关键执行证据

### 9.4 失败处理

如果在第 4 步文件落盘失败：

- 不创建 `artifacts`
- `tool_invocations.status = failed`
- `error_text` 记录落盘失败原因

如果文件落盘成功，但第 5 步数据库写入失败：

- 视为半成功状态
- Runtime 必须记录错误日志
- 该文件保留在磁盘上
- 后续可由恢复任务扫描 `~/.paopao/tmp/` 或未登记文件进行修复

### 9.5 推荐事务边界

建议实现时采用：

- 文件写入不放进 SQLite 事务
- 文件写入成功后，再用一次短事务写 `artifacts + tool_invocations`

理由：

- SQLite 事务不应该长时间包住磁盘写大文件
- 这样更容易恢复和重试

## 10. output_json 结构约定

### 10.1 小结果

```json
{
  "persisted": false,
  "content_type": "text",
  "data": "..."
}
```

### 10.2 大结果

```json
{
  "persisted": true,
  "artifact_id": "art_01HXYZ",
  "storage_uri": "~/.paopao/tool-results/toolu_01ABCDEF1234567890.txt",
  "content_type": "text/plain",
  "original_size_bytes": 182340,
  "preview_size_bytes": 4096,
  "truncated": true,
  "preview": "..."
}
```

## 11. 清理与保留策略

### 11.1 总原则

`~/.paopao/` 不是缓存目录，而是应用状态目录。

因此默认策略是：

- 重要文件保留
- 临时文件清理
- 由策略清理长期积累的非关键内容

### 11.2 永久保留

以下内容默认永久保留，除非用户显式清理：

- `app.db`
- `config/`
- `memory/`
- `artifacts/` 下已登记到数据库的文件
- `tool-results/` 下仍被数据库引用的文件

### 11.3 可策略清理

以下内容可按策略清理：

1. `sessions/`
- 默认保留 `30 天`

2. `logs/`
- 默认保留 `14 天`

3. `tool-results/`
- 如果某文件未被任何 `artifacts` 或 `tool_invocations` 引用
- 且创建时间超过 `7 天`
- 可清理

4. `tmp/`
- 启动时清理超过 `24 小时` 的残留

### 11.4 Artifact 清理原则

Artifact 文件默认不自动删。

只有在以下条件全部满足时，才允许清理：

- 数据库中不存在引用
- 不属于用户显式保留任务
- 超过保留期

### 11.5 孤儿文件修复

系统启动时应支持扫描：

- `~/.paopao/tool-results/`
- `~/.paopao/artifacts/`
- `~/.paopao/tmp/`

对以下情况进行处理：

1. 数据库有引用但文件不存在
- 标记 Artifact 损坏

2. 文件存在但数据库无引用
- 记为孤儿文件
- 按策略保留或清理

3. `tmp/` 中存在未完成文件
- 直接删除或移动到恢复队列

## 12. 实现建议

### 12.1 最小实现

v0.1 建议先实现：

1. 单工具结果阈值判断
2. 4KB preview 生成
3. 文件原子写入
4. `artifacts` 创建
5. `tool_invocations.output_artifact_id` 回填

### 12.2 第二阶段再做

以下能力可放到 v0.2：

- 单消息聚合预算精细化
- 大结果去重
- 内容哈希复用
- 孤儿文件自动修复
- Artifact 分级存储

## 13. 固定决策

本阶段固定以下决策：

1. 大结果正文不入数据库。
2. `~/.paopao/` 是唯一应用专有状态根目录。
3. `Read` 不参与通用大结果持久化机制。
4. 文本类大结果 preview 固定为 `4096 bytes`。
5. 大结果必须先成功落盘，再创建 Artifact 并更新 `tool_invocations`。
6. `tool-results/` 与 `artifacts/` 都属于持久化目录，不是临时缓存。
7. 全局 `Artifacts` 视图默认优先展示结果产物，而不是执行产物。

---

版本：v0.1  
状态：Draft  
适用阶段：MVP
