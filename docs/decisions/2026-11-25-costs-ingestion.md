# 费用摄取按新增字节增量，查询只读物化结果

Status: accepted (2026-11-25)
这不是现状依据；当前行为见 [COSTS.md §1](../COSTS.md#1-数据流)。

## 问题

[2026-11-25-costs-ledger.md](2026-11-25-costs-ledger.md) 把费用事实落进了 SQLite，读路径已经只读 rollup；但摄取仍是「文件变了就整文件重解析」，写路径逐事件 prepare、查询、upsert。4.25GB / 29.4 万事件的冷建库约 34 秒，其中写事实 28 秒；一个 500MB 的活跃会话每追加一行就要重读并重写整个文件。用户机器上的 transcript 可能是几十 GB，且会持续增长。

只做局部批量化，日常成本仍随文件大小增长；直接换 DuckDB/Parquet，读路径没有收益，还会增加原生依赖和打包目标。需要先确定长期不变量，再用基准守住。

## 决定

账本继续是 transcript 的可重建缓存，transcript 仍是唯一事实源。长期摄取按以下不变量演进：

1. **日常成本与语料总大小无关**：文件只追加时，只读新增字节；只有变化的部分进入解析、事实写入和 rollup。
2. **查询成本与事件数无关**：请求只读物化 rollup，不扫 `file_events`。
3. **内存与语料大小无关**：峰值只跟正在解析的文件、待 rollup 的会话有关，不把全量事件或全量文件内容放进内存。
4. **派生结果可复现**：给定 transcript、`parser_version`、`pricing_version`，任何 rollup 都能重建；账本删除后可全量重建。
5. **崩溃最多重复，不能丢**：单写者；文件 checkpoint（`ino/ctime/size/mtime/prefix_hash/parsed_offset/parser_version`）与事实在同一事务提交；重复靠事件身份去重。

分阶段落地：

- **Phase 0（先做，不改行为）**：冻结语料 + 合成大语料夹具 + 预算脚本。任何优化前先有基线和回归门槛。
- **P0 首屏解耦**：首请求直接返回当前快照 + 覆盖状态，不等全局 idle；索引器可以在服务启动时预启动，但要接受它会在后台占用 CPU。
- **P1 写路径**：语句提升到模块级、批量插入、只对受影响的事件键做 winner 裁决、一次 rollup。以真实 schema 实测为准，不以简化微基准为准。
- **P2a 增量摄取**：按字节偏移解析追加内容，尾部半行留到下次；文件变短、前缀变化、inode 变化或 parser 版本变化时回退全量。checkpoint 与事实同事务。目标：500MB 活跃会话追加的端到端 p95 ≤ 1s（rollup 仍是整会话）。
- **P2b 增量 rollup**：把新事件并入已有会话/日/模型/小时聚合，而不是重算整个会话；价格变化只重算受价格影响的成本列，不重读 transcript。目标：同一场景 p95 ≤ 100ms。
- **P3 规模加固**：10GB/50GB 夹具进本地/夜间基准；补崩溃、截断、漏 watcher、schema/parser 迁移、跨平台（Windows/Linux、慢盘、网络盘）测试。
- **P4 冷热分层**：只有触发条件到了才引入 Parquet/DuckDB 存冷事件；热事实和 rollup 仍在 SQLite。

重新评估列式存储的触发条件（满足任一）：

- 账本 > 5–10GB；
- 完成 P1/P2 后，50GB 冷建库仍 > 2 分钟；
- 出现大量跨会话、跨模型的即席分析查询，物化 rollup 覆盖不了。

2026-11-25 的实测与复核结论见 [2026-11-25-costs-p4-deferred.md](2026-11-25-costs-p4-deferred.md)。

价格与 token 分离是 P2b 的一部分：`session_day_model` 只存天/模型 token，`session_hour` / `session_events` 只存金额。要做到价格变化不重读事件，必须再存小时/事件的 token 或权重事实。有 `cost-state` 的会话总额是权威的，价格变化只改变它在天/小时之间的分摊，不能简单按 token 重算总额。

## 考虑过的方案

- **保持整文件重解析，只做批量化**：实现最小，但 500MB 活跃会话每次追加仍要 O(文件) 解析，几十 GB 下日常成本不可控。
- **ccusage 式无状态全量扫描**：解析快（4.25GB 约 4 秒），但每次全量、结果只在内存里，不能支撑持久查询和分页；Hermit 需要账本。
- **现在换 DuckDB/Parquet**：读路径已经是物化 rollup，列式扫描优势用不上；写慢是逐行 SQL，不是 SQLite；换引擎会增加原生依赖、打包目标和恢复语义。
- **查询时即时聚合**：无法在索引未完成时给出稳定分页，且每个筛选条件都要重算。

## 代价

- 摄取状态更多：offset、前缀哈希、parser 版本、尾部半行、截断/重写/删除/漏 watcher 都要有测试。
- 增量 rollup 要处理 `cost-state` 权威总额的分摊、covered 范围、5 小时窗口和时区；比整会话重算更容易出细微错误。
- schema/parser 变化需要迁移或后台重建；50GB 下重建很贵，必须有版本策略。
- 大语料基准不能在普通 CI 每次跑；10GB/50GB 只能本地或夜间跑，CI 跑小夹具。
- 不引入新依赖的代价是 SQLite 的写放大和压缩要自己做；到触发条件再换。

## 验证

- 冻结语料：`server/src/costs/corpus.test.ts` 逐字段对比内存参考实现与持久账本。
- 合成夹具：`server/src/costs/bench/fixture.test.ts` 固定 seed、文件布局、fork、subagent、cost-state、未定价模型。
- 预算：`pnpm -C server costs:bench --tier smoke`（本地快速）、`--tier real`（本机真实语料，只读）、`--tier large --size 10GB`（本地/夜间）、`--tier huge --size 50GB`（夜间）。
- 预算阈值写在 `server/src/costs/bench/budget.ts`；Phase 0 只设「不回归」上限，P1/P2 的目标在实现前单独更新，不用目标值冒充基线。
- 正确性：预算脚本在同一次运行里把账本结果与 `buildCostSummary` 参考结果对比总数、天、项目、模型、工具、会话和当前窗口；浮点按相对误差、分组按 id 比较。会话首末时刻与最老窗口由 `corpus.test.ts` 固定，不放进基准对比（前者受 `all` 周期起点影响，后者受最近 70 小时事件查询影响）。正确性失败时性能数字不算通过。
- 真实语料只读：`--tier real` 不做追加写；追加延迟只在合成语料上测。
