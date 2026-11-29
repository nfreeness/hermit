# 费用索引器启动即预热

Status: accepted (2026-11-28)
这不是现状依据；当前行为见 [COSTS.md §1](../COSTS.md#1-数据流)。

## 问题

索引器原先只在第一个 `/api/costs/summary|status` 请求时启动。App 启动后、费用页首次打开前，`fs.watch` 已经收到 transcript 变化，但 `notifyCostsChanged()` 发现没有 worker 就把通知丢掉。这段时间（以及上次退出后的变更）全部积压，首次打开费用页时才一次性解析和 rollup：账本已存在时仍要几秒，用户看到的是“点开才计算”。

## 决定

- server `listen` 后延迟 5 秒调用 `scheduleCostsWarmStart()`，在后台把索引器拉起来，消化启动前的积压；`HERMIT_COST_WARM_START_MS` 可调，测试用 0。
- `notifyCostsChanged()` 在没有 worker 时先启动索引器再投递通知，不再丢事件。
- 页面请求路径保持只读：索引器就绪后，今日首屏是快照查询（实测 37–114 ms）。
- 基准收紧：`bench/budget.ts` 的 real 档 `firstTodayMs` 8 s → 2 s、`restartMs` 5 s → 1.5 s；smoke 档 `appendP95Ms` 1.5 s → 1 s。

## 考虑过的方案

- **保持懒启动，只优化首次请求**：积压解析仍发生在用户点击的路径上，且多窗口/多端会重复等待。
- **只在 transcript 变化时启动**：如果用户先打开费用页、后聊天，启动前的积压仍要页面承担。
- **每个变更事件单独起 worker**：冷启动和解析池开销远大于一次 300 ms 去抖后的增量同步。

## 代价

- 索引器、解析池和 SQLite 写连接在 App 运行期间常驻；空闲时只剩 30 秒一次的元数据巡检。
- 用户从不打开费用页时，后台索引属于额外工作；换来的是打开即读。
- 启动后仍要为“上次退出到这次启动”之间的积压付出一次解析时间，只是不再挡首屏。

## 验证

- `warm-start.test.ts`：定时预热、transcript 通知拉起、shutdown 取消定时器。
- 实测：账本就绪时冷进程首屏 114 ms、热态今日 37 ms；20 MB / 8 文件追加到 idle 约 300 ms（另加 300 ms 去抖）。
