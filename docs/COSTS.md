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
只读查询 (costs/store/read.ts，主线程)
  rollup 行 -> SessionAggregate -> summarizeAggregates
                     │
                     ▼
协议 CostSummary (packages/protocol/src/costs.ts)
```

核心只认 `costs/types.ts` 里的事件与事实，不知道任何 harness 的文件路径或行格式。Claude Code 的目录布局、`user`/`assistant`/`cost-state`/`custom-title`/`ai-title` 行、子代理文件，全部收在 `costs/sources/claude-code/`。换一个 harness 就是加一个适配器。

账本在 `$STATE_DIR/costs/ledger.sqlite`（默认 `~/.hermit-ai/costs/ledger.sqlite`）。它由应用状态目录派生，可随时重建；transcript 仍是唯一事实源，`~/.claude/projects` 只读。

### 持久账本与增量

- `files` 记录每个 transcript 的 `ino`、`ctime`、`size`、`mtime`、解析器版本与会话元数据；任一不同才重新解析该文件。同一文件里还保存字节检查点：`parsed_offset`（已消费到的字节）、`prefix_hash`（checkpoint 之前的稳定前缀哈希）、`event_count`（已写入的事件行数）与 `covered_events`（已确认落在 cost-state 内的事件数）。
- 文件变长且 `ino`、parser 版本不变时只解析 `parsed_offset` 之后的字节，行号从 `event_count` 继续，事实按追加写入而不删旧行。`prefix_hash` 对不上（前缀被改写）、文件短于 checkpoint 或 inode 变化时退回全文件重解析；没有换行结尾的半行只在已是完整 JSON 时消费，否则留给下一次读取；checkpoint 哈希按实际消费到的字节算，不把未消费的半行算进去。
- `file_events` / `file_cost_states` 是该文件当前快照，全量重解析时先删后插；`event_winners` / `cost_state_winners` 保存全局去重后的胜者，胜者迁移时旧会话与新会话都会标脏。
- `session_day` / `session_day_model` / `session_day_tool` / `session_hour` / `session_events` 是物化 rollup，按 `(source, conversationId)` 重建；`dirty_sessions` 用「原因集合 + 版本」记录待重算，避免同一会话并发写入时丢通知。`session_events` 的 `at_ms` 索引同时包含会话与金额，5 小时窗口查询只扫索引，不按事件回表。
- `session_hour` 除金额外还存每小时的 input / output / cache read / cache write：只有单日周期在 `CostDayPoint.hourlyTokens` 里返回它，多日周期不带这 24 组桶，免得长周期响应被它撑大。它与日级 token 同一规则，cost-state 桶不计 token，只计金额。
- 写连接使用 256MB 页缓存与 2GB mmap（只读连接也 mmap）。事件与胜者行按随机 B-tree 叶插入；账本工作集超过页缓存后，每次插入都要等叶页读取，mmap 让这些读走 OS 页缓存而不在 SQLite 里再拷一份。冷建库的墙钟主要由这部分随机写决定，解析由并行 worker 承担并与之重叠。
- 追加批次在满足条件时走快速 rollup：全部是未覆盖的新事件、没有新 cost-state、没有覆盖范围或会话元数据变化，且该会话没有待重算、价格与 rollup 版本都是当前值。此时只把新增事件并入涉及的日/模型/工具/小时行。任一条件不满足就退回整会话重建，包括：价格重算、pending dirty、重复 id、cost-state 到达；子代理事件落在父会话 cost-state 覆盖范围内；以及新事件所属模型在 cost-state 里是零成本或价表无法定价（全量会按成本状态清零或 blended 计价，快速路径不能只按价表算）。
- 价格指纹只包含价格规则本身（providers、extras、routes、overrides 与规则版本），不含 `fetchedAt` 或抓取 warning。指纹变化会把所有会话标脏并重算，旧数字在新价格算完前仍可读；重算目标写在 `pricing_target`，全部 rollup 完成后才写 `pricing_version`，所以重算中途重启会在下一次同步继续，而不是把旧价格当成已完成。
- 发现不完整时（目录读失败）不删除任何事实；只有完整发现才把缺失文件当作删除处理。
- 文件监听可能丢事件（网络盘、编辑器保存、`fs.watch` 自身）。索引器每 30 秒做一次静默发现：只比较元数据，不改变对外状态；发现变化才进入正常同步。`HERMIT_COST_WATCHDOG_MS` 可缩短间隔，测试用。
- 索引器在 server 启动后由 `scheduleCostsWarmStart()` 延迟拉起（默认 5 秒，`HERMIT_COST_WARM_START_MS` 可调），不等费用页请求；transcript 变化也会在索引器未运行时把它拉起。启动后先跑一次发现，再按 mtime 从新到旧解析，最近的会话先出现在页面上。这样 App 启动前积压的变更在后台消化，打开费用页只是读快照。
- 账本可以删除；下一次启动会全量重建。schema 版本变化时旧账本会备份后重建，因为账本只是缓存；首次建库的 DDL 与 `PRAGMA user_version` 在同一个事务里，建到一半崩溃留下的「有表但没有版本」也会备份后重建，不会永远卡在 `table already exists`。首次建库耗时与历史语料大小成正比，期间接口返回 `coverage.indexing = true` 和阶段性数据，Web 会继续轮询。普通请求（包括冷启动后的第一个请求）只读当前快照，不等索引完成；只有 `force: true` 会等待一次同步。

### 覆盖状态与分页

`CostSummary.indexedFiles` 是落在当前 mtime 下限内的已索引文件数；`CostSummary.coverage` 说明数据是否完整：

- `filesComplete`：请求周期内的文件与 rollup 都已处理完。
- `indexing` / `pendingFiles` / `pendingSessions`：索引器仍在工作，页面应继续轮询。待解析文件按 mtime 判断是否落在请求周期内：只有 `mtime` 不早于周期起点（`oldestPendingMtime` / `latestPendingMtime` 中取后者）的文件才算 `pendingFiles`，所以冷建库时正在补历史不会让「今天」永远显示未完成；rollup 待算会话没有周期标记，保守计入。
- `pricingStale`：价格已变、重算未完成，数字仍是旧价。
- `rollupSeq`：rollup 的单调序号，可用来判断两次响应之间是否有新结果。

`GET /api/costs/status` 返回同一份状态的详细版（总文件数、最近一次发现时间、数据库大小、错误）。`GET /api/costs/summary` 默认只返回前 200 个会话行（`limit` 最大 500，`offset` 翻页），`totalSessions`、各 token 总数和金额始终是全量。Web 只取最近 100 个会话、不翻页：这是一份「刚做了什么」的短名单，不是归档；更早的会话靠筛选查看。Web 在 `indexing` 或 `pricingStale` 时每 1.5 秒重新读取只读快照；标签页隐藏时暂停请求，恢复可见后立即继续。

## 2. 事件与事实

`UsageEvent`：一次调用或一条会话行。关键字段：

- `id`：来源内唯一，且**必须带类别前缀**（Claude Code 用 `id:` → `req:` → `uuid:` → `row:<file>:<index>`）。前缀是身份的一部分：`message.id` 与 `requestRef` 恰好同值时也是两次调用。
- `source`：谁产生调用（目前只有 `claude-code`）。去重、会话归属都以 `(source, id)` 为界，不跨来源。
- `conversationId`：会话标识，来源内唯一即可。
- `occurredAt`：原样保留的字符串，不做 ISO 规范化；缺失的行不进入时段汇总，但仍参与去重与会话分组。
- `assistant`：只有可计费的 assistant 行才为真。无 usage 的行和 `<synthetic>` 行仍产生事件，但 `assistant: false`、模型与 token 为空；`tool_result`、`isMeta`、`isCompactSummary` 行不产生事件。
- `covered`：来源标记的行，以及聚合器补充标记的子代理行（落在父会话覆盖范围内）。Claude Code 的行号语义（最后一条 cost-state 之前的行）**不能**换算成时间比较，否则边界会移动。
- `subagent`：来自子代理 transcript；聚合器用主会话的 `coveredUntil` 覆盖它。

`SessionCostFact`：供应商自报的会话/模型级金额（Claude Code 的 `cost-state`）。一个进程启动是一个桶，会话总额是桶之和而不是最后一条记录（resume 会开新桶）。只有主 transcript 产生事实；子代理文件里的 cost-state 行只让 `hasCostState` 为真。

`ConversationFact`：每个文件一条，提供标题、项目、首末时间、`coveredUntil`、`hasCostState` 与 `subagent`。`coveredUntil` 是该文件最后一条 cost-state 的时刻，补充桶用它定位；这里不能预先折叠成「文件内的某个时间」，因为会话的第一个文件可能是子代理 transcript，它自己的 `lastAt` 不是会话的最后时刻。

### 合并与去重的固定顺序

顺序本身是结果的一部分，不能交换：

1. 建立会话记录：先主文件事实，再子代理事实（主文件在批次里靠后也能先建记录）。
2. 应用 `coveredUntil`：用该会话**第一个主文件**的 `coveredUntil`（这个文件没有 cost-state 时不向后找），把 `subagent && occurredAt <= coveredUntil` 的事件标 `covered`。**必须在事实去重之前**，否则 fork 的过期事实被丢弃后，它覆盖过的子代理行会变成在途。
3. 事实去重：按 `(source, startTime)` 保留 `totalUsd` 最大的一条（平局保留先遇到的）。事实仍归它的 `conversationId`，不迁移到别的会话。
4. 事件去重：按 `(source, id)` 取 token 总量更大的一份（严格大于；平局保留先遇到的），胜出者留在自己的会话。
5. 计价与汇总。

项目身份在**建立记录时**由该会话第一个主文件决定（`cwd` 优先，否则 Claude Code 的编码目录名）。会话被复制/移动到别的项目目录后，后出现的副本不会改变归属。分组时先把 linked worktree 自动归到主仓库根，再应用手动项目合并（`config.projectMerges`）：只有汇总与筛选的分组键改变，会话明细行仍保留真实 `cwd` 与名称；端点为 worktree 的旧合并条目会被忽略。分组与筛选直接读合并配置，不依赖可见项目集合或当前周期扫到哪些文件。归并与 canonical 规则见 [ARCHITECTURE.md §6](ARCHITECTURE.md#6-会话读取)。

## 3. 金额从哪里来

- 有 `cost-state` 的会话是权威的。Anthropic 模型的金额直接采用 Claude Code 的官方数字；非 Anthropic 模型是 Claude Code 的兜底价，按 covered 行在各自时刻重新计价（峰谷按每次调用）。
- 没有 covered 行可重算（例如后台标题调用、被裁剪掉的子代理）时，按模型 token 从进程启动到会话最后时刻的跨度估峰谷。
- 最后一条 cost-state 之后的「在途」行按价表逐 token 计价；表里查不到的模型只累计 token、不产生美元，并进入 `unpricedModels` / `hasUnknownCost`。
- cost-state 为零表示供应商没收费（免费模型），在途行也不会把它变成付费；若零来自未定价的非 Anthropic 模型，则保留行以便继续报告未定价。
- 零 token 的 covered 行不是覆盖证据，不会用它替换供应商预算。

协议及聚合器里的 `CostModelBreakdown.source`（`cost-state` / `pricing` / `mixed` / `unknown`）说的是**金额来源**，与事件上的 `source`（谁产生调用）不是一回事。两者都叫 source 是历史命名，读代码时按类型区分。

token 类型有三层：`costs/types.ts#UsageTokens`（扫描/聚合内部，含 5 分钟与 1 小时两种 cache write）、协议 `CostTokens`（对外，`cacheWriteTokens` 是两者之和）、tariffs 内部的计价输入。新增来源只需产出 `UsageTokens`。

## 4. 时区与周期

`today` / `yesterday` / `week` 等按请求里的 `timeZone` 划日界，默认服务端时区；`period.startAt/endAt` 是半开区间。mtime 下限用同一个日界，避免「UTC 的今天」把上海时区刚写入的文件漏掉。5 小时窗口由消息时间决定，窗口从第一条消息开始，不从整点开始；只有事件进入窗口成本，纯 cost-state 桶不参加窗口。

物化 rollup 只为服务端时区和 UTC 各存一份日键。账本用 `local_zone` 记录写入时的本地 IANA 时区；系统时区变化后首次启动会把所有会话标脏并按新时区重建 local 行。请求其他 IANA 时区会直接报错，而不是拿一套日键贴上另一个时区的标签；要支持更多时区，需要给 rollup 加 zone 维度或按需即时聚合。

## 5. 接入另一个 harness

按顺序做：

1. 实现 `UsageSource`：`discover()` 返回 `{ files, complete }`，每个文件带 `mtimeMs` / `size`，Claude Code 适配器还提供 `ino` / `ctimeMs` / `conversationId`；`parseFile()` 产出 `SourceBatch`。发现不完整时 `complete: false`，索引器会保留旧事实。解析失败返回 `null`，上次事实保留，文件继续计入 pending；请求周期内的未完成解析会让 `filesComplete=false`，watchdog 会重试，直到文件可读。子代理/附加文件的身份由 `SourceBatch` 里的 `subagent` 与 `conversationId` 表达，不靠 `discover` 预分类。
2. 行内身份必须加自己的前缀，确保 `(source, id)` 全局唯一；来源内自己先做去重，**不要跨来源猜同一笔调用**。
3. 在 `costs/sources/index.ts` 的 `SOURCES` 里注册。增量、worker、rollup、时区与聚合都会自动生效。
4. 若来源能给出官方金额，产出 `SessionCostFact`；否则只产出事件，由价表估算。
5. 加适配器测试（行类型、丢弃规则、covered 语义、标题/项目、子代理归属）+ 一条冻结语料的端到端断言，再对真实数据跑 before/after 的 golden diff。

只加适配器**不够**、必须改核心与协议的场景：

- 部署名无法反推供应商（Azure、Bedrock 部署名）：事件需要带 `provider`，并改 `estimate` / `estimateSpan` 的签名。
- 订阅型额度（5 小时窗口、周额度）：需要 `subscriptionWindow` 或窗口归属字段；当前窗口只按本地事件时间切。
- 失败/取消调用、重试：需要事件状态，当前只区分是否计费。
- 运行中的实时用量：需要运行型 sink/ledger（见下节），扫描型接口只覆盖落盘后的历史。

## 6. 已知缺口：运行型用量

当前只统计扫描型来源。聊天等运行型调用不在 transcript 里：要统计它，需要在发起请求时把 `UsageEvent` 写进 `~/.hermit-ai` 下的 ledger，让聚合器把 ledger 与扫描结果并入同一份事件流，并给协议加 `sources` / `source` 参数与 UI 来源筛选。这些尚未实现，原因与取舍见 [decisions/2026-11-18-usage-ledger.md](decisions/2026-11-18-usage-ledger.md)。

全局口径：费用按一份全局账本统计，用 `source` 与 `provider` 两个维度区分，不按来源各算一套。用户在费用页看到的是总和，需要拆分时再用维度过滤。

协议 `CostSessionSummary.sessionId` 目前仍只有 `conversationId`。聚合器内部已按 `(source, conversationId)` 分开，但两个来源恰好复用同一个会话 id 时，协议行会重名；接第二个来源时要和 `sources` 参数一起改。

## 7. 代码地图

| 文件 | 职责 |
| --- | --- |
| `costs/types.ts` | 事件/事实契约与 `UsageSource` 接口，核心唯一的上游依赖 |
| `costs/sources/index.ts` | 来源注册表 |
| `costs/sources/claude-code/scan.ts` | Claude Code 布局与 jsonl 解析、标题、covered 行号、cost-state 折叠 |
| `costs/index.ts` | 主线程服务：启动后预热索引器、变化时按需启动、只读连接、in-flight 合并、状态与覆盖组装 |
| `costs/indexer.ts`、`indexer-worker.mjs` | 唯一写连接；文件发现、增量解析、胜者重算、rollup、价格重算 |
| `costs/store/schema.ts` | SQLite schema、连接（writer/readOnly）、meta 与 schema 版本 |
| `costs/store/statements.ts` | 按连接缓存预编译语句 |
| `costs/store/write.ts` | 事实写入、追加检查点、去重胜者、dirty 会话、会话 rollup |
| `costs/store/read.ts` | 只读汇总查询、项目过滤、窗口事件、分页 |
| `costs/store/ipc.ts` | 主线程与索引器 worker 的消息类型 |
| `costs/worker-pool.ts`、`parse-worker.mjs` | 共享解析池；worker 与主线程回退走同一个适配器 |
| `costs/aggregate.ts` | 会话合并、去重、权威分配、时段/项目/模型/工具汇总、5 小时窗口 |
| `costs/pricing.ts`、`costs/tariffs/` | 供应商价表、峰谷、路由、覆盖与价格指纹 |
| `costs/router.ts` | `/api/costs/summary`、`/api/costs/status`、价格读写 |
| `costs/bench/`、`scripts/costs-bench.ts`、`scripts/costs-fixture.ts` | 合成语料、预算门槛与基准入口 |

### 基准与预算

合成语料与预算门槛在 `server/src/costs/bench/`。命令行入口：

- `pnpm -C server costs:fixture --out /tmp/hermit-corpus --size 1GB` 生成确定性语料；输出目录必须为空，只写 `projects/` 与 `fixture.json`。`--seed`、`--now`、`--active` 固定随机源、时钟与活跃文件大小；目标超过 2GB 时按真实 transcript 的字节密度（约 14KB/事件）填充工具输出与文本，避免小行把 10GB 变成上千万事件的失真压力。
- `pnpm -C server costs:bench --tier smoke` 用 32MB 合成语料，秒级完成。
- `--tier real` 读本机 `~/.claude/projects`，只读、不测追加。`--state` 复用账本（此时冷建库变成重启），`--keep` 保留临时语料与账本，`--json` 输出机器可读报告。
- `--tier large --size 10GB`、`--tier huge --size 50GB` 用于本地夜间；`--timeout` 放宽大语料冷建库，`--budget-factor` 只用于临时放宽本机抖动。

每次 smoke/real 运行同时把账本结果与 `buildCostSummary` 参考结果对比：总数、天、项目、模型、工具、会话，以及最近窗口的数量和当前窗口。浮点按 `1e-9` 相对误差比较，`unpricedModels` 按集合比较，分组行按 id 而不是顺序匹配。会话首末时刻与最老窗口不参与对比：前者在 `all` 周期起点会受首条计费行影响，后者受账本只查最近 70 小时事件影响；`corpus.test.ts` 仍逐字段固定它们。正确性失败时性能数字不算通过。`real` 档读取的是仍在写入的本机语料：参考解析前后会对比账本里的文件形状（size/mtime/ino）与磁盘，语料在检查期间变化就标记为 `skipped (corpus changed ...)` 而不算失败；合成语料冻结，始终做严格对比。

预算是当前实现的「不回归」上限，不是 P1/P2 的目标；修改预算必须在同一档、同一类机器上重测。真实语料只读：追加延迟只在合成语料上测。10GB/50GB 档只在本机（macOS）跑；Linux 由 CI 的 server 单测覆盖，Windows、慢盘与网络盘尚未实测。
