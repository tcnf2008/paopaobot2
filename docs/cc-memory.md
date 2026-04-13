总览

CC 不是“一个 memory 模块”，而是三层机制叠加：

长期记忆：文件式 memory directory，核心是 MEMORY.md + topic files
会话记忆：SessionMemory，给长会话压缩/续写用
归并整理：autoDream，周期性清洗、合并、修正长期记忆
第一性原理上，它把“记忆”当成一种受 prompt 约束、由工具实际落盘的文件系统，而不是数据库字段。

1. Prompt 是怎么注入记忆的

主系统 prompt 的入口在 src/constants/prompts.ts (line 444)。标准路径里，getSystemPrompt() 会把 loadMemoryPrompt() 作为 memory section 注入；proactive 路径也会直接注入它，见 prompts.ts (line 466) 和 prompts.ts (line 491)。

真正的 memory prompt builder 在 src/memdir/memdir.ts (line 199)。这里定义了核心规则：

memory 是持久化、文件式的
有明确的 memory taxonomy
MEMORY.md 只是索引，不是正文
默认保存是“两步走”：
写 topic file
在 MEMORY.md 加一行 pointer
这套规则在 buildMemoryLines() (line 199) 里，尤其是 memdir.ts (line 219) 到 memdir.ts (line 234)。

loadMemoryPrompt() 负责分发具体模式，见 memdir.ts (line 419)：

普通模式：注入 auto memory 指令
KAIROS 模式：切到 daily log，新增记忆写入当天日志，不直接维护 MEMORY.md
TEAMMEM 模式：可拼 private/team 双目录 memory prompt
2. 长期记忆的数据形态

核心目录解析在 src/memdir/paths.ts (line 30)。

关键点：

auto memory 默认开启，除非 env / settings 禁用，见 paths.ts (line 30)
默认路径是 ~/.claude/projects/<sanitized-git-root>/memory/，见 paths.ts (line 223)
MEMORY.md 是固定入口文件，topic file 才是实际 memory 内容，见 memdir.ts (line 34) 和 memdir.ts (line 227)
另外，MEMORY.md 有严格截断规则：最多 200 行、约 25KB，超了会 warning，见 memdir.ts (line 35) 和 memdir.ts (line 57)。

3. 记忆怎么写入：主 agent + 后台提取 双轨

CC 不是只靠主 agent 自觉写 memory。它是双轨：

主 agent 在系统 prompt 里已经拿到“怎么写 memory”的规则，所以它可以直接写
如果主 agent 没写，query loop 结束后，后台 extractMemories fork 一个子 agent 去补提取
后台提取逻辑在 src/services/extractMemories/extractMemories.ts (line 1)。

关键机制：

触发时机：每个完整 query loop 结束后运行一次，见 extractMemories.ts (line 5)
如果主对话已经直接写过 memory 路径，则后台提取跳过，避免重复，见 extractMemories.ts (line 112) 和 extractMemories.ts (line 345)
提取子 agent 的工具权限被严格收窄：只能读、只读 bash、以及在 memory dir 内 Edit/Write，见 extractMemories.ts (line 166)
真正跑 forked agent 的位置在 extractMemories.ts (line 415)
对应的提取 prompt 在 src/services/extractMemories/prompts.ts (line 1)。这里要求很明确：

只看最近这批消息
不准再去 grep 代码 / 查 git 验证
优先更新已有 memory，避免重复
默认还是“两步写法”：topic file + MEMORY.md pointer
见 prompts.ts (line 35) 到 prompts.ts (line 93)。

4. 记忆怎么召回进对话

CC 的召回不是简单把所有 memory 全塞 prompt。

有两路：

MEMORY.md 作为索引，常驻在 memory prompt / system context 里
相关 topic file 按 query 动态挑选，再作为 attachment 注入
相关记忆挑选器在 src/memdir/findRelevantMemories.ts (line 18)。它会：

扫 topic file header
用一个 side-query 小模型挑出最多 5 个最相关 memory
排除已经 surfacing 过的内容
调用链在 src/utils/attachments.ts (line 2196)。重点是：

getRelevantMemoryAttachments() 根据当前输入选相关 memory 文件，见 attachments.ts (line 2196)
readMemoriesForSurfacing() 会按行数/字节限制截断注入，见 attachments.ts (line 2279)
startRelevantMemoryPrefetch() 是异步预取，不阻塞当前 turn，见 attachments.ts (line 2361)
这也是为什么它能把 MEMORY.md 做得很薄，把正文留在 topic files。

5. SessionMemory：不是长期记忆，是会话摘要

SessionMemory 在 src/services/SessionMemory/sessionMemory.ts (line 1)。它解决的是“单次长会话上下文太长，compact 后如何续写”。

几个关键点：

只在主 REPL thread 上跑，见 sessionMemory.ts (line 272)
到达阈值后自动触发：默认 10000 token 初始化、之后每增长 5000 token 且至少 3 次 tool calls 更新一次，见 sessionMemoryUtils.ts (line 31)
写入目标是单个 notes 文件，不是 memory dir；而且子 agent 只允许对这一个文件做 Edit，见 sessionMemory.ts (line 460)
update prompt 强制保留固定 markdown 结构，只能改 section 内容，见 src/services/SessionMemory/prompts.ts (line 43)
它的默认模板包含 Current State、Task specification、Errors & Corrections、Worklog 等 section，见 prompts.ts (line 11)。

这套 session notes 还会被 compact 逻辑复用。sessionMemoryCompact 会等待 session memory 提取完成，再把它作为 compact 后保留摘要的一部分，见 src/services/compact/sessionMemoryCompact.ts (line 26)。

6. autoDream：周期性归并、清洗、纠偏

长期记忆不是只增不减。CC 还有后台 autoDream 负责 consolidation，见 src/services/autoDream/autoDream.ts (line 1)。

默认门槛：

距上次至少 24 小时
至少积累 5 个 session
见 autoDream.ts (line 63)。

归并 prompt 在 src/services/autoDream/consolidationPrompt.ts (line 10)，分四阶段：

Orient：读 memory dir / MEMORY.md / topic files / logs
Gather：优先看 daily logs，再必要时 grep transcript
Consolidate：更新 topic files、把相对日期改成绝对日期、删除被证伪信息
Prune and index：瘦身 MEMORY.md，删 stale pointer，解冲突
这一步本质上是“memory 垃圾回收 + 结构化重写”。

7. Agent memory：每个 agent 还能有自己的持久记忆

除了主 auto memory，agent 体系还有独立 memory scope，定义在 src/tools/AgentTool/agentMemory.ts (line 12)：

user
project
local
loadAgentMemoryPrompt() 会为 agent 单独构造一份 persistent memory prompt，并把当前 MEMORY.md 内容直接拼进去，见 agentMemory.ts (line 138)。

agent 定义如果声明了 memory，加载时会：

自动把 memory prompt 追加到该 agent 的 system prompt
自动补齐 Read/Edit/Write tools
见 src/tools/AgentTool/loadAgentsDir.ts (line 481)、loadAgentsDir.ts (line 662)、loadAgentsDir.ts (line 726)。

结论

如果压缩成一句话，CC 的设计是：

用 prompt 定义“什么值得记、怎么记”
用文件系统承载长期记忆
用主 agent 直写 + 后台 extraction 补写保证覆盖率
用 MEMORY.md 做薄索引、topic files 存正文
用 relevance surfacing 做按需召回
用 SessionMemory 解决单会话连续性
用 autoDream 解决长期记忆漂移和膨胀
这套机制比你当前 paopaobot2 的“整篇 core memory 重写”更接近“append/update constrained files”，边界也更硬。