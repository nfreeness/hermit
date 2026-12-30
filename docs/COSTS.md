# 费用统计

费用页的数字由服务端算：`server/src/costs` 扫描本地 transcript，产出统一事件与事实，聚合器再做去重、计价和汇总，`/api/costs/summary` 把结果发给各端。Web 只负责筛选与渲染，不参与计算，所以两台设备看到的「今天」不会不同。

## 1. 数据流

```
来源适配器 (costs/sources/*)
  discover()  -> SourceDiscovery { files, complete }
  parseFile() -> SourceBatch              一个文件的全部事实
                     │
                     ▼
索引器 (costs/indexer.ts，独立 worker，唯一写连接)
  按 ino/ctime/size/mtime/parser_version 判断新增、追加、重写、删除
  共享解析池；写事实表、重算事件胜者、物化会话 rollup
                     │ SQLite (WAL)
                     ▼
只读查询 (costs/query-worker.ts，cost 车道 worker 内的只读连接)
  rollup 行 -> SessionAggregate -> summarizeAggregates
                     │
                     ▼
主线程摘要服务 (costs/index.ts)
  版本化 LRU 缓存 + 同 key 单飞 + 旧快照/冷启动骨架
                     │
                     ▼
协议 CostSummary (packages/protocol/src/costs.ts)
```

主线程只做版本化缓存、状态组装与协调：费用目录在启动路径异步创建（`ensureCostsDirAsync`），请求路径不打开 SQLite、不读盘或执行 `parseFile`；允许的同步调用边界、原因与归属由 `server/src/interactivity-boundary.test.ts` allowlist 与 [decisions/2026-12-26-server-interactivity-isolation.md](decisions/2026-12-26-server-interactivity-isolation.md) 维护。

核心只认 `costs/types.ts` 里的事件与事实，不知道任何 harness 的文件路径或行格式。Claude Code 的目录布局、`user`/`assistant`/`cost-state`/`custom-title`/`ai-title` 行、子代理文件，全部收在 `costs/sources/claude-code/`；Codex 的 `~/.codex/sessions` 与 `~/.codex/archived_sessions` 布局、`token_usage_record` / `token_count` 与 `turn_context` 行收在 `costs/sources/codex/`。换一个 harness 就是加一个适配器。

每个来源在适配器入口声明自己的读取契约，索引器据此决定如何增量：

- `schemaVersion`：适配器或投影变化时 +1，只让这个来源的既有文件重解析，不再用一个全局版本让所有历史失效。
- `reading`：`line` 表示文件只追加、可按字节续读；`whole` 表示文件会被重写，变化即整读。
- `capabilities`：`billing`（`reported` / `estimated` / `mixed`）、缓存类型、是否产出消息与子代理事实。核心据此报告来源能力，差异留在适配器里。
- `SourceFileRef.format`：`plain` / `zstd` / `gzip`，由发现阶段按扩展名填写，共享读取层再按魔数复核。

文件怎么读统一交给 `server/src/transcript`，与 harness 无关：扩展名和魔数识别格式，压缩流透明解压，按行交付，并负责完整行语义与断点。读取层放在 `costs` 之外，读模型的同步读取也走同一个解压入口。

### 来源维度

来源不单独算一套账：`(source, conversationId)` 从事件、事实到物化 rollup 都是会话主键，同一份账本里 Claude Code 与 Codex 只是行上的 `source` 不同。读侧把来源带到协议：

- `CostSessionSummary.source`：产生这个会话的运行时（`claude-code` / `codex` / 以后新增的适配器）。
- `CostSummary.sources`：当前查询结果按来源拆开的金额、token 与会话数；各行之和等于页面总计。
- `CostSummary.availableSources`：已索引数据里出现过的来源，不受 `source` 筛选影响；Web 只在它多于一个时显示「来源」筛选，筛选选项与会话行用来源自身的 logo 标识运行时，不再重复写来源名。

`GET /api/costs/summary` 的 `source` 参数只统计该来源：总计、天、项目、模型、工具、窗口与 `indexedFiles` 都跟着筛选，`availableSources` 不变。未知来源或重复参数返回 400 `costs_source_invalid`，不会当成「这个来源没有用量」；不传（或传空）表示全部。筛选后的项目、模型、会话行与总计仍互相自洽。

账本在 `$STATE_DIR/costs/ledger.sqlite`（默认 `~/.hermit-ai/costs/ledger.sqlite`）。它由应用状态目录派生，可随时重建；transcript 仍是唯一事实源，`~/.claude/projects` 只读。

### 持久账本与增量

- `files` 记录每个 transcript 的 `ino`、`ctime`、`size`、`mtime`、来源的 `schemaVersion`（写入 `parser_version`）与会话元数据；任一不同才重新解析该文件。同一文件里还保存字节检查点：`parsed_offset`（已消费到的字节）、`prefix_hash`（checkpoint 之前的稳定前缀摘要）、`event_count`（已写入的事件行数）与 `covered_events`（已确认落在 cost-state 内的事件数）。
- 文件变长、`ino` 与来源版本不变且是未压缩的 `line` 来源时，只解析 `parsed_offset` 之后的字节，行号从 `event_count` 继续，事实按追加写入而不删旧行。`prefix_hash` 对不上（前缀被改写）、文件短于 checkpoint 或 inode 变化时退回全文件重解析；没有换行结尾的半行只在已是完整 JSON 时消费，否则留给下一次读取；checkpoint 哈希按实际消费到的字节算，不把未消费的半行算进去。
- `prefix_hash` 是带版本标记的摘要：已消费前缀的头部 4 KiB 加紧邻 checkpoint 的尾部 4 KiB，不哈希整个前缀，但能同时发现文件被替换和断点附近被改写。续读前还要复核摘要，而不是只看长度。
- 压缩 transcript（`.jsonl.zst` / `.gz`）解压后无法按字节定位，变化即整读，`consumedBytes` 记为 0，下一次仍从头读；它不参与字节续读。续读一个未压缩文件时，适配器可以只读头部 64 KiB 与 checkpoint 前 1 MiB 的尾部来恢复会话元数据、当前模型、累计总量与断点前尚未配对的用量行，避免为了一次追加重扫整个前缀；中间窗口都不含模型时才退回整段前缀。
- `file_events` / `file_cost_states` 是该文件当前快照，全量重解析时先删后插；`event_winners` / `cost_state_winners` 保存全局去重后的胜者，胜者迁移时旧会话与新会话都会标脏。
- `session_day` / `session_day_model` / `session_day_tool` / `session_hour` / `session_events` 是物化 rollup，按 `(source, conversationId)` 重建；`dirty_sessions` 用「原因集合 + 版本」记录待重算，避免同一会话并发写入时丢通知。`session_events` 的覆盖索引 `(at_ms, source, conversation_id, cost_usd)` 同时包含会话与金额，最近窗口查询只扫索引，不按事件回表。
- `session_hour` 除金额外还存每小时的 input / output / cache read / cache write：只有单日周期在 `CostDayPoint.hourlyTokens` 里返回它，多日周期不带这 24 组桶，免得长周期响应被它撑大。它与日级 token 同一规则，cost-state 桶不计 token，只计金额。
- 写连接使用 256MB 页缓存、只读连接使用 16MB 页缓存，两者都启用 2GB mmap 与 WAL（自动 checkpoint 1000 页，journal 上限 64MB）。事件与胜者行按随机 B-tree 叶插入；账本工作集超过页缓存后，每次插入都要等叶页读取，mmap 让这些读走 OS 页缓存而不在 SQLite 里再拷一份。冷建库的墙钟主要由这部分随机写决定，解析由并行 worker 承担并与之重叠。
- 查询预算：`limit` 最大 500，按天聚合最多跨 7300 天，最近事件窗口最多 70 小时；`costQueryStats()` 记录查询次数、耗时与窗口扫描行数，接入 `/api/diagnostics/perf` 的 `costQueries` 与 perf 账本；`costSummaryCacheStats()` 的条目/字节/命中/淘汰/在途统计对应 `/api/diagnostics/perf` 的 `costSummaryCache`。
- 费用摘要查询在共享解析池的 `cost` 车道 worker 里以只读连接执行（`costs/query-worker.ts`），主线程不开 `DatabaseSync`、不读 SQLite。主线程用版本化 LRU 缓存保存最近结果（默认 128 条 / 32 MiB，超出按 LRU 淘汰）：缓存 key 含完整 query、`CostStatus.ledgerVersion`（`rollup_seq`）、价格指纹、配置提交版本、布局版本与 60 秒时间桶；数据、价格、配置、布局或时间桶任一变化都会换 key。同一完整 key 的非 force 并发请求共享一次 worker 查询；非 force 请求不等待查询，先返回同 query 的旧快照或冷启动骨架（`coverage.summaryPending = true`、`coverage.indexing = true`），查询完成后写入缓存供下一次请求读取。骨架的 `availableSources` 包含已注册来源、状态已报告的来源及本次请求筛选的合法来源，避免旧客户端误以为来源消失而清掉本地筛选记忆。`force: true` 先等待一次同步再执行并等待 worker 查询（5s 超时），成功刷新缓存；失败时若有旧快照则返回旧快照并标 `coverage.summaryError = true`，否则返回 503 `costs_summary_unavailable` 与 `Retry-After: 2`。非 force 查询失败会在 1 秒窗口内把同 key 的后续请求转到同样的旧快照+错误或 503，而不是热循环重查；失败记结构化日志 `cost_summary_query_failed`（不含查询结果与正文）。
- 价格覆盖 `pricing.json` 由 `$STATE_DIR` 上的非持久 `fs.watch`（100ms debounce）并在约 1 秒间隔的异步 mtime 轮询兜底检出变更（`fs.watch` 在高负载或网络盘上可能延迟或丢事件），在后台重载价格、推进价格指纹、更新 `pricingStale` 与通知状态；请求路径只读内存里的价格与指纹，不再同步 stat/read 价格文件。写价格、启动加载与索引器进程内的价格同步属于写路径；外部变更在下一次摘要查询换 key 后失效。
- 共享解析池按档位调度：费用摘要查询走 `cost` 车道前台（保留槽，不与后台扫描争用），文件解析走后台并受 `max(1, size-1)` 并发预算；池关闭或 worker 失败时解析/查询直接拒绝，不再回退主线程，解析失败由索引器记入 `sourceErrors`（`costs_source_parse_failed`）并在后续 watchdog 发现文件变化时重试，摘要查询失败按上面的旧快照/503 语义返回。
- 追加批次在满足条件时走快速 rollup：全部是未覆盖的新事件、没有新 cost-state、没有覆盖范围或会话元数据变化，且该会话没有待重算、价格与 rollup 版本都是当前值。此时只把新增事件并入涉及的日/模型/工具/小时行。任一条件不满足就退回整会话重建，包括：价格重算、pending dirty、重复 id、cost-state 到达；子代理事件落在父会话 cost-state 覆盖范围内；以及新事件所属模型在 cost-state 里是零成本或价表无法定价（全量会按成本状态清零或 blended 计价，快速路径不能只按价表算）。
- 价格指纹只包含价格规则本身（providers、extras、routes、overrides 与规则版本），不含 `fetchedAt` 或抓取 warning。指纹变化会把所有会话标脏并重算，旧数字在新价格算完前仍可读；重算目标写在 `pricing_target`，全部 rollup 完成后才写 `pricing_version`，所以重算中途重启会在下一次同步继续，而不是把旧价格当成已完成。
- 发现不完整时（目录读失败）不删除任何事实；完整发现时，除发现结果里标记为保留的会话外，把缺失文件当作删除处理。
- 文件监听可能丢事件（网络盘、编辑器保存、`fs.watch` 自身）。索引器每 30 秒做一次静默发现：只比较元数据，不改变对外状态；发现变化才进入正常同步。`HERMIT_COST_WATCHDOG_MS` 可缩短间隔，测试用。
- 索引器在 server 启动后等读模型的首次摘要与正文 pass 完成、并回收空闲解析 worker 后立即拉起（`scheduleCostsWarmStart(0)`；单独调用 `scheduleCostsWarmStart()` 默认延迟 5 秒，`HERMIT_COST_WARM_START_MS` 可调），不等费用页请求；transcript 变化也会在索引器未运行时把它拉起。这样两套解析池不会在启动时叠加峰值。启动后先跑一次发现，再按 mtime 从新到旧解析，最近的会话先出现在页面上；App 启动前积压的变更在后台消化，打开费用页只是读快照。
- 账本可以删除；下一次启动会全量重建。schema 版本变化时旧账本会备份后重建，因为账本只是缓存（当前 `SCHEMA_VERSION=5`，升级覆盖索引时备份旧库）；首次建库的 DDL 与 `PRAGMA user_version` 在同一个事务里，建到一半崩溃留下的「有表但没有版本」也会备份后重建，不会永远卡在 `table already exists`。首次建库耗时与历史语料大小成正比，期间接口返回 `coverage.indexing = true` 和阶段性数据，Web 会继续轮询。非 force 请求只读主线程缓存或返回旧快照/骨架（标 `summaryPending` 并保持 `indexing = true`），不等索引完成也不阻塞在 worker 查询上；只有 `force: true` 会等待一次同步并等待查询结果。

### 覆盖状态与分页

`CostSummary.indexedFiles` 是落在当前 mtime 下限内的已索引文件数；`CostSummary.coverage` 说明数据是否完整：

- `filesComplete`：请求周期内的文件与 rollup 都已处理完。
- `indexing` / `pendingFiles` / `pendingSessions`：索引器仍在工作，页面应继续轮询。待解析文件按 mtime 判断是否落在请求周期内：只有 `mtime` 不早于周期起点（`oldestPendingMtime` / `latestPendingMtime` 中取后者）的文件才算 `pendingFiles`，所以冷建库时正在补历史不会让「今天」永远显示未完成；rollup 待算会话没有周期标记，保守计入。
- `summaryPending` / `summaryError` / `ledgerVersion`：本次响应是否仍是旧快照或冷启动骨架（对应 worker 摘要查询尚未完成）、是否是查询失败时退回的旧快照，以及摘要对应的账本版本（与 `CostStatus.ledgerVersion` 同源）。`summaryPending` 会让 `indexing` 同时为真，旧客户端据此继续轮询；`summaryError` 只用于错误回退。
- `pricingStale`：价格已变、重算未完成，数字仍是旧价。
- `rollupSeq`：rollup 的单调序号，可用来判断两次响应之间是否有新结果；`ledgerVersion` 是摘要查询 key 使用的账本版本。

`CostSummary.sourceInfo` 与 `CostStatus.sources` 按来源报告 `files` / `indexedFiles` / `pendingFiles` / `unreadableFiles` / `retainedFiles` / `lastError`。解析内容超限的文件在索引器进程内按 `source+path+mtime/ctime/size/ino/schemaVersion` 跳过，直到文件签名变化才重试；期间不计入 `pendingFiles`/`indexedFiles`，计入 `unreadableFiles`，`lastError.code` 为 `costs_source_content_limit`。`availableSources` 仍是来源筛选的权威集合：只有已索引数据里出现过的来源才可选，`sourceInfo` 用来补标签和覆盖提示，不能反过来扩大筛选。有不可读或保留文件时，费用页在筛选区下方提示「来源 X 有 N 个文件未计入」，待解析数量仍只看 `coverage`。

`GET /api/costs/status` 返回同一份状态的详细版（总文件数、最近一次发现时间、数据库大小、错误）。`GET /api/costs/summary` 默认只返回前 200 个会话行（`limit` 最大 500，`offset` 翻页），`totalSessions`、各 token 总数和金额始终是全量。Web 只取 100 个会话、不翻页：这是一份「刚做了什么」的短名单，不是归档；更早的会话靠筛选查看。摘要查询不可用且无旧快照时返回 503 `costs_summary_unavailable`（前端按错误码翻译，见 `web/src/i18n/server-errors.ts`），携带 `Retry-After: 2`。

### Web 读取状态机

桌面与手机共用 `web/src/components/costs/costsRead.ts`（不依赖 React 的状态机）与 `useCostsData`，把「用户切 query」和「后台有新数据」分开：

- **query 切换**：key 含 `period`、自定义起止（仅 `custom` 且为合法日键时参与）、项目、时区、会话排序与方向、来源。切 query 立即换目标并 abort 旧请求；旧响应、错误与被抢占请求一律不改状态、不提示；无缓存立即显示骨架，不残留上一 query 的数字；骨架的 `availableSources` 含已注册来源与当前筛选，不误清来源记忆；`400 costs_source_invalid` 清空 `source` 后按新 key 重载且不显示错误。
- **缓存**：同 query 的已结算结果放模块级 LRU（8 条），只写 `summaryPending=false && summaryError=false` 的结果；冷启动骨架、pending 快照与失败结果不写。条目带写入日，跨午夜即失效，命中后先显示再后台校验；服务端返回更早 `generatedAt` 的 pending 快照不覆盖已显示的较新数据。冷启动骨架（`summaryPending=true` 且无会话、项目、模型，各天桶均为零；服务端会为周期内每天预置零值桶，因此不能按 `days.length === 0` 判断）继续显示骨架并轮询，不显示成 `$0.00` 卡片。
- **后台触发与合并**：`sessionsRevision`、页面重新 active、标签页恢复可见只触发后台校验：debounce 1.5s 合并 burst，同 query 两次 tick 最小间隔 5s；同 query 同时至多一个请求（single-flight），在途期间到达的触发只记 dirty/trailing，settle 后补一次，在途结果仍正常应用。隐藏或非 active 时只置 dirty 并清掉计时器，恢复后补一次。手动刷新/重试（`force`）立即发出并 abort 同 key 在途后台请求；被 abort/被取代请求的响应、错误与 finally 都不改状态。
- **轮询与失败**：`summaryPending || indexing || pricingStale` 时每 1.5s 走同一单飞，不受 5s tick 节流约束；三者皆 false 即停。503 `costs_summary_unavailable`、网络错误或 `summaryError` 失败后有数据则保留数据并给出「费用摘要更新失败，显示的是上次结果」提示与重试，无数据则显示错误块与重试，同时停止自动轮询（状态栏回到上次更新时间，不再显示进行中文案），直到手动重试或下一次 revision；旧服务端缺 `summaryPending`/`summaryError` 按 `false` 处理。`Retry-After: 2` 解析进 `ApiError.retryAfterMs`，重试按钮在该时段禁用，不另造自动重试定时器。
- **状态文案**：`coverageStatus` 统一桌面头部与手机筛选区下方，优先级为 `pricingStale` → `indexing && pendingFiles>0` → `summaryPending` → `indexing` → `!filesComplete`。

## 2. 事件与事实

`UsageEvent`：一次调用或一条会话行。关键字段：

- `id`：来源内唯一，且**必须带类别前缀**（Claude Code 用 `id:` → `req:` → `uuid:` → `row:<file>:<index>`）。前缀是身份的一部分：`message.id` 与 `requestRef` 恰好同值时也是两次调用。
- `source`：谁产生调用（目前有 `claude-code` 与 `codex`）。去重、会话归属都以 `(source, id)` 为界，不跨来源。
- `conversationId`：会话标识，来源内唯一即可。
- `occurredAt`：原样保留的字符串，不做 ISO 规范化；缺失的行不进入时段汇总，但仍参与去重与会话分组。
- `assistant`：只有可计费的 assistant 行才为真。无 usage 的行和 `<synthetic>` 行仍产生事件，但 `assistant: false`、模型与 token 为空；`tool_result`、`isMeta`、`isCompactSummary` 行不产生事件。
- `covered`：来源标记的行，以及聚合器补充标记的子代理行（落在父会话覆盖范围内）。Claude Code 的行号语义（最后一条 cost-state 之前的行）**不能**换算成时间比较，否则边界会移动。
- `subagent`：来自子代理 transcript；聚合器用主会话的 `coveredUntil` 覆盖它。Codex 的 collab 子线程也有自己的 rollout，扫描时以 `session_meta` 的父 thread id 作为 `conversationId` 并标记 `subagent`，所以它并进父会话而不是单开一行。父 rollout 的 `token_usage_record` 只记父线程自己的响应，不含子线程用量，Codex 又没有 cost-state，因此子线程的 token 直接累加到父会话：既不会因为归并丢掉，也不会重复计。

`SessionCostFact`：供应商自报的会话/模型级金额（Claude Code 的 `cost-state`）。一个进程启动是一个桶，会话总额是桶之和而不是最后一条记录（resume 会开新桶）。只有主 transcript 产生事实；子代理文件里的 cost-state 行只让 `hasCostState` 为真。

`ConversationFact`：每个文件一条，提供标题、项目、首末时间、`coveredUntil`、`hasCostState` 与 `subagent`。`coveredUntil` 是该文件最后一条 cost-state 的时刻，补充桶用它定位；这里不能预先折叠成「文件内的某个时间」，因为会话的第一个文件可能是子代理 transcript，它自己的 `lastAt` 不是会话的最后时刻。

### 合并与去重的固定顺序

顺序本身是结果的一部分，不能交换：

1. 建立会话记录：先主文件事实，再子代理事实（主文件在批次里靠后也能先建记录）。
2. 应用 `coveredUntil`：用该会话**第一个主文件**的 `coveredUntil`（这个文件没有 cost-state 时不向后找），把 `subagent && occurredAt <= coveredUntil` 的事件标 `covered`。**必须在事实去重之前**，否则 fork 的过期事实被丢弃后，它覆盖过的子代理行会变成在途。
3. 事实去重：按 `(source, startTime)` 保留 `totalUsd` 最大的一条（平局保留先遇到的）。事实仍归它的 `conversationId`，不迁移到别的会话。
4. 事件去重：按 `(source, id)` 取 token 总量更大的一份（严格大于；平局保留先遇到的），胜出者留在自己的会话。
5. 计价与汇总。

项目身份在**建立记录时**由该会话第一个主文件决定（`cwd` 优先，否则 Claude Code 的编码目录名）。此后隐含的项目目录副本、追加了不同 `cwd` 的文件都不会改变归属；只有运行时显式写下的 `relocated` 行（`relocatedCwd`）会更新归属：扫描保留最新的 `relocatedCwd` 并标 `projectRelocated`，合并时只让带该标记的事实改写已保存的 `project_path`，没有该标记的副本仍不改变归属。历史行本身保持原 `cwd`。分组时先把 linked worktree 自动归到主仓库根，再应用手动项目合并（`config.projectMerges`）：只有汇总与筛选的分组键改变，会话明细行仍保留真实 `cwd` 与名称；端点为 worktree 的旧合并条目会被忽略。分组与筛选直接读合并配置，不依赖可见项目集合或当前周期扫到哪些文件。归并与 canonical 规则见 [ARCHITECTURE.md §6](ARCHITECTURE.md#6-会话读取)。

## 3. 金额从哪里来

- 有 `cost-state` 的会话是权威的。Anthropic 模型的金额直接采用 Claude Code 的官方数字；非 Anthropic 模型是 Claude Code 的兜底价，按 covered 行在各自时刻重新计价（峰谷按每次调用）。
- 没有 covered 行可重算（例如后台标题调用、被裁剪掉的子代理）时，按模型 token 从进程启动到会话最后时刻的跨度估峰谷。
- 最后一条 cost-state 之后的「在途」行按价表逐 token 计价；表里查不到的模型只累计 token、不产生美元，并进入 `unpricedModels` / `hasUnknownCost`。
- cost-state 为零表示供应商没收费（免费模型），在途行也不会把它变成付费；若零来自未定价的非 Anthropic 模型，则保留行以便继续报告未定价。
- 零 token 的 covered 行不是覆盖证据，不会用它替换供应商预算。
- Codex 的 rollout 没有 `cost-state` 这类原生金额：token 全部走价表估算，查不到价的模型只计 token、进 `unpricedModels`，不会当成 $0，所以会话详情里的 `costUsd` 保持为空。它的 `cached_input_tokens` 含在 `input_tokens` 里，适配器把缓存部分拆进 cache read，`input` 只留新增部分。订阅额度是窗口配额，不折成美元。collab 子线程有自己的 rollout，用量只记该线程自己的调用，父 rollout 不重复记录；两份相加才是父会话的真实用量。
- Codex 的用量有两种行，真实语料里会同时出现：`token_usage_record` 是每个响应一条的详细记录；`event_msg/token_count` 是累计快照，`last_token_usage` 是本次增量，没有它时用 `total_token_usage` 减上一次总量，总量回退视为重置。两者不是「新格式优先」而是对账：每条 record 消耗其后 60 秒内用量元组相同的一条 count；一条 count 还可能汇总同一回合的连续多条 record，匹配这些 record 之和时也不再单独计。剩下未被消耗的 count 才是旧格式调用。断点落在 record 与其重复 count 之间时，续读会从 checkpoint 前的窗口恢复未配对的 record，避免同一次调用被计两遍。
- Codex 事件 id：record 用 `resp:<response_id>`，count 用 `tok:<lineage>:<ordinal>`。`lineage` 取 `session_meta.history_base.thread_id`，没有时用本线程 id；ordinal 在同一条 lineage 内稳定，独立线程即使都从 1 开始也不会互相碰撞。没有 id 时用行偏移兜底，同样带 lineage。
- 归档或清理后留下的 `.jsonl.zst` 是真实来源，共享读取层直接解压整读，不再当作「保留但不可读」的墓碑。同一 thread 同时存在未压缩文件与压缩副本时优先未压缩（否则取最新），只读一个；普通文件被换成压缩副本后，旧事实保留到新副本解析成功才清理。

协议及聚合器里的 `CostModelBreakdown.source`（`cost-state` / `pricing` / `mixed` / `unknown`）说的是**金额来源**，与事件上的 `source`（谁产生调用）不是一回事。两者都叫 source 是历史命名，读代码时按类型区分；`CostSessionSummary.source`、`CostSummary.sources` 与 `availableSources` 沿用事件上的含义（运行时）。

来源筛选不改变未定价口径：金额来自运行时自报的 cost-state 还是价表估算，与筛选无关；某个来源的模型查不到价时，只在该来源的 token 上累计并标 `unpricedModels` / `hasUnknownCost`，不借用另一来源的原生金额，也不拿同供应商的其它模型代价。筛选后的总计按可见集合重新合并未定价模型，所以单来源视图里的 `hasUnknownCost` 仍表示「这份金额里有一部分未知」，不会被当成 $0。

token 类型有三层：`costs/types.ts#UsageTokens`（扫描/聚合内部，含 5 分钟与 1 小时两种 cache write）、协议 `CostTokens`（对外，`cacheWriteTokens` 是两者之和）、tariffs 内部的计价输入。新增来源只需产出 `UsageTokens`。

## 4. 时区与周期

`today` / `yesterday` / `week` 等按请求里的 `timeZone` 划日界，默认服务端时区；`period.startAt/endAt` 是半开区间。mtime 下限用同一个日界，避免「UTC 的今天」把上海时区刚写入的文件漏掉。5 小时窗口由消息时间决定，窗口从第一条消息开始，不从整点开始；只有事件进入窗口成本，纯 cost-state 桶不参加窗口。

物化 rollup 只为服务端时区和 UTC 各存一份日键。账本用 `local_zone` 记录写入时的本地 IANA 时区；系统时区变化后首次启动会把所有会话标脏并按新时区重建 local 行。请求其他 IANA 时区会直接报错，而不是拿一套日键贴上另一个时区的标签；要支持更多时区，需要给 rollup 加 zone 维度或按需即时聚合。

## 5. 接入另一个 harness

按顺序做：

1. 实现 `UsageSource`：声明 `id`、`label`、`schemaVersion`、`reading`（`line` / `whole`）与 `capabilities`；`discover()` 返回 `{ files, complete }`，每个文件带 `mtimeMs` / `size`，可带 `ino` / `ctimeMs` / `conversationId` / `format`（`plain` / `zstd` / `gzip`）；`parseFile()` 产出 `SourceBatch`。压缩文件只需在发现阶段填 `format`，读取、解压、按行交付与断点都在共享 transcript 层，不要在适配器里自己解压。发现不完整时 `complete: false`，索引器会保留旧事实；存在但读不了的文件放进 `unreadable`（权限、格式或损坏），会在来源状态与页面上报。`retainedFileNames` 只用于「文件还在、本构建确实无法解析、但旧事实必须保留」的格式；压缩归档能被读取后不应再走它。解析失败返回 `null`，上次事实保留，文件继续计入 pending；请求周期内的未完成解析会让 `filesComplete=false`，watchdog 会重试，直到文件可读。若单个文件超出解析 worker 的内存上限，索引器按文件签名跳过直到签名变化，不留在 pending。子代理/附加文件的身份由 `SourceBatch` 里的 `subagent` 与 `conversationId` 表达，不靠 `discover` 预分类。
2. 行内身份必须加自己的前缀，确保 `(source, id)` 全局唯一；来源内自己先做去重，**不要跨来源猜同一笔调用**。
3. 在 `costs/sources/index.ts` 的 `SOURCES` 里注册。增量、worker、rollup、时区与聚合都会自动生效。
4. 若来源能给出官方金额，产出 `SessionCostFact`；否则只产出事件，由价表估算。`capabilities.billing` 只用于对外说明来源能力，不改变计价路径。
5. 加适配器测试（行类型、丢弃规则、covered 语义、标题/项目、子代理归属）+ 一条冻结语料的端到端断言，再对真实数据跑 before/after 的 golden diff。每个来源至少覆盖：同一文件两次解析事实相同、续读结果与整读相同、压缩与未压缩同内容事实相同。

只加适配器**不够**、必须改核心与协议的场景：

- 部署名无法反推供应商（Azure、Bedrock 部署名）：事件需要带 `provider`，并改 `estimate` / `estimateSpan` 的签名。
- 订阅型额度（5 小时窗口、周额度）：需要 `subscriptionWindow` 或窗口归属字段；当前窗口只按本地事件时间切。
- 失败/取消调用、重试：需要事件状态，当前只区分是否计费。
- 运行中的实时用量：需要运行型 sink/ledger（见下节），扫描型接口只覆盖落盘后的历史。

## 6. 已知缺口：运行型用量

当前只统计扫描型来源。聊天等运行型调用不在 transcript 里：要统计它，需要在发起请求时把 `UsageEvent` 写进 `~/.hermit-ai` 下的 ledger，让聚合器把 ledger 与扫描结果并入同一份事件流。协议与读侧的来源维度已经就位（`source` 参数、`CostSummary.sources`、UI 来源筛选），运行型来源接入后直接复用；原因与取舍见 [decisions/2026-11-18-usage-ledger.md](decisions/2026-11-18-usage-ledger.md)。

全局口径：费用按一份全局账本统计，用 `source` 与 `provider` 两个维度区分，不按来源各算一套。用户在费用页看到的是总和，需要拆分时再用维度过滤。

协议 `CostSessionSummary.sessionId` 仍只有 `conversationId`；行上另带 `source` 区分运行时，列表排序与前端 key 也把来源作为次级键。两个来源恰好复用同一个会话 id 时，打开会话仍需按来源判断。

## 7. 代码地图

| 文件 | 职责 |
| --- | --- |
| `transcript/format.ts` | 扩展名与魔数识别 `plain` / `zstd` / `gzip` |
| `transcript/read.ts` | 流式按行读取、透明解压、完整行语义、续读决策与 `consumedBytes` |
| `transcript/checkpoint.ts` | head + boundary 前缀摘要、按行对齐的窗口读取 |
| `costs/types.ts` | 事件/事实契约与 `UsageSource` 接口，核心唯一的上游依赖 |
| `costs/sources/index.ts` | 来源注册表 |
| `costs/sources/claude-code/scan.ts` | Claude Code 布局与 jsonl 解析、标题、covered 行号、cost-state 折叠 |
| `costs/sources/codex/scan.ts` | Codex rollout 布局与解析：`token_usage_record` 与 `token_count` 对账、`turn_context` 模型、缓存 token 拆分、压缩归档与子线程归属 |
| `costs/index.ts` | 主线程服务：启动后预热索引器、变化时按需启动、摘要 LRU 缓存、同 key 单飞、旧快照/骨架与错误映射、状态与覆盖组装、`pricing.json` watcher 接线 |
| `costs/query-worker.ts`、`costs/query-stats.ts` | cost 车道 worker 内的只读查询连接、布局失效与事务；共享查询统计（主线程与 worker 同源） |
| `costs/indexer.ts`、`indexer-worker.mjs` | 唯一写连接；文件发现、增量解析、胜者重算、rollup、价格重算 |
| `costs/store/schema.ts` | SQLite schema、连接（writer/readOnly）、meta 与 schema 版本 |
| `costs/store/statements.ts` | 按连接缓存预编译语句 |
| `costs/store/write.ts` | 事实写入、追加检查点、去重胜者、dirty 会话、会话 rollup |
| `costs/store/ipc.ts` | 主线程与索引器 worker 的消息类型 |
| `costs/worker-pool.ts`、`parse-worker.mjs` | 共享解析池（`index`/`cost`/`tail` 车道，三档优先级与后台预算）；解析与摘要查询走 worker，配置/布局随 job 传递，无主线程回退 |
| `costs/aggregate.ts` | 会话合并、去重、权威分配、时段/项目/模型/工具汇总、5 小时窗口；`costSummaryContext` 支持 worker 内按布局规则解析可见项目 |
| `costs/store/read.ts` | 只读汇总查询、项目过滤、窗口事件、分页（接收已解析 context，不自行同步读配置/布局） |
| `costs/pricing.ts`、`costs/tariffs/` | 供应商价表、峰谷、路由、覆盖与价格指纹 |
| `costs/router.ts` | `/api/costs/summary`、`/api/costs/status`、价格读写 |
| `costs/bench/`、`scripts/costs-bench.ts`、`scripts/costs-fixture.ts` | 合成语料、预算门槛与基准入口 |

### 基准与预算

合成语料与预算门槛在 `server/src/costs/bench/`。命令行入口：

- `pnpm -C server costs:fixture --out /tmp/hermit-corpus --size 1GB` 生成确定性语料；输出目录必须为空，只写 `projects/` 与 `fixture.json`。`--seed`、`--now`、`--active` 固定随机源、时钟与活跃文件大小；目标超过 2GB 时按真实 transcript 的字节密度（约 14KB/事件）填充工具输出与文本，避免小行把 10GB 变成上千万事件的失真压力。
- `pnpm -C server costs:bench --tier smoke` 用 32MB 合成语料，秒级完成；合成档自动把 `CODEX_HOME` 指向临时空目录（不索引本机 Codex 历史，`real` 档保持原语义）。
- `--tier real` 读本机 `~/.claude/projects`，只读、不测追加。`--state` 复用账本（此时冷建库变成重启），`--keep` 保留临时语料与账本，`--json` 输出机器可读报告。
- `--tier large --size 10GB`、`--tier huge --size 50GB` 用于本地夜间；`--timeout` 放宽大语料冷建库，`--budget-factor` 只用于临时放宽本机抖动。
- 交互延迟门禁 `pnpm perf:interactivity`（协议、场景与预算见 [PERF.md](PERF.md)）在隔离沙箱完成费用索引预热后，于读模型全量回填期间并发探测 `GET /api/costs/summary?period=all`：首个 200 响应记 `interactivity.costSummaryColdMs`，后续仅记录 `coverage.summaryPending === false` 且无 `summaryError` 的热缓存响应（p50/p95/p99/max），同时记录事件循环延迟与 `cost` 车道活跃/排队；摘要冷响应仍遵守 worker 查询 + 旧快照/骨架语义，主线程不因回填阻塞在同步 SQLite 读取上。

每次 smoke/real 运行同时把账本结果与 `buildCostSummary` 参考结果对比：总数、天、项目、模型、工具、会话，以及最近窗口的数量和当前窗口。浮点按 `1e-9` 相对误差比较，`unpricedModels` 按集合比较，分组行按 id 而不是顺序匹配。会话首末时刻与最老窗口不参与对比：前者在 `all` 周期起点会受首条计费行影响，后者受账本只查最近 70 小时事件影响；`corpus.test.ts` 仍逐字段固定它们。正确性失败时性能数字不算通过。`real` 档读取的是仍在写入的本机语料：参考解析前后会对比账本里的文件形状（size/mtime/ino）与磁盘，语料在检查期间变化就标记为 `skipped (corpus changed ...)` 而不算失败；合成语料冻结，始终做严格对比。

预算是当前实现的「不回归」上限，不是 P1/P2 的目标；修改预算必须在同一档、同一类机器上重测。真实语料只读：追加延迟只在合成语料上测。10GB/50GB 档只在本机（macOS）跑；Linux 由 CI 的 server 单测覆盖，Windows、慢盘与网络盘尚未实测。
