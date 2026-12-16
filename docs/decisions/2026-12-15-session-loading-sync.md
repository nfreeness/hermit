# 会话列表与实时流按需传输

Status: accepted (2026-12-15)
这不是现状依据；当前行为见 [ARCHITECTURE.md](../ARCHITECTURE.md#4-请求与事件) 与 [DESKTOP-REMOTE.md](../DESKTOP-REMOTE.md#浏览器缓存)。

## 问题

手机通过维链路打开 Hermit 时，加载慢主要来自传输而不是解析：

1. `GET /api/sessions` 每次返回全部会话的完整摘要（含详情字段与完整 preview）。两千个会话约 2.4 MB 原始 / 400 KB gzip，首屏必须等它下完。
2. 任何会话变化（后台回合、置顶、已读）都触发一次全量 `sessions_changed` 刷新，手机再次下载整份列表。
3. `/ws` 的高频 run / 会话帧广播给所有连接；窗口只是看着另一个会话，也在接收无关的流式增量。
4. 列表缓存每次刷新都整份重写 IndexedDB。

## 决定

**列表、增量与实时流都只传输当前需要的数据，新协议全部为可选能力。**

- 列表 `GET /api/sessions?compact=1` 省略 `context`/`goal`/`lastTurnId`，`preview` 截到 80 字；不带 `compact` 保留完整摘要兼容旧客户端。响应头 `X-Hermit-Sessions-Revision` 与广播 revision 同源。
- `POST /api/sessions/changes { ids }` 返回点名会话的最新摘要、已不存在的 id 以及同一修订的项目列表，单次最多 500 个；客户端把 120ms 内的 `sessions_changed` 合并成一次请求，空 ids、超过 400 个、索引构建中或请求失败/400/404/5xx 时退回全量刷新（旧服务端 404 后本页直接走全量）。增量或本地修改后清空列表 ETag，避免条件 GET 的 304 保留过期内存列表。
- Web 端上报 `client_state { viewingOnly: true }` 订阅按会话过滤的流；服务端只转发当前查看会话的 run/会话帧，本连接发起的 run 仍持续推送（包括尚未落盘的 draft，首帧前按预分配 run id 归属；interject 只认领实际返回的 run，不认领请求里的 `runId`）。切换到有活动 run 的会话时补发 `run_snapshot` 追赶，客户端按 item id 与已有 run 合并（保留前置 items，弥补有界事件日志的裁剪）；服务端快照始终带起始提示词以及事件日志之外维护的 `tasks`/`permissions`/`questions`/`approvals`、成本与 `aborted`，客户端在快照未给出这些字段时保留已有状态。全局帧继续广播。
- 增量/删除引起的列表缓存写入与详情增量一样合并到 30 秒窗口，`pagehide` 或转后台立即冲刷；全量刷新仍立即写入。列表写入串成一条带缓存 epoch 的单写者链，立即写取消待写定时器，令牌切换的清空接在链后，保证最新快照获胜。
- 服务端 revision 是列表权威：客户端记录最近应用的 revision，丢弃过期响应并重试；本地乐观修改/删除以 overlay 在新响应上重放，直到服务端确认或撤除；`hello.revision` 回退时重置 epoch 与 overlay。
- 服务端为 live Hermit run 派生轻量 `SessionActivity`（含等待用户/模型/后台/唤醒），不作为全量 item/token 流推送。`session_activity` 为全局帧，普通步骤按会话约 1.2 秒节流、相同签名去重，终态/清空立即发送；列表、增量与详情摘要用 live activity 覆盖 transcript 推导值。客户端只对本连接发起的 run 用本地计算（快照/重连不会把其他窗口的 run 当成自己的流）；活动帧不推进列表 revision，列表/增量合并按请求开始时的活动时钟保留请求期间到达的帧值（含清空），避免旧响应回滚步骤。
- 排队消息保存预分配的 run id，跨 interject 排队或 `queue_send_now` 启动时由原连接保持归属；draft 排队项被更早队列项抢先启动时不误认领也不误释放。快照携带最近一次 `context_update`，客户端在 `hello` 与 `run_snapshot` 时水合并发使用量。

协议只做加法：旧客户端不带 `compact` 拿到完整摘要，不发 `viewingOnly` 继续收到全部帧，也不依赖新接口；旧服务端忽略 `viewingOnly` 而继续推送全部帧。独立维护的移动端前端接入增量列表与按会话流时，需要主动使用这三项能力。

## 考虑过的方案

- **把完整摘要继续全量下发，只优化解析/缓存**：wire bytes 与每次广播的重复下载不变，在蜂窝或 Tailscale 上仍慢。否决。
- **用游标/修订号做完整分页同步（since=revision）**：需要服务端保存变更日志并处理乱序、断线与历史变更，复杂度远高于收益；点名 id 的增量查询直接复用读模型投影，无额外状态。否决。
- **推送带完整摘要的 `sessions_changed` 帧**：所有连接都会收到所有会话摘要，广播体变大且仍无法覆盖未连接的这段时间；客户端按需拉取更小也更简单。否决。
- **服务端不按会话过滤，客户端丢弃无关帧**：流量和序列化开销仍在手机链路上，服务器也无法省掉为每个连接发送的带宽。否决。

## 代价

- 客户端多一条增量合并与失败回退全量路径，需保证 ETag、缓存和本地乐观更新一致。
- 旧服务端不识别 `compact` 时会返回完整列表，新 Web 仍能工作；但仍需遵守「先全量、后增量」的回退边界（空 ids / >400 / 构建中）。
- 切换会话后依赖 `run_snapshot` 补课；快照只含活动 run，不替代 `hello` 与详情拉取。

## 验证

- 单测：`server/src/http/sessions-sync.test.ts`、`server/src/ws/session-scope.test.ts`、`server/src/ws/hub.test.ts`、`server/src/agent/run-activity.test.ts`、`server/src/agent/run-manager.test.ts`、`tests/unit/sessionListSync.test.ts`、`tests/unit/sessionCache.test.ts`、`tests/unit/run-snapshot.test.ts`、`tests/unit/current-step.test.ts`。
- 2000 会话基准（`tmp/bench/bench.mjs`，不入库）：列表 gzip 从 402,423 降到 217,610 字节；4 次后台变更从 4 次全量 `/api/sessions`（1,613,085 字节）变为 4 次 `/api/sessions/changes`（5,923 字节），无全量请求。
- UI（Playwright，2000 语料）：桌面浅/深色与 390px 手机布局正常打开会话；置顶触发一次 `POST /api/sessions/changes` 并出现置顶分组，期间无 `/api/sessions` 请求。
