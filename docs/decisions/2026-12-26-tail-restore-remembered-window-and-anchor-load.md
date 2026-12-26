# 切回会话合并 remembered 尾窗，并按锚点有界恢复

Status: accepted (2026-12-26)

这不是现状依据；当前行为见 [docs/ARCHITECTURE.md](../ARCHITECTURE.md#6-会话读取)、[docs/DESKTOP-REMOTE.md](../DESKTOP-REMOTE.md#浏览器缓存) 与 [docs/CONVERSATION-INTEGRITY.md](../CONVERSATION-INTEGRITY.md#44-过程显示的三层)。

## 问题

- tail 模式切回会话时，`applyTailRecordToActive` 在同一会话的 transcript 尚未物化或仍是上一会话时退化为整窗尾记录，忽略 `memoryRef` 已经加载过的旧页；tail 选择分支与 `shownDetail` 也先取 `tailRecordDetail`。用户切走再切回，只剩当前尾窗的几行，已经加载过的早期历史「消失」，只能刷新。
- 阅读位置只在当前窗口内按行锚点恢复；锚点在窗外时最多等 5 帧后直接清掉 `sessionView` 并回到底部。长会话切回后悬浮导航只剩尾部几条用户消息，滚回顶部又重新出现，位置和已有历史都不可靠。
- 恢复期间如果服务端推送 tail 帧，客户端把任何整窗替换都取消恢复并当成耗尽；尤其实时写入后的 `metadataPartial` tail 帧会替换窗口并让旧游标失效，在途旧页合不上，被误判为锚点不存在，结果清记录、回底。
- 旧实现把旧页加载、静默预取、恢复和 tail 刷新混在一起：以 `pendingOlder` 消费的路径被恢复门控拒绝会死锁，页预算只在预取上生效，失败/预算耗尽没有重试入口。

## 决定

- **统一 tail 合入入口**：所有 tail 路径（选择分支的 `confirmed`/`existing`/`cacheRead`、`applyTailFrame`、metadata complete、`applyTailRecordToActive`）都按同一函数取 base 并合入：
  - base 优先级：同会话已物化的 transcript 窗口 > `memoryRef` > 无。`shownDetail` 顺序为当前 transcript 合并窗口 > `memoryRef` > `tailRecordDetail`。
  - `applyTailRecordToActive` 的同键早退只在 base 已物化为当前 transcript、`detailRef` 与合并结果一致时生效；否则照常合入并更新 `detailRef`/`loadingDetail`/`windowEpoch`，切回时 remembered 窗口立即恢复。
  - 保留前缀的条件：incoming 非 `metadataPartial`、有可验证 `turns`、无 `reset`/`historyTruncated`、base 未 `historyTruncated`，且 base 的 `lastTurnId` 仍在 incoming `turns` 中；满足且已加载游标在 base 中可定位才保留旧前缀与旧 `before`/`hasMoreBefore`（`kind: 'merged'`）。`metadataPartial`、缺失 `turns` 或不满足分支校验时整窗替换（`fresh`/`replaced`），不把旧分支前缀拼到新历史上。
  - 合并后的历史窗口只写 `memoryRef` 与 transcript 分块缓存（`scheduleCachedTranscript`，遵守 `hasMoreBefore && !before` 不写规则）；绝不把客户端拼出的旧页写进服务端版本 CAS 的 `tail-segments`。
- **阅读位置与有界恢复**：阅读位置存内存 `viewState`（每会话行锚点 `t:`/`i:`/`m:` 与偏移，只在真实读者移动时更新）。切回时锚点已在窗口内直接落位；锚点在窗外且 `hasMoreBefore` 为真时：
  - 用临时 `olderAnchor`（TTL 120s）锚定恢复开始时的视口，prepend 时由既有补偿保持视口不跳；由 `historyLoad.ts` 纯控制流分页（`loadHistoryToTarget`），由 `sessions.ts` 单飞 `loadToTarget` 持有取消与合入；单次预算 6 页/1200 行且窗口总量不超过 `WINDOW_ROWS`，每页经 `mergeOlderPage` 合入并写缓存。
  - `found` 按锚点落位；`budget`/`failed` 释放恢复门控但保留 `sessionView` 与当前窗口，顶部显示非阻塞状态条与「继续加载」，重试从当前游标继续；只有 `exhausted`（`hasMoreBefore=false`、404、`reset`/分支切换、服务端确认游标耗尽）才清 `sessionView` 并回底。
  - 读者真实滚动、发送、回底、切会话立即取消恢复、丢弃在途页并清提示；恢复门控期间暂停普通 `evaluateOlder` 与静默预取，提示存在时也不自动重发。
- **与 tail 帧并发**：前缀保留型 `merged` tail 帧不递增 `windowEpoch`、不清恢复、不重置预算，下一页读取最新游标；`metadataPartial`/缺失 `turns` 引起的整窗替换不代表历史失效，恢复继续，`mergeOlderPage` 发现游标已变时丢弃旧页并按最新游标重取（页预算照常计入）；只有可证明的分支切换/`reset`/截断替换才 `cancelLoadToTarget('reset')`，非 `found` 映射为 `exhausted`。
- **日志**：每次恢复尝试结束记一次客户端 `session_restore_stopped`（info，`reason`/`pages`/`rows`/`budgetPages`/`budgetRows`），不记锚点文本、正文或载荷；同步客户端日志白名单。

## 考虑过的方案

- 锚点不在窗口就清 `sessionView` 回底（旧行为）：切回长会话就丢阅读位置，悬浮导航和滚动都只看到尾窗，需要刷新才恢复历史。
- 切回时直接 `loadFull` 拉整段：长会话载荷与内存无界，绕过既有 400 行/1 MB 页预算，慢网下阻塞首帧，也不符合 tail 窗口的打开时序。
- 无条件把 tail 帧合进 base：不验证分支/截断/metadata partial 时会把旧分支或压缩前的行拼到新历史上，产生源文件里不存在的对话。
- 任何整窗替换都取消恢复并当成耗尽：`metadataPartial` tail 帧在实时写入后很常见，会把仍在进行的恢复打断并清掉阅读位置与历史，本次 e2e 已复现。
- 把像素偏移或位置持久化到 sessionStorage：离屏行是占位高度，折叠、旧页 prepend、加载更多都会让同一像素指向别的内容；跨刷新/重启从最新一行开始仍是明确产品语义，不需要改成持久化。

## 代价

- 切回很远的历史位置最多先发 6 次有界分页请求才能落位；预算耗尽或失败时用户看到非阻塞提示与重试，而不是无限等待或悄悄回底。
- `metadataPartial` 或缺失 `turns` 的 tail 帧会暂时把当前窗口收窄到新尾窗（不保留旧前缀）；若恢复页此时在途，会多一次按新游标的分页请求，页数计入同一预算；需要旧前缀时由后续恢复页或下一次完整 tail 帧补齐。
- 只修复客户端窗口合入与恢复，不改变服务端 `tail-segments` 缓存和协议；冷启动仍不读取 history 分块缓存来拼 tail 窗口。
- 恢复锚点所在行若已被服务端删除/压缩，只有收到 `reset`/分支/截断、404 或确认无更早历史才判耗尽并回底；在此之前保留窗口与记录等待重试。
- 新增一条必需客户端日志事件与 CSS 状态条堆叠规则；CSS 改动同步到导出资源构建产物。

## 验证

- 单测：`tests/unit/historyLoad.test.ts`（五类结果、预算、取消、旧游标重取）、`tests/unit/sessionTail.test.ts`（尾窗合入 base 优先级、分支/partial 校验、`tailReplacementInvalidatesHistory`）、`tests/unit/transcriptPage.test.ts`、`tests/unit/tailInvariants.test.ts`（日志白名单与不变上界）、`tests/unit/sessionOpen.test.ts`。
- e2e：`tests/e2e/history-restore.spec.ts`（隔离 server + 真实 tail 能力；合入 remembered 窗口、预算重试、失败重试、确认耗尽回底、切会话取消、恢复中 tail 帧继续且保留新尾行），以及既有滚动/尾刷新/打开降级 e2e 回归。
- 全量：`pnpm build`（CSS 与导出资源）、`pnpm deadcode`、`pnpm verify`；验证记录与截图证据按 `docs/VERIFY.md` 落到主工作区 `artifacts/`。
