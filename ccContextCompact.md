Claude Code 不是单一“summary 压缩”，而是一个分层上下文管理栈。主循环顺序在 query.ts 很清楚：

先从最近一次 compact_boundary 之后切片，只给模型看边界后的历史，见 messages.ts。
再做 applyToolResultBudget，对单条/聚合 tool result 先做预算裁剪，入口在 query.ts。
可选 snipCompactIfNeeded，见 query.ts。
然后做 microcompact，见 query.ts。
再做 context collapse 视图投影，见 query.ts。
最后才是 autocompact，见 query.ts。
也就是说，它的第一原则不是“上下文满了就整体总结”，而是按破坏性从低到高逐层回收：
tool result 裁剪 -> microcompact -> collapse -> compact。

各层机制
microcompact 的目标是优先清掉旧的 tool result，而不是总结整段对话。可压缩工具集合定义在 microCompact.ts。它有两条路：

时间驱动 microcompact：如果离上次 assistant 回复太久，认为 prompt cache 冷了，就直接把旧 tool result 内容改成 [Old tool result content cleared]，保留最近 N 个，逻辑在 microCompact.ts 和 microCompact.ts。
cached microcompact：如果 cache-editing 可用，就不改本地消息内容，而是生成 cache_edits 给 API 层删旧 tool result，逻辑在 microCompact.ts。这解释了为什么它能“压上下文但不打断缓存命中”。
autocompact 才是经典 summary compaction。阈值在 autoCompact.ts 和 autoCompact.ts：

先拿 effective context window = model context window - summary 输出预留
summary 输出预留上限是 20k tokens，见 autoCompact.ts
autocompact 触发线是 effectiveWindow - 13k
手动 /compact 保留 3k buffer，见 autoCompact.ts
autocompact 触发后不是立刻走 LLM summary，而是先试 session memory compaction，见 autoCompact.ts。
这层直接拿 Session Memory 文件当 summary 来源，再保留一段最近消息尾巴。默认保留策略在 sessionMemoryCompact.ts：

至少 10k tokens
至少 5 条有文本块的消息
最多 40k tokens
而且它会回溯调整切点，避免把 tool_use/tool_result 对和 thinking 同 message.id 流拆开，见 sessionMemoryCompact.ts 和 sessionMemoryCompact.ts。
如果 session memory 不可用，才走传统 compactConversation()，见 compact.ts。它的做法是：

调一个专门的 compact summarizer prompt，见 prompt.ts
summarizer 被强制“只输出文本，不许用工具”
生成 compact_boundary
生成一条“这是之前会话 summary”的 user summary message
再注回必要附件：最近文件、plan、skills、异步 agent 状态等，入口见 compact.ts、compact.ts、compact.ts
它不是简单“删旧消息”，而是重建一个新的 post-compact 工作集。这个新数组顺序固定为 boundary -> summary -> kept messages -> attachments -> hookResults，见 compact.ts。

Context Collapse
这一层最像 Claude Code 的“高级形态”，但实现文件缺失。能确定的事实有：

它是读时投影，不直接改 REPL 历史，见 query.ts 到 query.ts。
/context 统计时会先 projectView()，说明模型看到的是 collapse 后视图，不是原始 transcript，见 context.tsx 和 context-noninteractive.ts。
它有“已提交 collapsed spans”和“staged spans”两种状态，UI 直接显示 collapsedSpans / stagedSpans / totalSpawns / totalErrors，见 ContextVisualization.tsx 和 TokenWarning.tsx。
它会把 commit log 和 staged snapshot 持久化到 transcript，类型在 logs.ts 和 logs.ts。
恢复时会在第一轮 query 前 restoreFromEntries()，见 sessionRestore.ts。
transcript 中真正写入的是 marble-origami-commit / marble-origami-snapshot，见 sessionStorage.ts 和 sessionStorage.ts。
从这些信息可以较高置信度推断：

collapse 不是用一条 summary message 替换历史，而是维护一份独立 collapse store
REPL 仍保留原始消息
API 视图通过 projectView() 按 commit log 把若干 span 替换成 <collapsed id="...">...</collapsed> 占位摘要
溢出时先 recoverFromOverflow() 把 staged collapse 强制提交，再重试；如果还不行，才退到 reactive compact，见 query.ts 和 query.ts
触发策略
源码注释明确写了：当 context collapse 开启时，它接管上下文管理，autocompact 会被 suppress，原因是 collapse 的阈值梯度是“90% 开始 commit，95% blocking spawn”，而 autocompact 大约落在 93% 左右，会抢跑并把更细粒度上下文直接压成一个 summary，见 autoCompact.ts。

一句话总结
Claude Code 的上下文压缩机制本质上是四层递进：

最轻的是 tool result 预算裁剪和 microcompact
中间是 context collapse，把“模型视图”和“REPL 历史”解耦
更重的是 session memory compact，用长期记忆文件替代旧历史
最重的是 full compact，用专门 summarizer 重建一个新的工作上下文
如果你接下来要把这套设计迁到 paopaobot2，我建议优先复刻顺序是：

compact_boundary + 最近窗口切片
microcompact old tool results
session memory compact
context collapse
原因很简单：前 3 个是闭环清晰、实现成本低；第 4 个最强，但它本质上需要独立的 collapse store、投影视图和恢复协议。

### 可供参考的 Claude Code 源码位置：
    macOs: `/Users/wanghaipeng/github_projects/claude_code_whp/src`
    windows: `D:\githubProjects\claude-code-sourcemap\restored-src\src`