# 全会话大纲与悬浮导航跳转

Status: accepted (2026-12-26)

这不是现状依据；当前行为见 [docs/ARCHITECTURE.md](../ARCHITECTURE.md#6-会话读取)、[docs/ARCHITECTURE.md](../ARCHITECTURE.md#8-客户端)、[docs/STATE-MACHINES.md](../STATE-MACHINES.md#142-会话大纲与导航跳转outline-loadaround-messagenav) 与 [docs/CONVERSATION-INTEGRITY.md](../CONVERSATION-INTEGRITY.md#44-过程显示的三层)。

## 问题

- `MessageNav` 把当前 `visibleRows` 当整段会话：切回只有尾窗、跟尾裁剪或跳转替换窗口后 tick 减少；未挂载行的几何被当成 `-∞`，窗口外上下方高亮不成立。
- 跳到窗口外只能 `loadFull` 一次性取整段（`api.session`），长会话载荷与内存无界，绕过既有 400 行/1 MB 页预算，慢网下阻塞首帧，也不符合 tail 首开时序。
- 大纲如果并入 `session_tail` 的 48 KiB 元数据/768 KiB 帧或客户端缓存 schema，会放大已有尾窗字节账本、在助手流式输出时被 `contentOrder` 反复失效，并让客户端拼出的旧页有机会写进服务端版本缓存。

## 决定

- **独立只读投影接口**：新增 `GET /api/sessions/:id/outline`，与详情同鉴权，不改写转录或服务端持久化状态，不进 tail 帧/广播/48 KiB 元数据，不升客户端缓存 schema。`outlineVersion` 只对活动分支可见用户条目（`index/itemId/turnId/preview/hasImages`）做 `[backend, entries]` 的 SHA-256 base64url 摘要；助手正文、工具、用时与 `contentOrder` 不改变版本。分页按从新到旧连续后缀装入，响应 JSON 硬上限 64 KiB、至少一条；`preview` 纯文本按 120 code point/280 UTF-8 字节裁剪不切码点。`cursor` 载版本与 `beforeIndex`，无效/跨版本返回 `200 {reset:true}` 加最新页；`If-None-Match` 命中返回 304。
- **交互 worker 与有界缓存**：大纲作为交互池独立 `outline` job，在 worker 内复用紧凑索引/解析缓存派生，不入 tail 车道；同会话按文件身份 single-flight、断开/切换取消。路由内存缓存最近投影（1 MiB/64 会话 LRU，不写 SQLite/磁盘）；origin 未入列或未落盘的会话返回 `200` 空大纲而非 404。失败记 `outline_read_failed` warn（只含 `sessionId`/`code`）。
- **客户端独立大纲状态**：每会话保存版本、`total`、升序 `items`、`olderCursor`、`loadedCount`、`complete` 与加载状态（全局 LRU 16 会话/2 MiB），打开首屏落定后才取最新页并按 `olderCursor` 单飞自动补齐到 `OUTLINE_AUTO_MAX_ENTRIES=4000`。4000 只是自动预算而非存储截断：`total > 4000` 时顶部显示「加载更早用户消息（还有 N 条）」，显式继续加载追加且不丢已有 tick。仅在首屏落定、`turn_end`、窗口出现大纲未含持久用户行（300ms 去抖合并）、分支/reset/`editFrom`/compaction 与手动重试时刷新；助手流式不触发请求。失败保留已显示大纲、不改 transcript/打开状态，按 `sessionId|reason|code` 去重记 `outline_fetch_failed` warn。
- **合并视图与采样**：tick 输入 = 已加载大纲条目 + 已加载窗口用户行 + live 本地用户行，按 `itemId` 去重、窗口/本地预览优先；窗口替换/裁剪/跟尾只改预览与几何，不增删大纲 tick。DOM 仍最多 80 个采样 tick（保留范围/当前/挂起项），根与 rail 暴露 `data-outline-total`/`data-outline-loaded`；已加载目标沿用既有平滑锚定，窗口外条目按大纲索引相对窗口边界判上下方并正确高亮。
- **双阶段跳转与取消**：窗口上方目标先走切片 B 的共享 `loadToTarget`（单次 6 页/1200 行、窗口 ≤`WINDOW_ROWS`）；有新增行的 `budget` 保留窗口与临时锚点并显示「继续加载到该消息」重试，`failed` 保留窗口并提示重试，`exhausted` 才清 `sessionView` 回底。窗口下方或 `loadToTarget` 无进展/预算不足时走 `loadAround`：`api.sessionPage` 的 `around` 单页窗口整窗替换 transcript/`detailRef`/`memoryRef` 并清旧游标与 `olderAnchor`，遵守 `WINDOW_ROWS` 与不写 `tail-segments`；`reset` 时 `invalidateOutline` 重取大纲并提示「该消息已不存在」，失败保持窗口可重试。新点击取代旧请求，读者滚轮/触摸/翻页键、发送、切会话取消在途跳转；旧响应按会话/序号校验不串会话。结束按 `sessionId|reason|pages|rows|usedAround` 去重记 `outline_jump_stopped` info（不记目标文本/预览）。
- **预算与验证**：`tests/perf/perf-budgets.json` 的 `outline` 固定 `pageMaxBytes: 65536`、`concurrentRequests: 6`、`concurrentOutlineMaxMs: 1000`、`concurrentTailFirstOpenMaxMs: 1000`；服务端/客户端单测与隔离 server e2e 覆盖 API 鉴权/分页/64 KiB/304/reset、长会话 600 条自动补齐与 ≤80 采样、4000 显式继续加载、上下方跳转/预算/around reset/取消/失败重试、live tick/流式不重取/`turn_end` 单次刷新/编辑重发/乐观新会话空大纲去重、并发负载与窄屏 rail 隐藏。

## 考虑过的方案

- **把大纲放进 `session_tail` 元数据/帧**：被 48 KiB 拟合挤占，助手流式输出推动 `contentOrder` 使帧/缓存反复失效，并让已有尾窗字节账本变复杂；会话需要独立版本与分页，不适合塞进尾窗。
- **继续由 `visibleRows` 派生并在窗口外 `loadFull`**：切回/裁剪后丢 tick，窗口外跳转载荷无界并绕过页预算；与切片 B 的有界恢复目标冲突。
- **顶部显式加载与自动补齐共用硬上限 4000 存储**：会让用户永远看不到更早消息，也把「防止首开自动拉太多」和「数据存储上限」混成一件事；自动预算停在 4000 并保留显式继续更清晰。
- **窗口下方目标也逐页 `loadToTarget`**：只向前 prepend 的预算必须跨越巨大行数且会超窗口预算；`around` 单页替换直接给出目标周围窗口，仍受同一 `WINDOW_ROWS` 与内存预算约束。
- **用整文件 `contentOrder` 或 `updatedAt` 当大纲版本**：助手流式输出与工具行会持续改版本导致每轮重复拉取；只对可见用户条目做摘要才能 304 命中且只在用户消息/分支变化时失效。

## 代价

- 切回长会话时首屏落定后会多一次（以及为补齐最多 4000/200 页的）大纲请求；请求低优先级且不入 tail 车道，但网络/worker 极慢时导航会逐步补齐而非一次出现。
- `total > 4000` 的会话首次只显示最新 4000 条与顶部剩余提示，更早条目需用户显式加载；DOM 采样仍最多 80 个 tick，不是每个条目都有独立 DOM 节点。
- 窗口上方远距跳转遇到预算耗尽需用户再点「继续加载到该消息」；窗口下方/回退 `around` 会整窗替换已加载历史，原本向上翻过的旧页按既有缓存规则重新分页。
- `outline_fetch_failed`/`outline_jump_stopped` 增加两条客户端诊断事件；服务端新增 `outline_read_failed` 日志与 64 KiB/1 MiB/2 MiB 缓存预算需持续遵守。

## 验证

- 单测：`server/src/transcript/outline.test.ts`（可见用户过滤、版本摘要对助手稳定/编辑分支 compaction 变化、游标与 64 KiB、preview 码点、304/reset）、`server/src/http/session-outline.test.ts`（鉴权、limit/cursor 非法、404、origin 空大纲、ETag/304）、`tests/unit/outline.test.ts`（客户端状态/版本/补齐/4000/LRU/pinned 与预算值）、`tests/e2e/session-outline.spec.ts`（API 契约与全部导航/刷新/预算 e2e）。
- 全量：`pnpm verify`（含 `pnpm build` 同步 CSS 导出产物、`pnpm deadcode`、`pnpm typecheck:tests`）、三语 `lingui extract` + `check:i18n`、`pnpm check:docs`、相关回归 e2e（隔离端口）。
