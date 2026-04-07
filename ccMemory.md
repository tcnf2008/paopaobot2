cc 的记忆机制调研结果如下，只读未改文件。

核心结论
cc 明确区分了两类主要记忆：

短期/会话记忆：SessionMemory
用当前 session 的摘要文件保存对话进展，主要服务于 compaction 后的上下文连续性。
长期/跨会话记忆：memdir / auto memory / agent memory / team memory
用 markdown 文件目录保存跨 session 可复用信息，并通过系统提示、相关记忆检索、后台抽取和定期 consolidation 更新。
短期记忆：SessionMemory
关键文件：

/Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/sessionMemory.ts:1
/Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/sessionMemoryUtils.ts:12
/Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/prompts.ts:11
/Users/wanghaipeng/github_projects/claude_code_whp/src/services/compact/sessionMemoryCompact.ts:1
/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/permissions/filesystem.ts:257
实现方式：

存储位置是 {projectDir}/{sessionId}/session-memory/summary.md，由 getSessionMemoryDir() / getSessionMemoryPath() 定义，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/permissions/filesystem.ts:257。
sessionMemory.ts 注册 post-sampling hook，只在 querySource === 'repl_main_thread' 的主线程运行，且受 tengu_session_memory gate 与 auto-compact 开关约束，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/sessionMemory.ts:272 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/sessionMemory.ts:357。
触发阈值默认是初始化 10000 tokens、后续增长 5000 tokens、至少 3 个 tool call，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/sessionMemoryUtils.ts:31。
更新方式是 forked subagent：先创建/读取 summary.md，构造更新 prompt，再只允许 Edit 这个 summary 文件，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/sessionMemory.ts:183、/Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/sessionMemory.ts:318、/Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/sessionMemory.ts:460。
摘要模板固定成几个 section，如 Current State、Task specification、Files and Functions、Errors & Corrections、Worklog 等，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/SessionMemory/prompts.ts:11。
compaction 时优先尝试把 summary.md 作为 compact summary，保留未被摘要覆盖的尾部消息；若没有内容或还是模板则回退传统 compact，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/compact/sessionMemoryCompact.ts:403 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/compact/sessionMemoryCompact.ts:514。
autocompact 路径会先尝试 session-memory compaction，成功后重置 summarized cursor，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/compact/autoCompact.ts:287。
手动 /compact 无自定义指令时也先尝试 session-memory compaction，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/commands/compact/compact.ts:55。
长期记忆：auto memory / memdir
关键文件：

/Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/paths.ts:21
/Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memdir.ts:34
/Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memoryTypes.ts:14
/Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memoryScan.ts:24
/Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/findRelevantMemories.ts:26
/Users/wanghaipeng/github_projects/claude_code_whp/src/services/extractMemories/extractMemories.ts:1
/Users/wanghaipeng/github_projects/claude_code_whp/src/utils/attachments.ts:2196
实现方式：

auto memory 默认开启，可被 CLAUDE_CODE_DISABLE_AUTO_MEMORY、CLAUDE_CODE_SIMPLE、remote storage、settings 禁用，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/paths.ts:21。
存储默认是 <memoryBase>/projects/<sanitized-git-root>/memory/，entrypoint 是 MEMORY.md，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/paths.ts:80、/Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/paths.ts:207、/Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/paths.ts:253。
数据结构是文件系统 markdown：MEMORY.md 是索引，不直接承载详细记忆；topic 文件带 frontmatter，包含 name、description、type，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memdir.ts:219 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memoryTypes.ts:261。
记忆类型固定为 user、feedback、project、reference，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memoryTypes.ts:14。
系统提示中注入 memory 机制说明，loadMemoryPrompt() 被 getSystemPrompt() 作为 dynamic section 加载，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/constants/prompts.ts:491 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memdir.ts:419。
MEMORY.md 会作为类似 CLAUDE.md 的 memory file 读取进上下文，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/claudemd.ts:979。
MEMORY.md 只取前 200 行且约 25KB，防止索引膨胀，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memdir.ts:34 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memdir.ts:57。
当 feature tengu_moth_copse 开启时，MEMORY.md/TeamMem 可不直接注入系统 prompt，改由相关记忆 prefetch 附件注入，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/claudemd.ts:1136。
长期记忆的读取/注入

findRelevantMemories() 扫描 memory dir 中 topic .md 文件的 frontmatter，让 Sonnet 从 manifest 中最多选 5 个相关文件，排除 MEMORY.md，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/findRelevantMemories.ts:26。
startRelevantMemoryPrefetch() 每个用户 turn 启动一次异步 prefetch，不阻塞主模型；用最后一个真实 user message 作为 query，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/attachments.ts:2334 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts:297。
query loop 在 post-tool 阶段如果 prefetch 已完成，就把 relevant_memories attachment yield 到上下文，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/query.ts:1592。
注入前用 readFileState 去重，避免模型已经 Read/Write/Edit 的记忆再次注入，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/attachments.ts:2506。
读取相关 memory 文件时有行数/字节截断，并提示可用 Read 工具查看完整文件，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/attachments.ts:2268。
长期记忆的写入/更新

主 agent 的 system prompt 直接教模型何时写 memory、如何写 MEMORY.md index 和 topic files，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/memdir/memdir.ts:199。
如果主 agent 没写，后台 extractMemories 在 query loop 完整停止后 fire-and-forget 运行 forked subagent，把新信号写入 auto-memory 目录，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/extractMemories/extractMemories.ts:1 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/extractMemories/extractMemories.ts:527。
extractMemories 自带互斥：如果检测到主 agent 已经写了 auto-memory path，就跳过该区间，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/extractMemories/extractMemories.ts:112 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/extractMemories/extractMemories.ts:345。
后台抽取工具权限被限制：Read/Grep/Glob、只读 Bash、以及 memory dir 内 Edit/Write，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/extractMemories/extractMemories.ts:166。
抽取 prompt 会预注入 memory manifest，避免 subagent 先花一轮 ls，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/extractMemories/extractMemories.ts:395 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/extractMemories/prompts.ts:29。
长期记忆的 consolidation：autoDream

autoDream 是更长期的整理机制：按时间和 session 数门槛触发 forked subagent，对 memory files 和 transcript 做反思整理，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/autoDream/autoDream.ts:1。
默认阈值是 24 小时、5 个 session，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/autoDream/autoDream.ts:63。
prompt 明确要求整理 topic files、更新 MEMORY.md、移除 stale/wrong/superseded 内容，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/autoDream/consolidationPrompt.ts:15。
它同样使用 createAutoMemCanUseTool() 限制工具权限，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/services/autoDream/autoDream.ts:224。
Agent 私有记忆

agent memory 存储按 agent type 和 scope 分目录：user、project、local，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/agentMemory.ts:12 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/agentMemory.ts:47。
路径分别是 <memoryBase>/agent-memory/<agentType>/、<cwd>/.claude/agent-memory/<agentType>/、<cwd>/.claude/agent-memory-local/<agentType>/ 或 remote mount，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/agentMemory.ts:29 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/agentMemory.ts:52。
loadAgentMemoryPrompt() 直接复用 buildMemoryPrompt()，会把该 agent 的 MEMORY.md 内容和记忆写入规则加到 agent system prompt，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/agentMemory.ts:138。
agent 配置里如果有 memory，加载 agent 时自动补 Write/Edit/Read 工具，并拼接 memory prompt，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/loadAgentsDir.ts:455 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/tools/AgentTool/loadAgentsDir.ts:727。
权限模型

session memory 只开放当前 session memory 目录读取，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/permissions/filesystem.ts:1619。
agent memory 允许读写，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/permissions/filesystem.ts:1553 和 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/permissions/filesystem.ts:1703。
auto memory 默认路径写入有 pre-safety carve-out，但 CLAUDE_COWORK_MEMORY_PATH_OVERRIDE 场景不自动放行写入，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/permissions/filesystem.ts:1565。
auto memory 读取放行，见 /Users/wanghaipeng/github_projects/claude_code_whp/src/utils/permissions/filesystem.ts:1715。
和 paopaobot2 可对比的设计点

cc 没用向量库做长期记忆，而是用 human-readable markdown + frontmatter + LLM selector 召回；优点是可审计、可手动编辑、权限边界清楚。
短期记忆不是“直接无限拼历史”，而是后台维护 session summary，并在 compaction 中替代昂贵的总结调用。
长期记忆写入有双路径：主 agent 被提示主动写，后台 extract subagent 兜底；并通过检测主 agent 已写来避免重复。
召回是异步 prefetch，不阻塞主 turn；如果没及时完成就跳过，下一轮再试。
长期记忆有 taxonomy 和 anti-save rules，明确排除代码结构、git history、临时任务状态，避免把可推导信息和短期任务污染进长期记忆。
agent memory 与 auto memory 分层：auto memory 面向项目/用户跨会话，agent memory 面向特定 agent 类型自我改进。