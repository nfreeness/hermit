# 会话尾窗口首帧即最新

Status: accepted (2026-12-21)

这不是现状依据；当前行为见 [docs/ARCHITECTURE.md](../ARCHITECTURE.md#6-会话读取) 与 [docs/PERF.md](../PERF.md)。

## 问题

手机或网页打开有未读的历史会话时，先画出旧缓存或整页加载，最新回复要等完整转录在 worker 冷解析后才出现；无缓存/无投影的历史会话即使未读也长期停在「加载会话…」。根因是列表摘要与详情正文两条来源：打开路径先渲染未验证旧缓存，再走完整解析或旧分页，网络和解析都发生在首帧之后；大文件叠加 worker 空闲回收后冷解析更慢。

## 决定

- 服务端为可列出会话维护有界的同源头窗口投影，`session_tail` 通过 watch 推送；与完整详情共用窗口/转换逻辑，内容版本由文件身份、解析器与投影 schema 组成，登记在独立 epoch 时钟上只增不改。
- 投影边界与记账一致：`session_tails` 只存窗口、按最新优先拟合进 48 KiB 的 partial 元数据与活跃分支的完整 turn id 摘要，`staticBytes`/`tail_bytes` 是逻辑 JSON 字节且单条 ≤704 KiB；完整元数据只在 `metadata=complete` 补齐后写 `session_tail_meta`（≤1 MiB/版本）与独立 16 MiB 元数据缓存，不混入投影或内存账本。投影内存、元数据内存、SQLite tail 与 SQLite meta 四本账各自按实际字节淘汰；启动恢复同样执行 16 MiB LRU 淘汰并保留行供懒加载；schema 5 起尾投影以 zstd 压缩 BLOB 落盘（现状见 [2026-12-25-session-tail-zstd-schema5.md](2026-12-25-session-tail-zstd-schema5.md)），打开旧 schema 保留会话记录并重建空尾表，损坏/超限行启动清理。
- 大文件首次打开走独立 4 MiB 后缀有界读并认证等价比；认证不了才回退 worker 完整解析。后台回填同样先试有界读。
- 元数据与正文解耦：首帧只带最新优先的有界 partial（只对显式 opt-in 客户端），完整元数据按版本后台 single-flight 补齐，不阻塞首屏；旧客户端与完整详情契约仍要求完整元数据。
- HTTP 详情每次重试都按当前 attempt 读取回合用时，前后比较文件、子代理与用时快照后才登记内容版本；worker 详情去重键包含这些快照证据，文件/子代理变化不复用旧快照的在途任务。
- 未读在尾窗口就绪后暴露；目标回合存在性凭完整 turn id 摘要判三态（`present`/`absent`/`unknown`），48 KiB 省略的回合仍可立即命中，rewind 或重启对账凭摘要证否；可见查看者打开会话按 epoch CAS 取消 pending，隐藏连接不取消也不作为 tail watcher 投递，手动未读不由服务端随可见性清除。客户端未读门控要求已确认同 epoch 内容顺序或 skip 释放，避免「列表有未读、打开却先看到旧消息」。
- 客户端保留单缓存并增加版本化尾段，按 `contentOrder`/`stateOrder` 调和所有来源；watch 从列表派生，active/未读/置顶/最近优先。版本化缓存或内存可先画（未确认标记 `unconfirmed`），未确认时不暴露未读、不清未读也不自动已读，确认后调和；单变体、turn 单元与覆盖式确认的后续取舍见 [2026-12-25-session-tail-single-window.md](2026-12-25-session-tail-single-window.md)。

## 考虑过的方案

- 只优化客户端缓存：无法覆盖从未打开、缓存被淘汰的历史会话，也不能解决旧缓存先闪出。
- 打开时直接请求全量详情并等解析：首帧仍受完整解析与传输影响，大文件/冷 worker 下无法保证。
- 服务端另存一份对话副本或改写 transcript：违反 transcript 只读与单一事实源；尾投影只缓存从 transcript 派生且可随时重建的窗口。

## 代价

服务端增加有界 ring/尾投影内存与 SQLite 预算、读者边界与后台元数据解析（有单任务/可取消/不落盘上限）、epoch 时钟文件与启动清理；协议与客户端增加版本字段、partial 元数据 opt-in、未读 pending 与门控状态。旧服务端/旧客户端走能力降级，首帧保证仅在双方支持尾能力且在线时成立。

## 验证

- 服务端：`tail-projection.test.ts`、`bounded-tail.test.ts`、`detail-version.test.ts`、`detail-clock.test.ts`、`tail-fallback.test.ts`、`unread-tail.test.ts`、`detail-durations.test.ts`、`interactive-pool.test.ts` 与 `pnpm -C server test`。
- Web：`tests/unit/sessionTail.test.ts`、`tests/unit/sessionCacheTail.test.ts`，以及打开未读/历史会话的 E2E。
- 性能：`scripts/perf-budget.mjs` 与 `tests/perf/perf-budgets.json` 的 workload/mobile/soak 指标预算。
