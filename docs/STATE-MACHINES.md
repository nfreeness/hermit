# 隐式状态机清册

这里记录那些横跨模块、由字段组合表达、单看类型看不出来的状态机。每条给出状态、关键转移、守卫和不变量。TLA+ 模型与运行方式见 [`specs/`](../specs/README.md)；模型由旧语义（`*.buggy.cfg`）跑出反例，当前语义（`*.verified.cfg`）穷举通过。

范围是当前行为，不是设计史。改这些路径时同时检查对应不变量和模型。

## 1. 会话运行

`RunManager` 的 `RunEntry` 是运行状态的唯一权威，客户端 view 只是投影。

| 状态 | 字段 |
| --- | --- |
| 启动中 | `status = 'running'`，`endedAt = null` |
| 等用户 | `status = 'requires_action'`（有 permission/question/approval 任一） |
| 暂停 | `paused = true`（回复结束，只剩后台任务/等待唤醒） |
| 目标间隙（Codex 原生目标） | `status = 'running'`，`endedAt = null`，没有活动回合；thread 槽位仍由该 run 占用，等运行时开下一回合 |
| 已结束 | `status = 'idle'`，`endedAt != null`，快照保留到清理 |

转移：

- `start()`：本地检查先于占用守卫且错误码不变：`run_exists` → `hasPendingEditGate`（`edit_confirming`）→ `isSessionBusy`（`session_side_question_busy`）→ 本地 run 存在（`session_busy`）→ 其余本地检查；之后才同步调用 `guardSync(sessionId)` 处理外部/后台占用：`clear` 建 entry、启动 harness；`held` 返回 `session_controlled`；`unknown` 返回 `session_state_unknown`。
- harness 事件：`approval_request` / `question_request` / `permission_request` → `requires_action`；对应 resolved / 回答 → 回到 `running`。
- `turn_end`：置 `idle + endedAt`，清空该 run 的 approvals/questions/permissions；编辑运行转入编辑门；否则释放 `runBySession`、触发队列。
- 原生目标循环（`goalControl: 'native'`）：运行时自己开续跑回合，这些回合之间的 `turn/completed` 只结算当前回合，不结束 run、不释放 thread 槽位；目标完成、暂停、清除或失败时才发一次 `turn_end`。间隙没有活动回合，但 run 仍是 `running`。
- `abort(hard)` / `abort()`：硬停调 harness `abort()`，软停调 `interrupt()`；运行真正结束仍以 harness 的 `turn_end` 为准。目标循环中先暂停运行时目标，再结算 run，避免 sink 消失后运行时继续开回合。间隙停止同样先用 `thread/read` 确认运行时没有已开的下一回合：有回合但 id 未知就关连接销毁，确认 idle 才本地释放槽位。启动序列里 `thread/resume`、`thread/goal/get`、`thread/goal/set`、`thread/revert` 这些 await 之后都重新检查 `aborted || ended`。停止落在目标读回或目标命令的 await 窗口里时，硬停不立即结算，把 thread 槽位保留到该请求应答；应答后由该调用方暂停运行时可能刚置 active 的目标，再用 `thread/read` 确认有没有已开回合，有就关连接销毁，没有才释放槽位。提前释放会让下一个 run 在旧命令落地前接管同一 thread。
- 清理：`SNAPSHOT_TTL_MS` 后移除 entry；有活后台任务时延后，最多 `CLEANUP_DEFERRAL_LIMIT` 次。

启动阶段（`RunEntry.stage`）：

- 取值 `starting` / `preparing` / `running`，缺省表示未知；`running` 只表示 prompt 已交给运行时，不代表模型已收到或开始输出。
- 写入：仅 runner 的 `onStage`（只报真实前进，不重复、不回退）；manager 不预设 `starting`。`startRun` 返回前的回调只写字段，随初始 `run_status` 带出；之后经 `setStage` 广播 `run_status` 并刷新 `SessionActivity`；run 已结束或移除后的迟到回调丢弃。
- 推进：Claude `starting`（发起）→ `preparing`（prompt 交出前的控制握手/MCP 等待；不等待 `system init`，真实 CLI 只在收到首条 prompt 后才发 init）→ `running`（MCP 准备完成且首条 prompt 交给 SDK）；init 在交付后由帧循环正常处理 `session_started`/`session_init` 与能力；Codex `starting` → `preparing`（`thread/start|resume` 完成并公布 session）→ `running`（`turn/start`、`thread/compact/start` 或 `/goal` 的 `thread/goal/set` 成功）；goal 自动回合不改阶段；启动中止、退出或失败停在当前阶段并照常 `turn_end`，release 前不交付 prompt。
- 生命周期：`requires_action` 保留阶段；`turn_pause` / `turn_end` 清空（客户端 reducer 同）；暂停中的 run 接受 steer（`interject mode:'now'` / `queueSendNow`）后恢复 `running`；`local-run` 不设阶段；queued run 在派出启动前没有阶段（`queuedCount` 照常）。
- 输出：所有 `run_status` 出口（初始、`broadcastRunMode`、`recomputeStatus`、`setModel`、`setStage`）字段集合一致且带 `stage`（有值时）；`RunSnapshot` / resync / hello 带 `stage`，等待模型的 `SessionActivity`（仅 `reason:'model'`）带 `stage`，hub 稳定键为 `waiting:<reason>[:<stage>]`；客户端 `run_status` 与快照为权威，缺省即移除旧值，未知字符串按未知忽略。

不变量：

- 同一会话最多一个未结束 run（`runBySession` + `runs`）。
- 已结束 run 不再出现在 `pendingApprovals()` / `pendingQuestions()`，也不承载可回答的卡片。
- 硬停只结束当前 run；常驻连接由 harness 自己决定是否保留。

模型：`RunLifecycle.tla`、`PendingSnapshot.tla`。

### 1.1 回合时钟与用时记录

`TurnClock`（`agent/turn-clock.ts`）是 UI 回合的活动时钟：`turnStartedAt`、已结算的 `activeMs` 与当前活动段起点 `activeSince`。`RunEntry.clock` 属于当前 UI 回合（`turnUuid`，Claude 下等于用户消息 uuid / `TurnInfo.id`）。

- 开始/切换回合：`beginTurnClock` 重置起点与累计（`start()` 起始回合、`adoptSteerTurn` 的暂停后插话或 Claude `now` 立即发送、原生目标循环的自动回合）。切回合前先 `settleAndRecordTurn` 结算旧时钟并记录旧回合，再换 id 开新时钟。
- 暂停：`turn_pause` 结算活动段（`activeMs` 增加、`activeSince = null`）并置 `paused`；此时不记录最终值，回合仍可能被唤醒续算。
- 恢复：`user_item` 或 `assistant_started` 调 `resumeTurnClock`；唤醒义务（`wake.enter`）与 task-notification 不恢复，唤醒后到首个模型帧（`message_start` 或非 synthetic `assistant` → `assistant_started`）之间的等待不计入；首帧之后活动段保持打开，直到下一次暂停或 `turn_end`（含期间的重试）。
- 结束/切回合记录：`settleAndRecordTurn(entry, now, overrideMs?)` 结算时钟；`RunHandle.workedTime === 'hermit'`（Claude）的回合统一以结算后的 `clock.activeMs` 为最终值（忽略运行时原生 `duration_ms`），`turn_end.durationMs`、完成摘要与写入 `turn-durations.json`（按 `sessionId → turnUuid → workedMs`）都用它；切回合点同样用 `clock.activeMs`。写入发生在 `onSessionChanged` / 广播之前；`workedTime === 'native'`（Codex）不写记录，继续透传运行时 `duration_ms`（缺省才回退 `clock.activeMs`）。写失败静默忽略，只读目录不抛。
- 布局与清理：每会话保留最近 200 个回合、全局最多 500 个会话、180 天过期（按会话最近更新时间），写入时清理过期与超限会话；写入新回合前同样按当前时钟判定已有会话是否过期，过期会话的旧回合不随新写入复活；旧值与过期会话在读取时也忽略。
- 读侧叠加：生产详情路由由主线程读一次 `readTurnDurations`，随请求传入 worker；`interactive-core.ts` 的所有 turns 出口（full/compact/Codex/emptyBase）与 `claude/store.ts` 的 `getSession` 回退共用 `transcript/turn-duration-overlay.ts` 按 `turn.id` 叠加记录，返回新 turn 对象、不改缓存对象与 `TurnInfo.source` 枚举；优先级 Hermit 记录 > 原生 `turn_duration` > 行时间戳跨度，无记录（外部会话、旧会话、`workedTime: 'native'`）保持原生/跨度。记录摘要进入详情 ETag 与 worker 去重键（空与非空不混用）；`turn-durations.ts` 读路径按文件版本缓存解析结果、每次读按 `now` 裁剪并返回副本，写路径独立读盘解析、成功后失效缓存、写失败保持原值；记录文件损坏、缺失或写失败退化到原生/跨度。
- 唤醒不切 UI 回合：带新 `promptId` 的 `<task-notification>` 行是注入上下文，parser 不 `enterUserTurn`，仍归原回合（`turnId` 不变）。
- Web digest 与 `turnState`：服务端状态帧/快照的 `turnState` 给出 `{ turnId, phase: 'working'|'waiting'|'completed'|'failed', workedMs, updatedAt, backgroundRunning?, backgroundComplete? }`，由活动 run 时钟或 `turn-durations.json` 最近记录派生。完成态用服务端 `workedMs`（实际工作用时，后台等待不计入）；运行态 `working` 仅页面可见按 `workedMs + (now - updatedAt)` 本地插值，`waiting` 冻结，隐藏/后台不外推，结束后以服务端值收口，避免运行中与完成态口径跳变。`stateTurnLiveView`/`finalStateTurnWorkedMs` 是唯一派生入口，状态帧或快照更新 `turnState` 即校正显示。
- Web 显示契约：回合标题行状态优先级 `ended`（已完成/已取消/已中断/失败，时长用 `workedDuration`：显式 durationMs > 行跨度）> `paused`（`paused && aborted` 显示已取消/已中断 + 冻结 `turnActiveMs`；`paused && !aborted` 显示 `等待后台任务`/`继续处理中` + `已工作` 冻结时长；两者都不走 `workedDuration` 回退）> `working`（回合头始终「工作中」+ 活动时钟跳动；`delivery='sending'` 时「发送中」+ 读秒，确认后回到「工作中」）。阶段与等待文案由 `waitingState` 派生，只写在 live process 组头（`statusOverride` 仅对 live 组生效；`starting` 正在启动运行时、`preparing` 正在准备消息、`running` 无可见内容 已交给运行时，等待输出、有可见内容且 `awaitsModelResponse` 等待模型响应、流式 prose 无标签）和会话列表第二行，不替换回合头标签，组头折叠/展开/简洁视图都不搬动标签；暂停冻结组不 live，`requires_action` 不把「等待你处理」放进回合头，`ended` 保持摘要。本地乐观回合 `local-run` 以本地发送时间写 `turnStartedAt`，服务端 `user_item` / 快照到达后以服务端值为准；无起点（外部/旧服务端）时不显示时长（本窗口刚发出的乐观回合沿用本地发送起点）。暂停期间 `turnLive` 仍为真，沿用现有折叠控件；`turnsById` 不再为暂停伪造已完成 `durationMs`。收到 `assistant_started` 后 `paused` 清除，按活动时钟续算，旧 `run.aborted` 不压制后续模型输出。
- Web 当前回合来源与合并契约：`RunView.currentTurnId` 是运行当前 UI 回合 id 的单一来源。服务端快照/事件带 `currentTurnId` 时采用该权威值；旧服务端字段缺省时由 `user_item`/`assistant_started` 事件自身 turn id 派生（`eventTurn ?? run.currentTurnId`），`local-run` 以发送的 prompt uuid 初始化。`replaySnapshot` 以快照字段覆盖重放派生值、缺字段时不留显式 `undefined` 键；`mergeSnapshotRun` 在无字段无派生时保留 existing，`run_resync` 字段缺省时不写键（视图保持缺省）；截断的 `hello` 快照在字段缺省且重放事件无派生时保留本窗口已有的 `currentTurnId`（两者皆无保持缺省；非截断整份替换不保留旧值）。legacy 尾部追加只用于确实拿不到当前回合的调用（无 run 视图、detail-only、旧服务端 resync 无字段无事件、首事件到达前）。`mergeViewRows` 收到 `currentTurnId` 后按 `detailRange`（任意 kind detail 行的 turn 跨度，一次 O(n) 扫描）为每条未匹配 live 行定锚：当前回合行留在 live 尾（其 opener 且同回合已有 detail 行时锚到 detail 块首），旧回合残留锚到自身 detail 块前/后或当前 detail 块前（detail 无当前行时在当前 live 尾之前），无 turn id 行入同锚点 `untagged`；同锚点桶固定 `old → leads → current → untagged`，桶按需稀疏创建（`Map<number, Bucket>`），总复杂度 O(n+m)，旧残留不拆当前回合的转录行与 live 尾、不排到当前 prompt 之后；`currentTurnId` 缺省保持旧尾部追加。`groupRowTurns` 严格按 turn id 分组不变。
- Web 迟到旧帧与流式块结算：存在服务端 `currentTurnId` 且 `user_item`/`assistant_started` 事件自身 turn id 与之不同时判为旧回合迟到帧：只按其 effect 追加/保留旧回合行并同步 `currentTurnId`，不写暂停/时钟、不结算当前回合块；旧服务端无字段仍按事件自身 turn id 推进并派生当前回合。推进事件只调用 `settleBlocksOutsideTurn` 结算 turn id 已知且不同于当前回合的未完成块（thinking `done=true`、tool `running=false`），当前回合、事件自身与无 turn id 项不结算；共享转移 `computeRunItemEffect` 收到新的 `assistant_started` 时结算同一（或未知）回合里此前 assistant 项遗留的未完成块（thinking `done=true`、tool `running=false`），旧回合迟到帧不结算当前回合；合并层保证已有 `result` 的工具块不会重新标为 running，已落盘的 assistant 项不再并入未匹配的 live 工具块；旧回合项迟到的 `block_started`/`block_delta`/`tool_input`/`tool_result` 在 reducer（`applyRunEvent`）与真实 live store（`RunsStore.applyStreaming`）共用 `settleStaleItemBlocks` 按 effect 更新该旧项后立即结算，不改当前回合时钟/暂停/块、不残留旧回合 spinner。重连/刷新快照入口同样收敛到该判定：`runFromResync` 在确定 payload 的 `currentTurnId` 后、`replaySnapshot` 在事件重放并应用快照字段/派生回合后、`mergeSnapshotRun` 与截断 `hello` 在合并 existing 与 replayed items 后，都按最终 `currentTurnId` 结算旧回合未完成块（保留本地 notice、当前回合块与无变化项/数组引用；旧服务端无 `currentTurnId` 时保持 legacy 不结算）。UI 只对当前回合（`isLiveTurn`）传 `streaming`，并在回合组件内以 `active` 约束 `liveThinking`、工具动画与等待模型状态，旧回合不进入 live 流式/思考/工具动画（旧服务端旧回合同样不显示运行态）。
- 服务端当前回合与规范化（`run-manager.ts`）：`RunEntry.seenTurnIds` 记录本 run 采纳/见过的 turn id；`nativeAutoTurnAdvance` 只让从未见过的 native goal 自动回合推进 `turnUuid`/`runtimeTurnId` 并 `markTurnSeen`，避免旧自动回合迟到帧回退当前回合或重启时钟；`adoptSteerTurn` 切回合时同样标记。`emit` 在任何存储/物化/广播之前调用 `normalizeEmittedTurn`：`user_item` 盖 `currentTurnId = entry.turnUuid`；折叠运行时（非 native、`handle.steerOpensTurn !== true`，如 Codex）的 `assistant_started.turnId` 统一改为 `entry.turnUuid`（运行时 id 不是 UI 回合 id）；新 native 自动回合保留运行时 turnId 作为 `currentTurnId` 并在 track 随后采纳；Claude 保留 runner 归因的 turnId（旧迟到帧保留旧 id，`currentTurnId` 为当前回合供客户端/track 判 stale）。`emit` 顺序固定为 `normalize → events.push → track → applyLiveRunEvent → applyStepEvent(entry.turnUuid) → broadcast → syncSessionActivity`：`track` 写入的时钟/规范化字段与 events、spool/accumulator、广播、重放看到同一份 post-track 消息；`turn_end` 在 track 关闭 live run 后不再物化。`snapshotBaseOf` 带 `currentTurnId = entry.turnUuid`，快照/resync 与 inline items 的 turnId 同源（折叠运行时事件、spool 重放和 Codex 中途 resync 不再把当前回合当旧回合）。`track` 门控：`assistant_started`/`user_item` 仅 `turnId`（或 item 的 turnId）等于当前回合时恢复时钟、清 paused、写 `turnActiveMs`、请求标题并 flush 目标队列；旧回合迟到帧保留其旧 turnId、删除/不写 `turnActiveMs`、不改暂停/时钟/步骤，并记 `late_turn_frame` 元数据日志（不含正文）；`user_item` 旧帧同样不恢复/不清暂停，当前帧恢复。步骤活动 `RunStepState.itemTurns` 记录 `assistant_started` 的 itemId→所属 turnId（`applyStepEvent(state, message, currentTurnId)`）：旧回合的 `user_item`/`assistant_started` 不 reset 步骤，旧 item 的 `block_started`/`block_delta`/`tool_input`/`tool_result` 不增删当前 runningTools/lastBlock/stream；`turn_end` 只 `resetStep`、保留 `itemTurns` 以继续隔离迟到帧，entry 离开 `runs` 的清理点（`scheduleCleanup` 到期、`rollbackEditGate`、`shutdown`）显式 `itemTurns.clear()`。服务端步骤活动只读取当前回合；`currentActivity` 在旧迟到帧期间仍为等待模型。真实探针观测到的标记：每用户回合首个 API 请求的 `message_start`、对应首条 assistant、`result` 带单值 `user_message_uuid` 与数组 `user_message_uuids`（批量合并单值为最后成员、数组含全部成员），工具续请求 `message_start` 与 block/tool/user 帧无标记；`system thinking_tokens` 反复带单值、`system init/status` 带数组；唤醒回合首帧无标记，唤醒 `result` 无 uuid、`origin=task-notification`、`num_turns=1`。探针未观察但按同一契约覆盖的防御分支（批合并多槽别名、空字符串 uuid、迟到 result 在暂停/唤醒债并发、旧生产者无 uuid 等）有单测，文档不声称已实测。
- Web 当前回合渲染身份与活动消费者：`viewRun.currentTurnId` 经 `currentTurnEntryIndexFor` 得出渲染身份（`entry.kind==='turn' && entry.turnId===currentTurnId`，找不到为 -1；缺省回退末项）；`isCurrentTurn`/`liveRowKey`/`showRunningIndicator` 及无 turn id 的乐观 question 行高亮均按该身份或行身份判定，尾部 CLI notice / hook 反馈 / 乐观 question 不把当前回合降级为已完成摘要、不额外显示 running 指示器、不丢 pending question 绑定；当前回合尚无 assistant 行时 index=-1 仍显示 running 且不误标旧回合。`utils/tools` 的 `currentTurnAssistants`/`currentStep`/`awaitsModelResponse`/`latestStep` 接受可选 `turnId`（提供时只取 `item.kind==='assistant' && item.turnId===turnId`，不回退尾部推断；缺省保留旧尾部推断）；`waitingState(run, items, turnId)` 是阶段/等待文案的唯一派生，`activityTextForRun`/`sessionActivities`、`runsStore.selectActivity` 与 live 组头共用它（回合头只在 `delivery='sending'` 时取「发送中」，其余运行中固定「工作中」），`activityTextForRun`/`sessionActivities` 传 `run.currentTurnId`。`selectActivity` 用 `record.meta.currentTurnId` 与 `assistantTurnIds` 索引（`onEntityChange` 接收 previous 增量维护，读取复核 `item.turnId`），当前回合缺省时走旧尾部推断；缓存键包含 `contentVersion`、`metaVersion`（覆盖 `stage`/`delivery` 变化）与当前 locale，`activityByRun` 同样按 locale 失效，`runActivityChannel` 订阅 Lingui `change` 以在切换语言后重绘；`sameActivityValue` 对 `waiting` 同时比较 `reason` 与 `stage`。服务端 `SessionActivity` 的 `activityLabel` 对 `waiting.reason='model'` 走 `waitingStageLabel`：`starting`/`preparing` 用阶段文案，`running` 与缺省/未知一律「等待模型响应」（不冒充本地发起窗口的「已交给运行时，等待输出」）；其它 `reason` 不受 stage 影响，`delivery` 不进入服务端活动。`turnsById` 的当前回合来源优先 `viewRun.currentTurnId`；`lastServerRow(items, currentTurnId?)` 跳过 `turnId != null && turnId !== currentTurnId` 的旧回合尾项，无 turn id 的 notice 仍保留（既有数据限制），`App` 两处 drop-run 门禁传入 `run.currentTurnId`。

## 2. 队列

每个会话（或草稿 runId）一条 `QueueEntry`：`items[]` + `paused`（持久化）。

- 入队：`interject(mode='queue')`、运行中发送排队、队列编辑/删除；清理/编辑/删除不要求空闲。
- 派出：`dispatchNext()` 只在无活动 run、无编辑门、无侧边提问、队列未暂停且统一占用 `guardSync === clear` 时取队首启动。`held` 立即把该队列置 `paused=true` 并安排刷新占用，不派发；`unknown` 跳过并触发刷新占用/分叉，不派发、不丢队列；刷新完成后再判定：`held` 走暂停路径、`clear` 重新检查全部本地条件后派发、仍 `unknown` 不循环重试。本地冲突（编辑门、侧边提问、本地 run）保持原有跳过语义。
- 控制态：会话从无 control 变为有 control 时调用 `pauseQueueForControl` 暂停该会话队列、持久化并广播；control 消失时不自动恢复、不自动派发。重启后恢复的队列一律 `paused=true`，不因持久化的 `false` 自动执行。
- 旧格式条目兼容：旧版 `queue.json` 只持久化 `imageIds`（无 `resolvedImages`）；恢复/发送时按 `imageIds` 异步补解析附件，队列顺序不变，缺失附件按顺序丢弃并记 `queue_images_incomplete`，解析失败记 `queue_images_failed`，解析完成记 `queue_images_restored`。`resolvedImages` 仅服务端内部保存，不进入 `queue_state` 广播；`queueResume`/`queueSendNow` 先等队首图片解析，同步 `dispatchNext` 路径在解析完成后重试派发，不阻塞事件循环。
- `queueSendNow`、`queueResume`：入口先 `assertWritable` 通过统一守卫；`held` 返回 `session_controlled`，`unknown` 返回 `session_state_unknown`，只有 `clear` 才解除暂停/派发。`queueSendNow` 有活动 run 时走 `steer`，回合归属按运行时语义：Claude 的 `now` 切开当前请求并开新回合（live 回合 id 与时钟切到新回合，切前先结算并记录旧回合的 `workedMs`）；Codex 的 `turn/steer` 并入当前回合。Claude `now` 切回合后旧请求的迟到帧仍归旧回合直到旧 `result` 到达：服务端按 `openSlots` + 单调 `seq` 的 `activeSlot` 归因（`message_start` 顶层 `user_message_uuid` 单值优先，缺失/未登记时从 `user_message_uuids` 数组末尾向前回退；无标记帧跟随只前进不回退的游标，旧槽首帧只返回旧 turnId 不移动游标；当前 result 关闭当前槽时清空其余未结算槽）。迟到旧 `result` 通过 `staleResult` 判定（先于清除停止计时和任何状态变更；`local_command` 永久豁免；0-turn 通知槽空时 stale 且不清 wake；唤醒 result 回显已关闭当前 prompt uuid 时按唤醒结局关闭最老 wake 槽或 frame-less 收尾；更早关闭槽一律 stale），不改写当前暂停/时钟/唤醒债/run 结局，只记元数据日志。无活动 run 时直接 `startQueued`，同样经过 `start()` 守卫。启动失败会把条目放回并暂停队列。
- `turn_end` 后由定时器派出；侧边提问结束只补派本地、非暂停、`guardSync === clear` 且无活动 run/编辑门的队列，不再按外部空闲自动 flush。

不变量：队列条目只在启动成功后离开队列；任何启动失败都必须放回原位；暂停队列不会因 control 消失自动恢复。

## 2.1 slash 目标 pending

仅 transcript 可读 harness（`goalControl !== 'native'`）建立 pending；native 目标永不在 `goalPending` 中。

| 状态 | 字段 |
| --- | --- |
| 无缓存 | `sessionGoals` 无条目，必要时只读缓存建立 |
| 已确认 | `sessionGoals` 值为 `GoalState` 或显式 `null` |
| pending | `goalPending.get(sessionId)`：`{ token, command, baselineRevision, generation, backend }` |

转移：

- 派发 `/goal <条件>` 或 `/goal clear` 前读取独立 goal 增量缓存取基线 revision（草稿新会话为 0）；steer 接受或新 run 启动成功后建立 pending，广播 `goal_state pending:true` 并立即增量检查；被拒绝/steer 返回 `null` 不建立。start、now 插话、send-now、队列释放共用此流程。空 `/goal` 在 lowering 与发送边界统一拒绝，不建立 pending、不发给模型。
- 启动校对 transcript 可读会话的缓存：首次发现权威目标（此前无缓存）或与已确认缓存 lifecycle 不同时，成对广播 `goal_state {pending:false, hasGoal:true, goal}` + 同值 `goal_update`；真正无目标或未变化不产生额外帧。
- pending 期间 watcher/live/transcript 的不匹配结果只更新内部缓存，不发 `goal_update`/`hasGoal:true`；只有与命令一致且 `goalRevision > baselineRevision`（live 按条件匹配）才清除 pending，发布成对 `goal_state hasGoal:true` + 同值 `goal_update`。token 在建立、确认、清除时递增，读取前后都校验。
- 缓存代次变化（截断、重写、删除重建、重排、显式失效）把基线重置为 0 并立即评估；仅 LRU 驱逐后同一文件、前缀 digest 与行号序列不变时保留代次与基线。
- 最终收敛例外：启动校正遗留 pending、run `turn_end` 与清理时的权威读取，拿到实际值即解除 pending 并按实际值成对发布一次；`undefined` 保留 pending 并在 `hello`/快照声明。
- 确认 active 且非 paused/blocked 后立即按序以 `now` steer 释放该 run 已排队项，之后活跃 slash 目标循环的用户输入（普通消息与 `/goal`）由 `goalLoopSteer` 提升为 `now`；paused/blocked 与普通 run 保持调用方模式。`/goal resume` 在 slash 中不是控制命令，继续走普通“继续”。

不变量：任何 `goal_state hasGoal:true` 后紧跟同值 `goal_update`；native 目标不经过 pending 或 transcript 缓存。

## 3. 权限、提问、计划确认

三张表：`permissions`（permission 请求 id）、`questions`、`approvals`。每张表同时存在于 harness（resolver map）和 `RunManager`（下发给窗口的状态）。

- 请求：harness 发 request → `RunManager` 记录并广播 → run `requires_action`。
- 回答：按 id 查找；harness 接受后删除表项并广播 resolved；重复回答返回 `*_expired`。
- 中止：harness 的 abort signal 会 resolve 为 deny/cancelled 并删除自己的表项；不保证逐条发 resolved 事件，所以 `RunManager` 在 `turn_end` 统一清空，避免快照重放。
- `hello` 只带未结束 run 的待处理卡片。

不变量：卡片只属于活动 run；已结束 run 的卡片不可回答、不重放。

### 权限模式的三份副本

- 权威顺序：本进程 `RunManager.sessionModes` > `state.json` 的 `permissionMode` > transcript 观察值 > 客户端随消息带来的请求。显式 `plan` 请求例外：立即生效，并以当前模式作为 base。
- `setSessionMode` / `exitPlan` / `answerApproval` / `applyEntryMode` 先把选择写入 `sessionModes`，再异步 `persistMode`；`start()` 解析已有会话必须读 `sessionModes`，否则写入未落盘时会用旧模式启动。
- `persistMode` 为每个会话分配递增序号，写入在文件锁内检查自己是否仍是最新；被超越的写入跳过，避免旧值晚到覆盖新选择，也避免它的 `session_mode` 广播把界面回退。
- 写入失败时内存选择保留（下一次运行仍按新选择），错误以 `permission_mode_persist_failed` 上报；重启后回落到磁盘值。

不变量：一次 `start` 的启动模式等于当时的会话选择；所有接受的选择写入静默后，磁盘等于最后一次选择。

模型：`PendingSnapshot.tla`、`SessionMode.tla`。

## 4. 编辑重发门

编辑运行结束后，新分支要等 CLI 退出并写 `last-prompt` 叶子才算落盘。`EditGate` 状态：

`awaiting-exit` → `verifying` → `done`；中止时 `aborted-wait`。

- `beginEditGate` 在编辑运行的 `turn_end` 设置，持有会话；`hasPendingEditGate` 让所有启动/派发路径让路。
- CLI 进程退出（`onProcessExit`）或 gate 设置时已退出 → 校验 transcript 是否包含新 turn；成功、失败或超时后删除 gate。
- gate 未到 `done` 前，队列、直接发送、interject、queueSendNow 都不启动。

不变量：门存在期间不得有同会话运行；新分支未确认前不得恢复旧分支。

模型：`RunLifecycle.tla` 的 `gate`。

## 5. Claude 进程、后台任务与唤醒

单次 run 的 `ClaudeRun` 内部还有一组状态：

- 首条 prompt：`held`（等启动准备：控制握手与 MCP 等待，不等 CLI init）→ `delivered`；交付前中止或退出则直接结束，关闭输入队列时未交付的排队消息不会泄漏给运行时的输入迭代器；`system init` 在交付后到达，由帧循环处理会话与能力。
- 流：SDK `query` 的 `for await` 驱动；`turn_end` 只发一次。
- 软停 `interrupt()`：发中断并等 CLI 结果；`INTERRUPT_TIMEOUT_MS` 后 `hardAbort`。
- 硬停 `abort()`：关闭输入和进程；后台任务随进程消失。
- 暂停：回复结束但还有后台任务 → `turn_pause`，活动时钟冻结；任务清空后进入唤醒义务（`task_notification` / `wake.enter` 只登记义务，不恢复时钟）。首个 `message_start` 或非 synthetic `assistant` 帧才 `beginTurn` 并 `assistant_started` 恢复活动段；之后到再次 pause 或 `turn_end` 的时长（含期间的重试）计入。`waitedOnBackground` 的 `turn_end` 不带原生 `durationMs`，由 `RunManager` 用活动累计并在结束时记录。
- 回合槽位与归因（`claude-runner.ts`）：`TurnSlot { turnId, promptUuid, aliases, seq, closed }` 覆盖全部 prompt 与别名 uuid；`openSlots` 仅未关闭槽，`slotByUuid` 保留已关闭槽，`activeSlot` 为无标记帧游标且只随 `seq` 前进不回退。`steer` 登记新槽（`seq` 递增）但只在游标为空/已关闭时移动游标；槽关闭时若关闭的是当前游标只向 `seq` 更大的最早未关闭槽前移否则置空，当前 UI 回合槽关闭则清空其余未关闭槽。`frameTurnId` 仅在 `message_start`、去重之后的 fallback `assistant`、synthetic `assistant` 三处调用：单值 `user_message_uuid` 优先查槽，缺失/未登记时按 `user_message_uuids` 末尾向前回退，再跟随未关闭 `activeSlot`、最早 `openSlots`，最后为空闲唤醒建隐式 wake 槽（`promptUuid:null`，`turnId` 为当前 UI 回合）；其它 block/tool/user/result/system 帧不建槽。命中已关闭当前回合槽时复用/新建隐式 wake 槽，命中已关闭更早回合槽只返回旧 turnId、不建槽不动游标；命中未关闭旧槽只按 `seq` 前进/不后退游标。`beginTurn` 仅在归因等于当前 `turnId` 时调用。
- 迟到 `result` 与唤醒结局：`result` 先纯读取字段并计算 `staleResult`（先于 `clearStopTimer`、compact 消费与任何状态变更；`local_command` 永不 stale；0-turn 通知无未关闭槽时 stale 否则清 wake 不关槽；有未关闭消费槽非 stale；关闭槽含当前 `turnId` 且存在未关闭 wake 槽时非 stale、只关最老 wake 槽并登记未登记 uuid 别名；无 wake 槽但 `turnPaused && wake.pending() && openSlots.length === 0` 的 frame-less 唤醒结果非 stale、`closed=[]`；更早回合已关闭槽一律 stale；未登记 uuid 在暂停无债无活任务时按暂停结果收尾；旧生产者无 uuid 仍有 open 槽时按 FIFO 关最早槽）。stale 结果只写 `sdk_result`/`turn_attribution` 元数据日志（`staleResult:true`、字段计数，不含正文）后跳过，不清 wake、不动暂停/时钟/`interrupted`/`aborted`、不关槽、不提前 `turn_end`。非 stale 结果按槽关闭（批合并一次关闭 `user_message_uuids` 全部成员；别名只登记未知 uuid）；`ownsCurrentTurn` 收紧为本次关闭槽含当前 `turnId`、`local_command` 合法归属、frame-less wake 结局或暂停无债结局；唤醒回合 result 回显已关闭当前 prompt uuid（`finished` 或 `user_message_uuids`）时仍按唤醒结局收尾（成功正常 `turn_end`、失败立即上报），不产生第二个 `turn_pause` 或 `wake_timeout`；唤醒回合无模型帧即失败/成功的 frame-less 结局清 wake 后直接结算。真实探针确认：每回合仅首个 `message_start`/首条 assistant/result 带标记，唤醒首帧无标记；`now` 连续两次合并为一模型回合（单值为最后 steer、数组含两者、`num_turns=1`）；暂停后旧唤醒首帧在 steer 先到时归入当前打开的 steer 槽（已知边界）。探针未观察到的防御分支（已关闭槽别名/批量多槽、空 uuid、迟到 result 并发暂停/唤醒债）按 `staleResult` 规则覆盖测试，不声称真实复现。
- `WakeObligation`：`owed` / 等待锚点 / `progress`；`WAKE_HARD_LIMIT_MS` 内没有唤醒回合就按失败收尾。
- 后台任务簿：run 结束后若有活任务，`taskOwners` 保留 entry 作为 inventory keeper，直到任务结束或清理上限。

不变量：`turn_end` 每个 run 最多一次；进程退出必须结算订阅者和任务。

模型：`RunLifecycle.tla` 只覆盖 run 层；进程内部没有单独 TLA 模型。

## 6. Codex 常驻连接

`CodexConnection` 每个会话一个，状态：

`idle → starting → ready → closing → closed`，`closed` 可在下一轮 `ensure()` 重建。

- `ensure()`：并发调用共享一个 `starting`；transport 关闭但进程未退出时，必须等真实 `exit` 后才重建，避免同一 thread 两个 app-server 抢 writer lock。
- transport 丢失：立即 `settle` 订阅者、排 kill 链；registry 的移除等真实 exit（`onDisposed`）。
- `close()`：主动关闭，`CLOSE_GRACE_MS → SIGTERM → KILL_GRACE_MS → SIGKILL`。
- 初始化失败：settle、杀进程，等真实 exit 再让 registry 移除；同 key 的下一轮会等待并重建。
- 二进制指纹变化：空闲连接先 close，等旧进程退出再起新进程；忙连接继续服务当前回合。
- 目标循环：自动回合之间的间隙没有活动回合，但 run 仍持有连接与 thread 槽位，不按空闲关闭；目标结束、暂停或清除并发出 `turn_end` 后才进入空闲计时。

不变量：同一连接同一时刻最多一个子进程；`onDisposed` 只在真实退出后发生。

模型：`CodexConnection.tla`。

## 7. Codex 回合槽位

`connection.activeTurns` 是 thread 的唯一回合槽位。运行时不会拒绝第二个 `turn/start`，而是把输入并入当前回合，所以槽位必须由 Hermit 守住。

- `claimThread` / `startTurn` 原子占用；`endTurn` 释放。
- 正常 `turn/completed`：普通回合先 `endTurn` 再发 `turn_end`，让下一轮立即接管；目标循环中的自动回合只结算当前回合并复位回合状态，槽位保持到循环结束。
- 目标间隙：`currentTurnId = null`、`turnStarted = false`，槽位仍占用。用户消息到来时由驱动直接 `turn/start` 开新回合，并带该消息自己的 `clientUserMessageId`；有回合在飞时走 `turn/steer`。循环完成、暂停、清除或失败时才 `endTurn` → `turn_end`。结束前用 `thread/read` 确认 thread 不是 active；仍有回合就等它的 `turn/completed`，不凭本地没收到 `turn/started` 猜。运行时的这个回答同时记入本地回合状态，间隙里按停止会因回合 id 未知走「关连接销毁回合」的收尾，而不是释放槽位。
- 目标 await 窗口：`thread/goal/get`、`thread/goal/set`、`thread/goal/clear` 在途时停止，槽位保留到请求应答；调用方随后暂停目标并走同一条 `thread/read` 确认再释放。启动、间隙插话（steer）和 `/goal` 命令共用这条路。
- 硬停：运行时有回合在飞时，先发 `turn/interrupt`，槽位保持占用；等 completion 到达；超时则在同一个同步收尾块里 `endTurn` → `turn_end` → 关闭连接（销毁回合），外部观察不到中间态。目标循环先暂停目标，再按同一路径收尾。
- `turn/start` 已发出但结果未知（超时/非 RPC 拒绝）：不本地释放槽位，关闭连接后收尾。
- 运行时明确拒绝 `turn/start`（`CodexRpcError`）：没有回合，安全释放。

不变量：运行时回合活着 ⇒ 槽位被占用；目标循环活着 ⇒ 槽位跨间隙保持；`turn_end` 不得早于槽位可安全释放，且每个 run 最多一次。

模型：`CodexTurnSlot.tla`。

## 8. 外部与会话占用

`SessionControlService` 是会话外部/后台占用的唯一读侧：`SessionSummary.control` 只存在于 live 响应/广播，由服务内存同步覆盖后合并，不写读模型或 SQLite。`revision` 只由占用事实派生（holder、phase、action、排序后的 job 快照、外部开始时间），fork 计划与 `token` 独立派生；占用事实不变时 `revision` 不变。

- `background`：Claude 后台 job（`~/.claude/jobs/<shortId>/state.json`）。状态归一化为 `running | blocked | finished` 与动作 `stop | release`；`state: "done"` 的 job 若 `inFlight.tasks` 或 `inFlight.queued` 大于 0（回合已结束但后台任务仍在跑）仍归 `running`/`stop`，清空后才归 `finished`/`release`；`inFlight` 缺失或畸形按无活跃任务处理，`fan` 保留已完成条目（带 `doneAt`）不作判据；不可读/缺失/未知状态按 synthetic running 保守占用且不可 release；同会话多 job 按 running > blocked > finished 聚合；`stopped` 不占用，其后台 daemon 的 `kind:'bg'` registry 行不算外部写者。动作经运行时 CLI 执行并重扫验证：`working`/`blocked`/不可读的 `stop` 用 `claude stop`，要求目录消失或 `state: "stopped"`；`done` 且仍有活跃后台任务的 `stop` 与 `finished` 的 `release` 用 `claude rm`（CLI 对已退出会话的原生命令），要求 job 目录消失。实测对 `done`+活跃任务执行 `claude stop` 只会杀掉 daemon 并把后台 shell 写入 `adopt.json`，不改 `state.json`、不删目录也不终止后台 shell，因此不能作为这类 job 的停止动作。目标集合变化返回 `session_job_state_changed`，`rm` 的脏 worktree 输出返回 `session_background_dirty`，CLI 非零退出或 `rm` 后目录仍在返回 `session_background_action_failed`；失败时 job 事实与 control/revision 不变，可重试；动作完成后强制读取新鲜 registry 快照（绕过短缓存，读取失败仍按占用 `unknown` 规则）。
- `external`：Claude registry 的 `busy`/`waiting`，或进程空闲但 transcript 末段仍有未结算后台任务（`background`）；Codex 由原生 writer-lock 探针（只读检查 `threads/<id>.lock` 与 `.coordination.lock`，不创建/改写文件）和已加载 thread 集合判定，Hermit own loaded 不算外部占用。Codex rollout 阶段只在异步刷新中读取并按文件快照缓存，同步 `current`/`guardSync` 只读缓存；probe held 而缓存缺失时返回可重试 `unknown`（fail-closed），不猜测 running/idle。
- 侧栏运行信号：web 列表统一由本地 run 优先、否则 `control` 派生（`controlShowsRunning`）。`background/running`、`external/running`、`external/background` 归入运行中；`background/blocked`、`background/finished`（已 done 且无活跃后台任务）、`external/waiting`、`external/idle` 与无 control 都不算运行中（等待、占用不等于有工作在推进），等待黄点与未读仍走既有 `held`/`heldBy`/`waitingEpisode` 字段。外部 SDK 行 `turnEnded` 且 `runningSource === 'external'` 的 `external/running` 视为残留 busy，不显示运行中；terminal/desktop 不受校正。
- 守卫：异步写入口先 `assertWritable`（本地持有直接按 `clear` 交给 `RunManager` 本地检查）；`held` 返回 `session_controlled`，`unknown` 返回 `session_state_unknown`（HTTP 503 + `Retry-After: 1`），都不创建 run、不丢草稿。`RunManager.start` / `dispatchNext` 同步使用 `guardSync`，同步热路径不解析 transcript。
- `unknown`：占用源失败进入未知；已有旧 control 时 30s 内继续保留并按 `held` 拦截，到期清除旧 control 并保持 fail-closed；无旧 control 时直接 `unknown`。Codex 探针能力不可用（缺原生模块、非 macOS、coordination lock 缺失/忙）不产生新 control，已有 control 同样在 TTL 后清除，写尝试由运行时 `already has an active writer` 错误映射兜底并触发刷新。
- 控制动作 `POST /sessions/:id/control` 只刷新占用、按 `expectedRevision` 校验占用事实后执行 stop/release；不等分叉计划，分叉失败不影响动作与写守卫。
- 外部进程仍可在本地运行中途自行开始；Hermit 只保证自己不在已知占用或未知时不启动/写入，不能锁住外部 CLI。
- 外部回合的完成由 `ExternalTurnTracker` 从 transcript 推断：busy→idle、turn_duration、fallback、3 秒确认；不是 Hermit 的运行状态。

### 8.1 安全分叉

- 会话存在 control 时只接受 `POST /sessions/:id/fork` 的 `mode:'safe'` + `expected.controlRevision` + `expected.forkToken`；普通/消息级 fork 返回 `session_controlled`。
- worker 在完整解析上计算分叉计划，返回显式切点与规范化内容摘要/行数：`last-completed-turn` 只选已闭合、可见且无活任务的最后回合；`full` 只在占用闭合、无活任务且允许完整复制时提供；否则为 `mode:'none'`。计划计算/校验失败只隐藏 fork，不影响占用与写入。
- 执行前校验占用 revision、fork token 与源文件快照/切点：`last-completed-turn` 只比较内容绑定的切点字段（目标回合/段、切点行 uuid/行号/结束偏移、前缀摘要与行数）以及切点仍闭合、无活任务扰动，不比较 `snapshotKey`/`fileKey`，切点之后追加不变更 token、不触发漂移；`full` 比较完整快照（含 `snapshotKey`）。执行后用同一规范化器全量校验新 fork 内容。漂移或校验失败时删除本次新建 fork、强制全量重算源计划并广播新 token，返回 `session_fork_changed`，不自动重试或换切点。Codex 按最后已完成原生回合 fork，不传运行中回合。

不变量：已知外部/后台占用或占用状态未知时，Hermit 不启动或写入同会话运行时；分叉结果必须匹配请求时的占用事实与内容快照。

模型：`ExternalWriter.tla`。

## 9. 侧边提问

`SideQuestionManager` 是独立于 `RunManager` 的 Claude 进程：`persistSession: false`、无工具、一轮结束。

- `idle | asking`（按 session 计）。
- 入口先通过统一写守卫；开始前检查同会话没有主运行；`RunManager.start()` 反向检查没有侧边提问（返回 `session_side_question_busy`，与主运行占用的 `session_busy` 分开），队列派发同样检查。
- 单轮无工具的提问最多等 5 分钟；超时 abort SDK 查询并返回 `side_question_timeout`，`finally` 释放会话，避免卡住的提问永久占用会话。
- 侧边提问结束后 Hub 只补派本地、非暂停且占用为 `clear` 的队列，不处理外部空闲会话。
- 侧边提问不支持的后端在入口返回 `side_question_unsupported`。

不变量：同一会话不能同时有主运行和侧边提问，也不能有两个侧边提问。

模型：`RunLifecycle.tla` 的 `side`。

## 10. 终端归属

终端归创建它的 `{deviceId, viewId}`，状态由 `TerminalEntry` 表达：

- `running = true` + 有 attach 的 view。
- view 最后一个 socket 断开 → 宽限计时；超时 `terminateByView`。
- 无 attach 30 分钟 → idle kill。
- 关闭 tab → `terminal_terminate`（owner 校验后删除并回收进程组）。
- 设备 key 撤销 → 关闭该设备 socket、清 view 计时、`terminateByDevice`；其他设备不受影响。

不变量：活终端的 owner 设备必须有效；活终端要么有连接，要么处于宽限计时；owner 不会在存活期间改写。

模型：`TerminalOwnership.tla`（穷举通过，无已知缺口）。

## 11. WebSocket、视图与设备

- 连接记录：`visible`（前后台）、`focused`（可见窗口是否正在被阅读，默认 `true`；仅协商 `view_subscription` 的客户端按 `client_state.focused` 更新）、`viewingSessionId`、`lastSeen`；心跳超时丢连接。可见连接沿用 `CONNECTION_TIMEOUT_MS`（70s）严格超时；隐藏连接给 `HIDDEN_CONNECTION_TIMEOUT_MS`（5 分钟，单点常量）有界宽限，宽限内不因节流被踢，到期仍 `dropClient('timeout')`；watch/订阅与超时只看 `visible`，viewer、tail coverage 与未读判定要求 `visible && focused && viewingSessionId === sessionId`（旧客户端缺省 `focused=true`），不加宽限。tick 超时写 `ws_timeout`（`visible`、`idleMs`、`limitMs`）；连接生命周期日志（`ws_connected`/`ws_closed`）由 `recordConnectionEvent` 节流输出，绑定 `connectionId` 与 `sourceKind`，关闭带 `reason`、`durationMs`、`closeCode`/`closeReason`、`viewingSessionId`，超时关闭另带 `idleMs`/`limitMs`。服务端不设握手/首帧超时。
- 可见、聚焦且正在看某会话的窗口决定 turn_end 是否产生未读；可见失焦窗口仍收到当前会话的 tail/实时内容，但不算 viewer，也不记 tail 覆盖或取消待确认未读；半死 socket 超过 `CONNECTION_TIMEOUT_MS` 不算 viewer。
- **独立状态平面（`session_state_watch`）**：协商该能力的连接可发送 `session_state_watch { ids, known?, max? }`，服务端按客户端顺序取前 `SESSION_STATE_WATCH_MAX = 60` 个 id 订阅并回 `session_state_watch_ack { subscribed, truncated }`（超限记 `session_state_watch_truncated`）；未协商能力的旧端不收到该 ack 或新状态字段。订阅只决定状态推送对象；状态帧复用 `session_tail_state` 的可选字段（`metaVersion/contentOrder` 可省略，带 `summary/tasks/tasksStale/tasksComplete/turnState/stateGap/stateStale/runtimeState`），由 `captureDynamicSnapshotWithOrder`、run manager、`turn-durations` 与任务清册独立组装，不读取 `readModelTail`/`loadModelTail` 或内容 tail 视图；基座缺失时发 `stateStale: true` 最小帧。状态帧只发给可见且聚焦/正在查看（沿用 tail watch 目标筛选）的连接，不占 tail 控制/数据预算；预算丢弃、过期或合并覆盖时为该会话记 dirty-gap，下次状态帧/快照带 `stateGap: true` 且只发一次。客户端按 `(epoch, stateOrder)` 的全局 HLC `compareOrder` 后到优先，不推断缺口；显式 gap 触发一次 `GET /api/sessions/:id/state?since=`（同 epoch `since >= current` 返回 `unchanged: true`），成功应用清除本地 gap，不涉及内容确认。列表接口每行可带捕获时的 `stateOrder`，客户端只接受比本地 observation 更晚的列表行（CAS），更晚的状态帧随后仍可覆盖。状态变化（run/任务/turn_end/用时记录/未读）不要求内容 tail 成功或内容版本变化。
- 信号拆分：`sessions_changed.ids` 非空当且仅当该会话 transcript 内容变化；列表/运行态/标题覆盖/registry 心跳/配置/可见性变化广播 `ids: []`，只刷列表与动态状态，不触发内容窗口重建；`notifySessionsChanged(ids, { reparse: false })` 不把 id 当作内容变化，hub 只有非空 ids 才 `pushWatchedTails`。reconcile 无实际变化不广播、不重推 `session_tail_skip`（记 `reconcile_skipped`），内容失效记 `reconcile_content_invalidated`；layout 只有语义变化才通知。`session_tail_skip` 是能力/模式信号，有已加载窗口时不替换窗口、不请求、不改滚动。
- 回合结束/读侧刷新时序：`turn_end` 结算时钟、写用时记录并触发 `onSessionChanged` 的定点重解析，同时在内存登记 15s 补解析窗口（文件签名基线；仅 `markUnread=true` 的 `finishEditGate` 登记，失败/回滚的编辑 gate 不登记）。watcher flush 按事件绝对路径比较当前签名：变化即定点 reparse 并走既有 200ms 防抖/300ms 合批广播 `sessions_changed`，与未读抑制及外部 tracker 解耦；`running` 会话（如 queued follow-up 立即启动）每窗口至多一次补解析且不推进后续流式基线，窗口过期后未使用的机会可由下一次 flush 补做一次。无新增轮询/定时器，窗口外或事件丢失由后续 `turn_end` 与 60s 对账兜底。
- 设备撤销：先关闭该设备所有 socket，再中止其发起的运行、删除其排队消息；其他设备保留。
- 配对码：`none | live | consumed/expired/locked`；一次性、5 分钟、10 次错误上限、按来源限流；公开入口还需要 QR 里的 secret。流程是 `verify(consume=false) → addDevice → consume`。

不变量：一个配对码最多产生一个设备；撤销后该设备不能再打开终端或发送。

## 12. 持久状态

- `app-state`：整文件 read-modify-write 走文件锁；`clearUnreadIfMatches` 只清窗口看到的那一个标记，避免清掉重连期间的新未读。
- 外部回合未读：`unreadAt` 与 `waitingAck` / `waitingEpisode` 按 episode 去重；ack 过的等待不再通知。
- 实例声明：`server.json` 是状态目录/端口的唯一声明，`instance.lock` 是启动前取得的独占所有权锁（原子创建，按进程身份判陈旧）；启动先核对已有实例身份再 sweep 孤儿进程，确认存活的 Hermit 才拒绝第二实例，监听成功后写 `server.json`。监督模式下 `instance.lock` 由 Supervisor 持有，`runtime/supervisor.json` 是监督状态权威（Supervisor 唯一写，先写它再 reconcile `server.json`）；`writeLease` 状态机（`free`/`granted`/`held`/`releasing`、epoch 与 fencing）与崩溃恢复表（`keep_held`/`resume_releasing`/`resume_granted`/`regrant_active`/`start_new_api`）见 [OPERATIONS.md](OPERATIONS.md#监督模式supervisor-与-api)，此处不重复。

## 13. Web 投递态（当前连接内）

只覆盖当前连接内由 `sendChat` / `editResend` 发出的普通消息的投递确认；不含命令类（`options.command`、`/compact`、native goal control）与 `interject` 等不经这两个入口的路径；投递确认本身不跨 `hello`/快照/`run_resync`/transcript 对账。新会话草稿的乐观详情、提升与回滚见 §13.1。

| 状态 | 字段 |
| --- | --- |
| 发送中 | 内存 `inFlightSends` 有该 `runId` 记录（`itemId` 为该次发送的 `turnUuid`），本地 `RunView.delivery = 'sending'` |
| 已接受 | 收到同 `runId` 且 `item.id === itemId` 的 `user_item`，或同 `runId` 的任意 `run_status`：删记录；reducer 清除 `delivery` |
| 已结束 / 删除 | `turn_end` 清记录与 `delivery`；`run_removed` 兜底清记录；`error rejected`（含 `edit_confirm_failed`）先删记录，再走既有 `restoreRejectedRun`（删 run，`delivery` 随 run 消失） |
| 断线 | 连接状态离开 `online`（控制器同步回调，先于任何新 attempt 的 `hello`）：取出全部记录；无记录直接返回、无副作用；有记录按目标视图恢复输入（见下）、释放对应草稿锁、`drop-run`、记 `delivery_disconnected`（info，`runIds`/`draft`/`restoredToComposer`）、toast 一次 |
| 新连接 | `hello` 直接 `clearInFlightSends`，不保留、不对账；`mergeSnapshotRun` 合并 live 快照不保留 `delivery`，新建/`run_resync` 也不带 |

转移规则：

- WS 写入失败（`!sent`）不记录、不设 `delivery`，沿用现有 toast。
- 确认清除必须显式：`applyRunEvent` 的 `user_item` 仅在 `message.item.id === run.currentTurnId` 时省略 `delivery`（不匹配时保留到 `run_status`）；`run_status` 与 `turn_end` 一律省略；`mergeSnapshotRun` 显式剔除；`drop-run` / `error rejected` 删除 run 时字段自然消失。草稿的 `run_status { sessionId: null }` 只视为服务端接受确认，不回填会话身份、不提升草稿。
- 断线恢复：当前视图就是目标视图（草稿目标 `sessionId: null` 要求当前无会话；已知会话要求当前正看该会话）时先置 `composerDirtyRef = true`：空输入框直接填入，非空输入框把未确认文本按 `appendComposerText` 换行追加、图片用 `appendAttachments` 合并并守 `MAX_IMAGES`；非当前视图不改当前编辑器和 `composerDirtyRef`，只把文本/图片合并写入目标会话草稿（`getComposerDraft` → `saveComposerDraft` + `syncDraftPresence`）或全局新会话草稿（`loadDraft` → `saveDraft`）。每条记录若 `draftRef.current.runId` 匹配则清 `draftRef`/`draftRunId` 释放 `created`/`promptLocked`，再 `drop-run`；全部处理完记客户端日志 `delivery_disconnected`（info，data 仅 `runIds` 逗号串、`draft` 写回草稿条数与 `restoredToComposer` 写回当前输入框条数，不记正文）并 toast 一次，不自动重发。
- 未确认投递断线只按本节恢复并释放对应草稿锁，不做草稿提升；已确认但尚无 `sessionId` 的草稿 run 由 §13.1 对账。

### 13.1 新会话草稿的乐观详情与身份对账

- **所有权**：`sendChat` 成功写入 WS 后，若发送时没有活动会话，记录 owned 草稿 `{ runId, cwd, backend, sentText, sentImages, itemId?, expectsUserRow, sentAt, knownSessionIds }`；同一时刻至多一份。`itemId` 为发送时的 `uuid`（用户转录行 id）；普通提示与纯图片 `expectsUserRow: true`，native goal、slash `/goal` 等无稳定用户行的草稿为 `false`；`sentAt` 取服务端时钟。没有补分配的会话 id，不写 `activeSessionId`，不造 `/session/<runId>` 路由。
- **乐观详情**：草稿 owned 且无活动会话时立即以会话详情呈现（不留在新会话欢迎页）：直接复用本地 run 的行结构与输入器；用户气泡、图片、运行中/停止按钮和流式行可见，输入框清空；`Composer` 的 `draft` 形态隐藏上下文环，编辑重发/分叉/右栏开关不可用；URL 保持 `/`。共享草稿路径在无会话时先拒绝 `/compact` 与 native goal 控制词（toast「先打开一个会话」，保留输入与图片，不写 run、不清草稿），其余发送（含纯图片、`/goal <条件>`）进入乐观详情。
- **服务端身份**：运行时 adopt 会话 id 时，服务端在 Hermit 自己的 `state.json` 起点记录写入不可变 `originRunId = entry.runId`（首次写入优先；`/clear` 新 id 随同一 run 写入；`replaceTitle` 按既有规则替换；`clearSessionOrigin` 同步删除）。列表、`compact=1`、`/sessions/changes`、详情与 `session_tail` 摘要统一带出可选 `SessionSummary.originRunId`；该字段经改名、追加消息、goal active/paused/met、长回合、run TTL 清理、服务端重启与索引重建都不变。服务端在 `hello.capabilities` 宣告 `session_origin_run`；旧服务端没有该能力，旧客户端忽略该字段。
- **提升**：任何帧内已出现的真实 `sessionId` 都同步调用 guarded `promoteDraftSession(runId, sessionId, cwd, source)`：仅当 `draftRef` 仍指向同一 run 且当前无活动会话时生效，设置活动会话、进入 `/session/<id>`、清 `draftRef` 与乐观 run 身份，记 `draft_promoted`（info，data `source`：`session_started`/`turn_end`/`hello`/`run_snapshot`/`run_resync`/`run_event`/`session_list`/`effect`），同一草稿最多一条。`session_started`、带 `sessionId` 的 `turn_end` 草稿分支在本次处理内立即提升，不落入释放所有权的普通结束分支；快照/`run_resync`/`hello`/通用事件同样在 dispatch 后同步提升；effect 只作快照/`run_resync` 已写入 `sessionId` 与暖机的兜底。提升成功后，随后到达的重复 `session_started`/快照/`turn_end` 不再提升、不误回滚或停止。
- **`hello` 快照与缺 run 对账**：`hello` 先清空本地 runs；按 owned draft 的 `runId` 找 `hello.runs` 快照分类：有非空 `sessionId` → 提升；`status !== 'idle'` → 等待后续证据；`status === 'idle'` 且无 session → 回滚（有 `error` 为 `turn_end_error`，`aborted` 为 `aborted`，否则 `connection_lost`）。`hello.runs` 缺该 run 不直接判失败：记下 `hello.revision` 与对账序号，用 `refreshList({ revision, fresh: true })` 拉取不复用旧在途请求的新列表（`fresh` 请求带 generation，旧代次或被更新请求取代的结果不写 store/etag/appliedRevision，也不作为返回值；revision 早于 hello 视为过期丢弃）。每次 await 后校验对账序号、草稿所有权与当前无活动会话，否则丢弃。partial 结果只在存在 `originRunId === runId` 的唯一/多命中时立即提升/未确认；无命中时按 `[200ms, 400ms, 800ms]` 有界重拉，耗尽仍未完整为 `partial_timeout`；列表失败或 null 为 `list_failed`。
  - 新服务端（有 `session_origin_run`）：列表（含 partial）中唯一 `originRunId === draft.runId` 命中 → `session_list` 提升，多命中 → 未确认 `multiple_origins`，正常命中路径不读详情。只有 fresh 完整列表 0 个 origin 命中才判负向：`expectsUserRow === false` 或无 `itemId` → 未确认 `no_provable_item`；否则用有界 `itemId` 证据兜底（origin 记录写盘前崩溃/写失败/状态被清空）：候选限同项目、`backend` 归一（缺省 `claude-code`）等于草稿、排除 `knownSessionIds`、`createdAt` 可解析且在 `[sentAt - 10s, sentAt + 5min]`、按 `|createdAt - sentAt|` 升序（同值按 id）、上限 5 个；超上限 → 未确认 `evidence_incomplete` 且不读遗漏候选；对每个候选经详情接口读取一次，查找 `kind:'user' && id === itemId`（10s 超时、可取消、不打开视图/缓存）；任一详情失败/409/503/超时 → 未确认 `detail_failed`（携带稳定 `code`，字符串 `error.code` 优先，否则数字 `error.status` 映射 `http_<status>`）；全部成功后唯一命中 → `session_list` 提升，多命中 → `multiple_items`，确实无命中 → 回滚 `connection_lost`（新服务端唯一自动回滚分支）。
  - 旧服务端（无 `session_origin_run`）：缺 run 永不自动回滚；有 `expectsUserRow` 且 `itemId` 时复用同一证据候选与详情读取：唯一命中 → `session_list` 提升，多命中 → `multiple_items`，详情失败 → `detail_failed`，超上限 → `evidence_incomplete`；partial 正向命中可提升，无命中等完整结果或重试耗尽 → `partial_timeout`；完整列表 0 命中、不可证明或无 `itemId` → 未确认 `legacy_no_evidence`。
- **未确认内联态**：无法证明时保留 owned draft 与乐观详情（不改 URL、不设活动会话、不自动恢复输入、不自动提升、不自动回滚、不提供失效 run 的停止/插话/排队动作），在乐观详情输入区上方显示持续内联提示（`DraftUnconfirmedBar`，`role="status"`，`data-draft-unconfirmed=<reason>`），操作：「重新检查」重跑同一对账并记 `draft_recheck`（info，失败时 data `reason`、可选 `code`）；「放回输入框」走显式回滚记 `draft_rollback`（reason `user_restore`）；手机在提示下列出同项目候选（复用同一候选规则、排除 `knownSessionIds`、时间窗与上限 5），桌面用侧栏。点候选、侧栏/历史会话或新建会话结束草稿所有权：不恢复输入、不记 `draft_promoted`，记 `draft_abandoned`（info，`source`: `candidate`/`sidebar`/`new_chat`），并作废在途对账。输入新内容、切换会话、新建、重新检查或新 `hello` 都会递增序号/取消在途请求并隐藏提示，迟到响应被丢弃、不覆盖新输入或污染视图。`hello` 清掉本地 runs 后，乐观详情继续以 `DraftOwner.sentText`/`sentImages` 渲染已发送气泡与图片（仅视图兜底，不新建状态源），输入框保持清空。自动对账首次进入未确认记 `draft_unconfirmed`（warn，data `reason`、可选 `code`、`source: 'hello'`；同一状态期间不重复）。`reason` 固定集合：`partial_timeout`/`list_failed`/`multiple_origins`/`multiple_items`/`legacy_no_evidence`/`no_provable_item`/`detail_failed`/`evidence_incomplete`。
- **回滚**：覆盖 `error rejected`（沿用拒绝提示与动作）、无 session 的 `turn_end` 错误（`turn_end_error`）、无 session 的 `turn_end` 中止（`aborted`）、断线（`connection_lost`）、新服务端完整证据 0 命中（`connection_lost`）与用户「放回输入框」（`user_restore`）；`connection_lost` 沿用 toast「连接断开，上一条消息状态未确认，已放回输入框」。回滚释放草稿所有权并丢弃本地 run，回到新会话视图；当前输入文本非空、当前已有图片且发送含图片、发送为 `/goal clear` 时不恢复；否则恢复发送文本，图片仅在当前无图时恢复，纯图片草稿可恢复图片，期间新输入不会被覆盖；恢复时置 `composerDirtyRef` 并同步草稿。日志 `draft_rollback`（info，data 仅 `reason` 与可选稳定错误 `code`，不记正文、图片或附件名）。

## 14. 会话打开与恢复（`sessionOpen`）

状态：`new-chat | reading-cache | waiting | paintable | empty-session | failed | missing | offline`（`web/src/state/sessionOpen.ts`），并携带与 phase 独立的 `content: none | transcript | live`、可选的 `degraded: { kind: failed | offline, code?, retryable }` 与 `suppressLive`。`select` 重置到 `reading-cache`（或记忆/历史缓存命中直接 `paintable` 且 `unconfirmed`，`content: 'transcript'`）；`cache-hit`/`content` 进入 `paintable`（空会话为 `empty-session`；空会话保留已有 `live` 内容，否则 `content: 'none'`，`unconfirmed` 按事件/来源计算而不硬编码），`content` 确认后清 `degraded` 与 `suppressLive` 并写入事件给出的 `unconfirmed`；`live-content` 只在 `content === 'none'` 且未被 `suppressLive` 时置 `live`（不改 phase），`live-content-cleared` 只清 `live`；可见内容由 `hasVisibleOpenContent`（`content !== 'none'`）判定，`reading-cache` 空容器占位只在无可见内容且无渲染行时出现（草稿晋升带上 live 行时直接保留列表），`waiting` 加载占位与 `failed`/`offline`/`missing` 整页面板只在无可见内容时渲染；`canAutoReadOpen` 仅在 settled、非 `unconfirmed` 且内容不是 `live` 时为真，live 行不自动标已读。

失败分类与 404（分类只读连接状态、超时上下文与 HTTP 状态，`navigator.onLine` 仅作旁证不进判定、不改变文案/显示或归属）：请求失败时连接非 `online` 归 `transport`，只进入 `offline` 降级/整页态，由连接状态与恢复驱动重试，不显示数据错误提示；连接 `online` 的失败归 `data`，已显示内容的后台失败进入 `degraded kind:'failed'`，否则进入 `failed`/`missing`，并受协调器一次自动重试与单一数据提示槽管理。`session_open_failed` 带 `classification: 'transport' | 'data'`（`browserOffline` 仅在真实 `navigator.onLine === false` 时附旁证）。

失败与 404：

- `degraded` 接受已 settled（`paintable`/`empty-session`）且有可见内容（`transcript`，或空会话里的 `live` 行），记录后台刷新失败且不改 phase、`unconfirmed` 或 `error`；同值重复为 no-op；`retry` 清 `degraded`，`online` 清 `offline` 降级；界面显示非阻塞状态条与重试，内容保持可读。`reportOpenFailure` 把已 settled 且有可见内容的后台失败（含空会话的 live 行）都路由到 `degraded`，不因内容是 `live` 而落入整页失败。
- `failed`/`offline` 对已 settled 的 `transcript`/无内容状态忽略，但允许空会话里的 `live` 行进入（无可见面板遮挡）；`online` 把 `offline` 转回 `waiting`；`retry` 允许 `degraded`、`failed`（retryable）、`offline` 与有内容的 `missing`，共享同一手动重试入口；`degraded` 重试保持原 phase。
- 404 分两支：持久化 transcript 需有真实行（当前内容为 `transcript`、transcript/memoryRef/tail 记录含行；仅空窗口不算持久 transcript）才清 transcript/memory/tail 缓存，置 `missing` + `content: 'none'` + `suppressLive: true`；`suppressLive` 跨非清除 `missing`/`retry` 保留，直到切会话或确认 `content` 恢复；live-only（无持久 transcript，仅活动 run 的可见 live 行）保留 `content: 'live'` 并进入非阻塞 `missing`（含空会话已 settled 的 live 行），沿用有界 catch-up 重试，run 结束撤销 live 内容后整页 `missing` 生效。`content: 'none'` 的冷打开 404 仍显示整页 `missing`。
- 活动 run 的 live 内容只取可见真实行（排除 `internal` 与原生 goal 控制命令），run 结束（`ended`）即不再算 live 内容；`missing` 带 `clearContent` 时绕过 settled 门控以清掉已删除会话的持久内容。

恢复规则：

- **tail-first 打开与有界回落**：已连接且 `hello` 协商 `session_bounded_detail` 时，冷打开/切回/显式重载的 tail-first 详情请求携带 `bounded=1`（旧服务端或能力缺失不发），响应按确定契约处理：`bounded` 投影按版本 CAS 应用，`current`/`hidden` 保留现有窗口，503 按 `retryAfterMs` 有限重试（每代每会话最多 2 次，失败一条数据提示），422 作废确认并进入单条数据提示与重试；缺少 `bounded` 的旧页不确认/不覆盖已确认窗口。同会话同一时刻只有一个在途有界回落，watch skip 帧触发的回落加入/复用该在途请求。会话级 skip（`oversized`/`incomplete`/`uncertified`/`parse-failed`）只对活动可见会话触发回落；截断项在原位显示提示并可展开/加载完整内容，切换会话再回来后仍以最新有界窗口为准。冷页面在 `hello` 前首次请求仍走现有连接前完整页路径，`hello` 后的补拉/状态平面与确认按新代规则收敛。
- 详情 HTTP（`sessionPage`/`sessionTail`/`sessionDelta`/`sessionMetadataComplete`/`session`）默认截止 `DETAIL_REQUEST_TIMEOUT_MS`＝10s；截止后以 `RequestTimeoutError` 失败，调用方主动取消保持 `AbortError`，两者不混淆。
- 冷打开期间（`waiting`/`reading-cache`）遇到瞬时失败（`RequestTimeoutError`、网络 `TypeError`、HTTP 502–504）时保持 `waiting`，按 `planOpenRetry` 在 `OPEN_AUTO_RETRY_DELAY_MS`＝2s 后自动重试一次（`OPEN_AUTO_RETRY_MAX`＝1）；同窗口内其它并发请求失败不重复消耗预算或提前进入 `failed`。无可见内容时重试仍失败或非瞬时失败才进入 `failed`（retryable 由用户手动重试），`missing`/`offline`/已 settled 不自动重试；已 settled 且有可见内容（`transcript` 或空会话的 `live`）的后台刷新失败改记 `degraded`，不进入 `failed` 面板。
- 取消/被新请求取代/组件卸载的 `AbortError` 不报告为打开失败；收到内容、缓存命中、切换会话、用户手动重试或 `online` 会清掉待执行的自动重试并重置预算。
- WS 断线重连（`setTailConnection` 换 epoch 清确认与 fallback 尝试）后重新 watch/tail 帧或重连触发的详情刷新继续推进同一会话，不需要用户切换会话；未确认缓存仍按既有规则不暴露未读，不因恢复流程提前标已读。

### 14.1 阅读位置恢复（`viewState` / `loadToTarget`）

- **状态**：无记录（跟随最新行）→ 有记录（`restoreRef = saved`，落位中）→ 加载中（`restoreLoading`，store 侧单飞 `historyFlight`）→ 已落位（落位成功后释放临时 `olderAnchor`）或停止提示（`restorePrompt = { sessionId, reason: 'budget' | 'failed' }`）；会话切换或取消回到无活动恢复。位置记录是每会话内存行锚点，只在真实读者移动后更新。
- **进入**：会话挂载先读内存 `viewState`，缺失时异步读 IndexedDB `session-views` 锚点（当前会话受保护，DB_VERSION 9）；无记录置 `pendingBottom + stick`；有记录清 `pendingBottom/stick` 并递增 `restoreToken`。切回时若内存无窗口但 IDB 有 history 缓存，先画 tail 再用 `mergeTailWindowResult` 把更新 tail 合到缓存旧页上，命中可锚定现有范围直接恢复。切会话时浏览器可能把沿用自上一会话的 `scrollTop` 钳到新窗口的 floor；切换 effect 以提交后的实际 `scrollTop` 作为 `ackTop`，该钳制不算读者移动，也不覆盖已保存位置。落位在若干帧内重试；锚点已在窗口内时直接按偏移对齐并释放临时锚点。锚点不在窗口且未尝试过、`hasMoreBefore` 为真时进入加载：捕获当前视口为 TTL 120s 的临时 `olderAnchor`，调用 `loadToTarget`（单飞、开始时取消普通 older/prefetch 并重置其状态）。
- **加载结果**：`found` → 释放 `restoreLoading`、递增 `restoreTick` 重跑落位；`budget`/`failed` → 清 `restoreRef/restoreTriedRef`、保留 `sessionView` 与当前窗口、`keepOlderAnchor` 并设置非阻塞提示；提示的「继续加载」清提示并重新置 `restoreRef`（新 token、从当前游标继续，预算重新计）；`exhausted` → `finishRestoreGone` 清 `sessionView`、置跟随并贴底；`cancelled` 只释放门控。
- **取消**：读者真实滚动（`movedByReader`，不含布局钳制）、发送、回底、切会话（`reader`/`session`）立即清提示与恢复状态、释放临时锚点并中止 `loadToTarget` 丢弃在途页；切会话不把旧锚点应用到新会话。恢复门控期间暂停普通 `evaluateOlder`/静默预取，提示存在时也不自动重发。
- **窗口替换并发**：保留前缀的 `merged` tail 帧不递增 `windowEpoch`、不清恢复、不重置预算，下一页读取最新游标；`reloadDetail`/`loadFull` 或其他 tail 帧导致的整窗替换同理，只有可证明的分支切换（元数据完整且 `turns` 不含基窗最后回合）、`reset` 或 `historyTruncated` 才 `cancelLoadToTarget('reset')`，其结果按 `exhausted` 清记录回底；同分支、partial 或缺 `turns` 的替换保留恢复，在途旧页按新窗口游标重取或直接在新窗口找到锚点（旧页计入页预算；搜索跳转等显式目的地仍按 destinations 规则接管视口）。
- **日志**：每个尝试 token 最多一次 `session_restore_stopped`（`reason`、`pages`、`rows`、`budgetPages`、`budgetRows`）与降级时 `session_restore_degraded`（同一字段），不记锚点文本或消息内容；内容合并缺口自动增量桥接：桥接成功、无法桥接整窗替换、补齐请求失败分别记 `session_content_gap`（`reason`、`result` 为 `bridged`/`replaced`/`failed`），不记正文。

### 14.2 会话大纲与导航跳转（`outline` / `loadAround` / `MessageNav`）

- **大纲状态**：每会话 `OutlineClientState = { sessionId, outlineVersion, total, items（升序连续后缀）, olderCursor, loadedCount, complete, status: idle|loading|error, failureKind?, loadingMore, autoPaused }`。打开首屏落定（`paintable`/已展示缓存或帧）才请求最新页；切会话中止在途请求并恢复该会话缓存（或空），页面隐藏时中止请求并把 `loading`/`loadingMore` 收回 `idle`，重新可见时若当前会话尚无版本或仍需自动补齐则续取一次（错误态不自动重试）；缓存为 16 会话/2 MiB LRU，当前会话受保护。
- **加载与补齐**：`refreshOutline` 先取最新页（首个请求可带 `If-None-Match` 抑或已缓存版本），304 只保持既有条目并检查是否仍需补齐；随后按 `olderCursor` 单飞循环取更早页直到 `complete` 或自动预算 `min(total, 4000)`（`OUTLINE_AUTO_MAX_ENTRIES`）。`outlineVersion` 变化、`reset` 或版本不符的页整份丢弃并从最新页重取/应用（最多重置 2 次），旧页绝不跨版本合并；循环若在仍需补齐时提前退出（如连续重置超过 2 次），`finalizeOutlineFill` 置 `autoPaused=true` 暂停自动补齐，使 `outlineAutoShouldContinue` 为 false 而 `olderCursor` 保留，顶部「加载更早」控件保持可见可继续而不是隐藏且无循环。`loadMoreOutline` 由顶部控件显式触发，追加下一页更早条目且保留已加载条目，`loadingMore` 期间不重复发起；收到 `reset` 时丢弃旧条目并以服务端返回的最新页为种子交回 `refreshOutline` 重启补齐循环，版本不符或无法合并的旧页清空已加载条目后重新 `refreshOutline` 取最新页；普通追加成功由 `settleExplicitOutlinePage` 结算，若自动补齐仍需继续（如自动补齐中途失败后用户点「加载更早」成功追加一页）则从合并后的状态交回 `refreshOutline` 续跑到预算，否则经 `finalizeOutlineFill` 结算并保持 `autoPaused` 与控件可见，不留下自动继续但无循环且按钮隐藏的悬空态，显式加载也不会停在 200/400 条残缺态；后续刷新尝试会清除 `autoPaused` 重新自动补齐。刷新入口只有：首屏落定一次、`turn_end`、detail `reset`/分支切换/`editFrom`/compaction 触发的 `invalidateOutline`、持久窗口出现大纲未含用户行的 300ms 去抖刷新、手动重试（`openState` 失败不触发）。助手流式 delta 不改变用户行，不发起大纲请求。
- **失败与合并**：失败保留已加载大纲（不清空条目、不改 transcript/打开状态），`status='error'` 且首屏已落定后进入顶部单一数据提示槽（固定通用文案「会话更新失败，已显示的内容仍可阅读」+「重试」，不再单独渲染「消息导航加载失败」条），由协调器一次自动重试后显示、成功后清除；按 `sessionId|reason|code` 去重记 `outline_fetch_failed` warn（`reason` 为 `auth`/`missing`/`http`/`timeout`/`network`/`failed`，`code` 如 `http_404`/`timeout`/`network`；不含预览/正文）。合并视图 = 已加载大纲条目 + 已加载窗口用户行 + live 本地用户行，按 `itemId` 去重、窗口/本地预览优先；新 live 用户行立即成为 tick，落盘刷新后按 `itemId` 替换不重复；窗口裁剪/替换/尾帧只影响预览与几何。
- **跳转阶段**：目标行已在窗口直接 `jumpToItem`（平滑锚定到所属回合头）；否则按大纲索引与窗口边界判上下方：
  - 上方：捕获临时 `olderAnchor` 并调 `loadToTarget`（共享单次 6 页/1200 行预算，不超 `WINDOW_ROWS`）。`found` 落位（`jumpToItem` 开始时释放临时锚点）；`budget` 且本页仍新增行时保留窗口与锚点、显示「继续加载到该消息」，重试开新预算继续；预算无进展（无新增行或窗口余量不足）转 `around`；`failed` 保留窗口与锚点、显示「无法跳转到该消息」可重试；`found` 落位前被取消或 `cancelled` 转入 settle 后释放锚点；`superseded` 不触碰新跳转持有的锚点；`exhausted` 先释放临时锚点再清保存视图、置跟随贴底并提示（避免后续布局补偿把视口拉回跳转前位置）。
  - 下方或回退：`loadAround` 单飞调 `api.sessionPage(around=<itemId>, limit/maxBytes=现有页预算)`，成功整窗替换 transcript/`detailRef`/`memoryRef` 并清旧游标与 `olderAnchor`（窗口 ≤`WINDOW_ROWS`，遵守 `hasMoreBefore && !before` 不写缓存，绝不写 `tail-segments`），再挂目的地落位；`reset` 不改变窗口，调 `invalidateOutline` 重取大纲并显示「该消息已不存在」；`failed` 不改变窗口并显示「无法跳转到该消息」可重试；超过窗口行数的响应按失败处理。
- **满窗滑动与恢复**：`WINDOW_ROWS=2000` 内，跟随尾部时裁最老端；离开尾部向上翻到满窗时窗口向更早方向滑动，`slideOlderWindow` 只裁掉距读者至少一屏的最新端行并保持锚点/scrollTop，记录客户端局部 `forwardBoundary`（不新增协议 cursor）。向下回到边界时 `loadForward` 单飞调用现有 `api.sessionPage({around: boundary})`，`mergeForwardPage` 追加页行并对称裁最老端，仍 ≤`WINDOW_ROWS`；回底、切会话、回到底部按钮、显式重载与 tail 整窗替换取消/清边界。旧端仍可经 `before` 重新加载。
- **取消与并发**：新点击取代旧跳转（旧请求 abort、旧结果忽略），在途请求按会话/请求序号/大纲代次校验，切会话丢弃不串会话；位置驱动的更早加载靠近顶部一次一页、prepend 保锚点，离开阈值自然停，切会话/回底/读者接管取消，失败停可重试；`loadForward` 也随切会话/回底/显式重载取消。加载期间读者滚轮/触摸/翻页键、发送或切回过取消当前跳转并恢复自由滚动；任务落定后释放手势监听。所有阶段不置 `openState=failed`、不清已显示内容。
- **日志**：每次跳转结束按 `sessionId|reason|pages|rows|usedAround` 去重记 `outline_jump_stopped` info（`reason` 为 `found`/`exhausted`/`budget`/`failed`/`cancelled`/`reset`，`pages`/`rows` 为本次加载量，`usedAround` 表示是否走整窗替换），不记目标文本、预览或会话内容。服务端大纲读取失败记 `outline_read_failed` warn（`sessionId`/`code`）。

## 15. Web 连接生命周期（`connectionController`）

状态只有 `connecting | online | recovering | reconnecting | unauthorized`（`connected` 仅 `online` 为真）；`navigator.onLine` 不作为状态机输入、活性证据、失败分类或提示文案/显示条件，浏览器 `online`/`offline` 只作恢复输入（提前触发探测/重连/reconcile）。

- 连接代际 `connGen`：初值 0，每次完整 `hello` 完成 +1 单调递增；确认、请求、reconcile 结果与状态观察都绑定 `connGen`，旧代结果只能写缓存，不得应用到当前视图或点亮/清除新代状态；`epoch` 与 `connGen` 相互独立，任一变化清空当连接确认与水位。
- 两层就绪：当前 attempt 收到完整 `hello` 后立即 `protocolReady`，`hello` 处理函数内可发 `run_resync` 等协议控制帧；`hello` 处理返回并提交后才置 `online`，用户动作与 `client_state`/`session_watch` 等 UI 上报只在此层开放。
- attempt 带 generation，覆盖取 ticket（8s）→ 建 WS（10s）→ 等 `hello`（10s），每阶段有 deadline；取 ticket 由 `TicketGate` 定时超时，建 WS 与等 `hello` 由控制器自设定时器推进（不依赖外部 `tick`）。超时、取消、被替换、阶段推进或 `dispose` 都清除/重设定时器并关闭旧 socket、abort ticket、清探测与定时器，旧代次的帧/回调/close 忽略。任意时刻最多一个当前 socket。
- 半开替换（仅客户端）：恢复触发（可见/resume/online/focus/pageshow/手动重试）到达时，若 attempt 处于 `awaiting-hello`（任何时刻，不等 deadline）或 `online` 但距最后入站已超过一个心跳周期（25s），立即 `replaceAttempt`（新 ticket + 新 socket，旧 socket 丢弃），不等退避或宽限，记 `conn_attempt_replaced`（`connGen`/`phase`/`reason`/`ageMs`）；探测 deadline 到期也走同一替换。计划/退避中的恢复触发仍单飞替换当前 attempt。服务端不承担客户端收到 `hello` 的判定，不新增握手/首帧超时，长期死连接由既有 `ws_timeout` 兜底。
- 探测：恢复事件（可见性/focus/online/pageshow/offline、`hermit:resume`）与心跳（25s）发起单飞 `ping{t}`；只有匹配本次 `t` 的 `pong` 清除 pending probe，服务端 `ping` 或其它入站帧只刷新被动活跃时间；探测 deadline（恢复 2.5s、心跳 10s）到期或 socket 关闭才替换。探测期间不离开 `online`。
- 短暂恢复（`recovering`）：`online` 因可恢复原因（探测超时、socket 关闭、4001 令牌刷新、4003 溢出等）丢失后先进入 `recovering`，开始 5s 宽限（定时器与 `tick` 都推进）；宽限内新的 socket 完成 `hello` 即回到 `online`，宽限到期仍失败才转 `reconnecting`（reason `recovery_timeout`）。`onOffline` 在离开 `online` 时同步触发一次并带 `recovering` 标记；非 `online` 状态期间用户动作仍被拒绝，不做离线排队。`retryNow`、`unauthorized` 与 `dispose` 清除宽限。
- 退避：`min(800ms * 2^n, 5s)` × 随机 `[0.5, 1]`；`hello` 完成并稳定在线 10s 后才把重试计数清零；手动重试与恢复事件立即单飞 attempt。4001 在可刷新桌面令牌时重连，否则与 4002 一样进入 `unauthorized`；4003 走普通重连；1006 先经 HTTP 健康检查区分令牌失效。
- 外部时钟：定时器正常运行时由控制器自身定时器推进 attempt deadline、退避、探测、心跳与稳定窗口（浏览器、移动壳、旧桌面壳不需要 `tick`）；桌面壳主进程另按窗口的保活声明每 10s 发 `hermit:keepalive-tick(now)`，`tick(now)` 与内部定时器共用同一 deadline 判定，同时检查 pending probe、attempt deadline、到期退避、稳定窗口与心跳，因此隐藏窗口渲染定时器被冻结时仍能推进重连/超时替换，重复触发不会二次替换。主进程在 `powerMonitor.resume`/`unlock-screen`、窗口 show/restore/focus 发 `hermit:desktop-resume`，渲染层归一为 `hermit:resume`；旧壳缺方法时静默降级。
- 离线动作：连接未 `online` 时所有产生服务端状态或外部动作的入口（发送、插话、队列、停止、审批/提问/权限、plan handoff、模型/推理档/模式切换、刷新能力等）不发帧、不乐观改本地状态，保留输入；`recovering` 期间提示「连接正在恢复，请稍后再试」/「…刚才的内容未发送，稍后重试」，`reconnecting` 期间提示「连接已断开，正在重连」/「…输入已保留」；`Composer` 只按无项目/无 cwd 等真实条件禁用。断线按 §13 回退未确认发送并提示放回输入框（`recovering` 时用「连接正在恢复，上一条消息尚未确认，已放回输入框」），新 `hello` 清空旧 in-flight；无离线 outbox/自动重发。
- 恢复协调器（`web/src/state/connectionRecovery.ts`）：`reconcile(reason)` 仅在 `online` 且页面可见时执行，原因含 `hello`/`online`/`visible`/`resume`/`focus`/`manual`/`skip`/`state_gap`/`request_failed`/`epoch_changed`；`hello`（新 `connGen`）重置该代确认并补拉 `list`、当前会话内容/状态/大纲（及可见时的子代理、系统提示词）；可见/恢复/聚焦补拉列表、当前会话状态/内容与大纲（隐藏页面只标记待补，不拉取）；`online` 事件只作恢复输入，不直接改提示或分类。每 scope 单飞，新代/新 epoch/新原因丢弃旧在途结果；每个数据 scope 自动重试一次后仍失败才进入 `error`，成功即清；`conn_reconcile` 按代/原因/scope 合并去重记一条（`connGen`/`epoch`/`reason`/`scopes`/`durationMs`/`outcome`）。
- 确认语义：tail 确认键为 `(epoch, connGen, metaVersion, contentOrder)`；同 `connGen` 内服务端内容推进（`sessions_changed` 等）或会话级 skip 使旧确认失效，切回会话时缓存可立即绘制但视为未确认，后台向服务端验证；断线、换 `connGen`、换 `epoch` 清空旧确认与在途结果。
- 单提示条状态机：聊天区顶部 `transcript-notices` 叠层四类提示共用同一槽位，任何时刻最多一条，优先级 `connection > data > restorePrompt > jumpNotice`，高优先级显示时低优先级不并排渲染，清除后按优先级接管且不残留；`jumpNotice` 被压制时丢弃不重复，`restorePrompt` 保留到用户操作或切会话。连接提示：`recovering` 永不显示（5s 宽限内静默自愈）；`reconnecting` 显示「连接已断开，正在重连…」+「重试」（触发替换 attempt 与 `reconcile('manual')`），`online` 立即清除；首次 `connecting` 超过 1.5s 显示「正在连接…」；`unauthorized` 走既有鉴权界面；不再存在离线专属文案/无按钮分支。数据提示：仅 `online` 且首轮 reconcile 完成后，当前会话内容、大纲、更早消息等数据错误共用一条固定通用文案「会话更新失败，已显示的内容仍可阅读」+「重试」，成功权威响应或切会话立即清除；`connStatus !== 'online'`、处于恢复或首轮 reconcile 时不显示；`transport` 失败不产生数据提示。提示出现/收起各记一次 `conn_notice`（`kind`/`action`/`status`/`elapsedMs`/可选 `scopes`）。
- 状态平面时序：`connGen`/`epoch` 是状态 observation 的边界，换代或换 epoch 清空旧 observation 与 gap；`session_state_watch` 订阅集合随可见会话列表变化重建，最多 60 个，超限 `truncated` 只触发列表状态兜底一次，不循环订阅；状态帧、`/state` 快照与列表 `stateOrder` 只用 `compareOrder` 后到优先，显式 `stateGap` 才补拉且同 epoch 只补一次，pending/预算丢弃才标 dirty-gap。digest 用时由 `turnState` 驱动：`working` 可见时本地插值，`waiting` 冻结，结束/重连/快照以服务端 `workedMs` 校正，隐藏时不外推。
- 日志：`ws_status`（`previous`/`status`/`reason`）、`ws_reconnect`（`attempt`/`delayMs`/`reason`）、`ws_ticket_failed`、`ws_open`、`ws_closed`、`ws_handler_failed`、`conn_attempt_replaced`、`conn_reconcile`、`conn_notice`、`session_tail_skip`（含 `reason`/`scope`/`action`/`attempt`）、`session_bounded_unverified`、`session_detail_bounded`、`session_state_watch_truncated`、`state_watch_truncated`、`session_state_refetch`；不记消息正文、草稿或附件名。

