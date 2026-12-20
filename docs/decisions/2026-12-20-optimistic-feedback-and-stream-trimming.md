# 会话操作乐观反馈与后台 run 帧裁剪

Status: accepted (2026-12-20)
这不是现状依据；当前行为见 [ARCHITECTURE.md §4](../ARCHITECTURE.md#4-请求与事件)、[ARCHITECTURE.md §8](../ARCHITECTURE.md#8-客户端) 与 [PERF.md](../PERF.md)。

## 问题

会话写操作（置顶、已读/未读、等待确认、归档、重命名、模型、effort、移动到置顶/分区/项目）与侧栏偏好写入都要等服务端响应和刷新才在界面生效，慢盘或主线程繁忙时点击后长时间无变化，还会出现按钮弹回再变、侧栏行跳动；多窗口下权威刷新与本地乐观状态互相覆盖，旧快照会把刚做的操作翻回去。服务端状态写路径每请求解析两次摘要、同步读写状态文件并触发读模型持久化，阻塞事件循环；多窗口观看一个会话时，其它窗口的后台 run 仍持续推流文本与工具增量，浪费带宽与渲染。

## 决定

- **每会话写队列 + sticky overlay**：pin/unread/waiting-ack/archive/rename/model/effort/move 点击即把目标值写入 sticky overlay 并显示在权威行 `serverRows` 之上，按会话串行发送请求；发送时读取当刻权威行/显示行构造请求。成功以服务端返回行/字段确认并清 sticky（无行载荷的 move 仅用本地 patch 确认，后续权威刷新收敛）；失败写回发送前捕获的 restore 值并提示，404 移除本地状态。同键等待中的 intent 被新 intent 替换，进行中结果不覆盖更新的本地意图。
- **权威与 overlay 分离**：服务端列表/增量只写 `serverRows`；若结果与 sticky 冲突（缓存旧值或别的窗口写入到达）记 `stickyBlockedIds` 并立即重取一次，重取仍不匹配时保留本地 sticky 直到请求结束，避免旧响应造成界面闪回。pending 仅以 `pendingSessionOps` 状态体现，不新增状态墙或弹窗。
- **偏好写统一入口与 ticket**：pin/move 等同时返回偏好快照的命令走统一入口，乐观快照、命令响应、广播与失败重取按 preference epoch/revision 与 ticket 结算；非 command 来源在写进行中延后，避免旧快照覆盖新操作。重取失败时恢复到最近一次服务器确认的账号（不恢复其他失败 ticket 的乐观值），若期间已应用更新的服务器快照则跳过恢复；ticket 的恢复条件不依赖 seq 是否最新，避免已结束的被动 ticket 阻断回滚。侧栏 undo 序号与 preference ticket 分开，互不消耗。
- **服务端写路径单次解析与异步落盘**：状态写前解析一次摘要 base（池模式只取 summary），写后只合并动态快照，不再为响应二次解析；状态文件在文件锁内异步读、异步原子写（临时文件 + rename，成功后才更新 store/hash/version），同值写入跳过。读模型对纯会话元数据只做 metadata-only 通知（标记变更 id、刷新可见性、合批广播），不脏投影、不写读模型；`/sessions` 与 `/sessions/changes` 在读取时叠加状态。
- **按能力协商裁剪后台 run 帧**：`viewingOnly` 连接且声明 `capabilities: ['resync']` 时，本连接发起的 run 切到未查看会话后，只继续收到 `local_output`，其余可恢复 run 帧（`user_item`、`assistant_started`、`block_started`、`block_delta`、`tool_input`、`tool_result`、`notice`、`background_tasks`）裁剪不投递；切回时通过 `run_snapshot` + `run_resync` 恢复。未协商 `resync` 的旧客户端以及未声明 `viewingOnly` 的连接保持全量推送；`local_output` 与全部 global/决策帧不裁剪；draft（`sessionId: null`）不裁剪。
- **`local_output` 本地保留**：客户端把 `local_output` 生成的提示行标 `local: true`，本地合并与 resync 后保留这些提示行，避免裁剪后的后台完成/错误提示在切回时丢失。

## 考虑过的方案

- **等服务端响应/广播再更新 UI（不做乐观写）**：实现简单但交互延迟无法消除，尤其慢盘与多窗口下明显；不采用。
- **直接把乐观状态写进权威行或不区分 serverRows**：每次刷新都要推测哪些字段是本地意图，旧响应与跨窗口写入容易覆盖或回退；sticky overlay + blocked 重取能明确区分事实与意图，不采用。
- **写后重新向服务端确认再渲染结果**：会多一次往返且仍然无法解决请求期间的界面滞后；成功以服务端响应为准、失败回滚已足够，不采用。
- **偏好写做字段级差分/服务端再合批**：协议与并发语义复杂，命令本身返回偏好快照，按 revision/ticket 去重即可覆盖多窗口与广播回声；不做差分或服务端合批。
- **裁剪所有后台 run 帧（含 `local_output`）或按空闲时间裁剪**：会让后台完成/错误提示与本地状态静默丢失，或引入难以推理的时间阈值；只裁可从快照 + resync 完整恢复的帧，保留 `local_output` 与全局帧。
- **服务端直接裁未协商 `resync` 的连接**：旧客户端无法 resync，裁剪后切回会缺内容；只在能力协商后启用，旧行为不变。
- **保留读模型元数据写入或写后同步落盘**：元数据在 `~/.hermit-ai` 状态文件已有唯一事实源，再写投影只会放大 I/O 与失效范围；同步落盘阻塞主线程；改为单次解析、异步落盘与 metadata-only 通知。

## 代价

- 乐观状态与权威行并存，需要维护 `serverRows`/sticky/`stickyBlockedIds` 与请求串行队列；出现冲突时会多一次重取请求。
- 后台未查看会话的 run 事件在服务端不再为该连接投递，切换回来要先经 `run_snapshot` 与 `run_resync` 才能看到完整增量；极短切回可能有短暂加载状态，由快照与既有本地状态兜底。
- 状态落盘改为异步后响应仍保证不早于落盘，但不再阻塞事件循环；调用方需等待 Promise，既有测试中依赖同步完成顺序的断言需按新时序调整。
- 未协商 `resync` 的旧客户端与 `local_output` 仍保留原推送量，裁剪收益只覆盖现代客户端。

## 验证

- 客户端单测：`tests/unit/optimisticSessionMutations.test.ts`（队列串行、替换/去重、成功/失败/404/rollback、sticky 与 blocked 重取、偏好 ticket、冷启动缓存行自动已读的 `at` 回退）、`tests/unit/preferenceOrder.test.ts`（含失败重取同 revision 接受）、`tests/unit/preferenceSync.test.ts`（失败重取同 revision 回滚、写失败且偏好重取失败时恢复服务器确认基线、更新乐观写优先、更高 revision 快照不被拒绝的重取覆盖、被动 ticket 推进 seq 后仍回滚）、`tests/unit/sidebarOptimistic.test.ts`、`tests/unit/run-resync.test.ts`（`local_output` 本地标记与 resync 保留）。
- 服务端单测：`server/src/http/state-write-responses.test.ts`（无池/池命中/池未命中六路由响应、字段保留与剥离、错误与 no-op、base 解析次数、`systemPrompt` 按会话后端一致合并、unread 匹配失败时返回并发写入后的当前行）、`route-parser-spy.test.ts`（状态写 `getSession` 2→1）、`app-state.test.ts`（异步落盘、单次序列化、同值 no-op）、`read-model/lifecycle.test.ts` 与 `store-integration.test.ts`（metadata-only 通知不脏投影、不写读模型）、`sessions-projection.test.ts`（列表/增量叠加状态）、`sidebar-commands.test.ts`（分区 id 快路径）。
- WS：`server/src/ws/hub.test.ts` 能力矩阵（协商 `resync` 的 owner 不观看时裁剪 8 类可恢复帧，`local_output`/`turn_end`/`permission_request`/`session_activity`/全局帧照收，draft 首帧与后续帧照收，切回收到 `run_snapshot` 并恢复，`run_removed` 清理）与 `session-scope.test.ts` 白名单；`scripts/perf-multi-window.mjs` 模拟客户端声明 `resync`。
- e2e：`tests/e2e/optimistic-feedback.spec.ts` 覆盖乐观置顶的 pending 标记与失败回滚、跨窗口置顶、侧栏排序命令写失败且偏好重取也失败时回滚、右键菜单标记未读的乐观指示与失败回滚（并验证解除拦截后成功确认保留）、行内归档操作点击后行立即消失且失败后恢复并提示、右键「移至」把会话移入分区时行立即出现在目标分区并带 pending 且命令失败后回到原项目并提示；用例避开置顶区块：原有置顶用例只在非置顶区块选空闲行，新增三条限定在项目区块的空闲且非当前行；结束或 `finally` 中恢复未读/归档状态、删除临时分区，避免污染共享沙箱的置顶样本与后续 spec。该 spec 与 `sidebar-virtual.spec.ts` 已在隔离沙箱顺序运行通过。
