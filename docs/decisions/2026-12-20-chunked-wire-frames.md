# 超大单帧按连接能力分片传输

Status: accepted (2026-12-20)
这不是现状依据；当前行为见 [ARCHITECTURE.md §4](../ARCHITECTURE.md#4-请求与事件) 与 [OPERATIONS.md](../OPERATIONS.md#运行态-spool连接队列与恢复)。

## 问题

上一轮已经把 `hello` / `run_snapshot` 的回放内容按整帧预算裁剪，并让协商 `resync` 的连接在查看其它会话时裁剪可恢复的 run 帧；但当前连接上的单次实时广播帧本身仍可能超过 `/ws` outbound 硬上限（默认 4 MiB）。客户端允许发送 10 MiB 自由文本，按最坏 JSON 转义 6 字节/码元回显可达约 60 MiB；`queue_state` 或 `hello.queues` 聚合多条排队文本可超过 100 MiB；`tool_input`、`block_started`、`block_delta`、`local_output`、`side_delta`、`notice`、审批/权限输入等也没有统一的单帧上限。超过硬上限时连接被 4003/1013 断开一次并重连；对 `queue_state`、`hello.queues` 这类每次重连都会再次收到的超大全局帧，会形成连上即断的循环。

## 决定

- **在传输层做能力协商的通用帧分片，不改写任何消息内容与语义。** 前端建立 `/ws` 连接时在升级 query 声明 `capabilities=frame_chunks`；旧服务端只读取 `ticket` 并忽略未知 query。新服务端在连接建立时即解析并白名单过滤 query 能力（保证握手 `hello` 尚未进入 `client_state` 时就能分片），`hello.capabilities` 同时列出 `resync` 与 `frame_chunks`；`client_state.capabilities` 与升级 query 声明取并集，避免页面只声明 `['resync']` 时丢掉 `frame_chunks`。新客户端不把 `frame_chunks` 放进 `client_state.capabilities`，因此旧服务端的白名单不会拒绝整帧 `client_state` 而丢失 `viewingOnly`/`sessionId`。
- **协议**：新增 `frame_chunk { id, index, count, data }` 线缆帧，不属于 `ServerMsg`，不进入 `scopeOfFrame` / `handleServerMessage`。`packages/protocol/src/frame-chunks.ts` 提供纯校验与重组状态机：`id` 非空且 ≤64、`index`/`count` 为安全整数且 `0 <= index < count`、`data` 为字符串；`index === 0` 可重启组装并丢弃旧片，后续必须 id/count 一致且严格按序；完成时拼接原始 JSON 文本。客户端 `web/src/connectionController.ts` 在 `JSON.parse` 前重组完整 JSON，再走原有 `ping`/`pong`/`handlerRef` 路径；每个 socket 闭包独立维护组装状态，分片到达同样刷新 `lastSeenRef` 并 `clearProbe()`，非法/乱序/越界帧丢弃当前组装且绝不落到消息处理器。客户端只保留高于引擎单字符串最大长度的极端安全上限（512 MiB 码元），不会拒绝任何可序列化发送的合法帧。
- **服务端出站分片**：只有协商了 `frame_chunks` 且逻辑 payload 字节超过 `hardLimitBytes` 的帧才分片；片预算 `chunkBudgetBytes = min(256 KiB, floor(hardLimitBytes / 4))`，且必须 ≥2 KiB，否则保持旧路径。每片最多 `maxChars = max(1, floor((chunkBudgetBytes - 512) / 6))` 个 UTF-16 码元，按 `payload.slice(...)` 切片；JSON 转义最坏 6 字节/码元，因此每片线缆编码字节 ≤ `chunkBudgetBytes`。`id` 用连接内递增短 id（`f${n}`），`count = max(1, ceil(payload.length / maxChars))`；代理对/孤立代理项/控制字符按 UTF-16 切片后由 JSON 字符串往返精确还原。逻辑帧不设固定大小上限，`queue_state`/`hello.queues` 等聚合帧也可完整送达。每片等上一片 `send` 回调后再发下一片，保证同一逻辑帧连续且不穿插；全部发完才触发 `onSent`、释放预算并继续下一个队列条目。
- **共享分片缓冲预算**：每连接一份 `FragmentBufferBudget`，同时覆盖 outbound 队列与 resync `pendingBroadcast`。最多 2 个分片逻辑帧（`entries` ≤2）；存在任一分片帧时，尚未开始发送的分片 payload 字节合计（`waitingBytes`）≤64 MiB；`entries === 0` 时允许单个任意大小帧（保证超大聚合帧可发送，不被任意逻辑上限阻断）。准入在入队/入暂存的当时判定：`entries >= 2` 或 `entries >= 1 && waitingBytes + bytes > 64 MiB` 立即按现有 `closeSlow('bytes')` 硬关，不拖到 flush。正在发送的当前帧调用 `markStarted` 后不再计入 `waitingBytes`；完成、发送错误、`close()`、`hardClose()`、resync 暂存取消/清空时释放且幂等。resync flush 通过 `enqueueAdmitted` 把已准入额度随条目转入 outbound，不重复检查或二次准入，避免 flush 时误关。分片帧不计入普通 backlog 的硬字节/帧限制与 `pendingBytes`，普通帧仍按现有 4 MiB / 4096 帧限制。
- **合并与恢复**：`block_delta` 高水位合并不会并入大帧条目；合并后的字节若超过硬上限则跳过合并、按单独条目走普通/大帧规则入队，不因合并分支误杀。resync 期间暂存的大帧仍由 `heldBy` 保证在 commit/error/cancel 后按原顺序送达；旧的 `run_resync` 分片协议不变，其 192 KiB 原始块在默认硬上限下仍为普通帧（测试或部署调小硬上限时若超过则同样走传输层分片，语义不变）。未协商 `frame_chunks` 的旧客户端保持既有溢出断开路径。
- **统计与终端**：`queues.hub` 的 outbound `queuedBytes`/`queuedFrames`/峰值仍按逻辑条目统计（大帧按完整 payload 字节计），`broadcasts/broadcastFrames/broadcastBytes` 也仍为逻辑广播；线缆帧数会更多。已核对 `/ws/term` 发送路径只有终端网关的 outbound 队列，PTY 读取块单帧 ≤64 KiB（最坏转义约 384 KiB），attach 回放来自 256 KiB 环形缓冲（最坏转义约 1.5 MiB），低于默认 4 MiB 硬上限，不在本次分片范围。

## 考虑过的方案

- **提高 outbound 硬上限或不设上限**：慢连接/多窗口 jitter 下内存与缓冲会随单帧无界放大，只是把断开阈值推迟；大帧仍可反复触发溢出。
- **截断超大单帧或按消息类型特殊裁剪**：会改写工具结果、决策正文、排队文本等展示语义，且需要覆盖所有 `ServerMsg` 类型与聚合帧，破坏「不改内容」契约；不采用。
- **复用 `run_resync` 或为每种大消息新增恢复协议**：`run_resync` 只覆盖活动 run 的完整状态，无法承载 `hello`/`queue_state`/会话级帧；为每种消息再建恢复通道会扩大协议面并产生第二套恢复语义。
- **给逻辑帧设固定大小上限**：`queue_state`、`hello.queues` 等合法聚合帧可能超过任何固定上限，仍会回到「连上即断」循环；因此改为共享内存预算约束并发分片帧，而不是限制单帧业务大小。
- **outbound 与 resync 暂存各自独立预算**：合计最多 4 个大帧且 flush 时可能才发现超限而误硬关；改为每连接共享一份预算，并在准入时一次判定。
- **把分片放在业务层或摘要/压缩**：需要所有消息生产者配合并改变解码路径；传输层统一分片只需连接层与客户端 `ws.ts` 变化，所有 `ServerMsg` 行为和幂等/去重语义保持不变。

## 代价

- 慢连接仍可能因两个分片帧、等待分片 payload 超过 64 MiB 或普通 backlog 超过 4 MiB / 4096 帧被 4003/1013 断开，重连后由现有 `hello`/`run_resync`/详情恢复；未声明能力的旧客户端对超大单帧仍会断开。
- 每连接内存上界约等于「一个正在发送的逻辑帧（广播 payload 字符串可在连接间共享）+ 最多 64 MiB 等待分片 payload + 4 MiB 普通 backlog」；客户端重组期间持有完整逻辑 payload，直到交给 `JSON.parse`。超大帧会把完整 payload 保留到发送完成。
- 分片与逐片确认增加线缆帧数与回调次数（片 ≤256 KiB），大帧发送期间后方普通帧排队但字节仍受 4 MiB 限制；`queues.hub` 的字节/帧是逻辑口径，不能直接当线缆流量看。
- 极端弱网下单片 256 KiB 超过约 50 秒无任何帧仍可能触发客户端死连接探测；正常链路与现有心跳不受影响。

## 验证

- 协议单测：`tests/unit/frame-chunks.test.ts` 覆盖按序/单帧重组、代理对/孤立代理项/控制字符/中文、index 0 重启、乱序/换 id/非法字段/超限拒绝与安全上限。
- 出站队列单测：`server/src/ws/outbound.test.ts` 覆盖能力分片、每片线缆字节（含最坏转义）、`onSent` 时序与后续条目顺序、旧客户端/过小上限路径、无固定逻辑帧上限与安全整数证明、共享预算准入/等待字节/释放/重开、`enqueueAdmitted` 转移、`block_delta` 与 large 互不合并。
- Hub 单测与真实 WebSocket 集成：`server/src/ws/hub-large-frame.test.ts` 覆盖共享预算跨 outbound/resync 暂存、暂存大帧不占 `pendingBytes`、commit/supersede/error flush 不误关、普通 backlog 溢出；`server/src/ws/hub-large-frame-ws.test.ts` 覆盖默认 4 MiB 上限下 >4 MiB 广播重组、query 能力与 `client_state` 并集、旧客户端仍 4003、>64 MiB 的 `hello.queues`/`queue_state` 送达与重连不循环；`parse-client-message.test.ts` 与 `auth.test.ts` 覆盖能力白名单与升级 query 兼容。
- 浏览器 e2e：`tests/e2e/ws-resync.spec.ts` 通过 `routeWebSocket` 发送分片 resync 回复并断言页面重组后显示、非法/错序 `frame_chunk` 丢弃不重连。
- 真实验证：`pnpm verify`、相关 server 测试/单测、`pnpm deadcode`，以及隔离状态目录下真实服务端/WebSocket 客户端验证（>4 MiB 单帧、>64 MiB 聚合帧逐字节一致、每片线缆字节低于硬上限、旧客户端行为不变）。
