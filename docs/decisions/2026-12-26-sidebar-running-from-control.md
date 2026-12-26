# 侧栏运行信号统一从 control 派生

Status: accepted (2026-12-26)
这不是现状依据；当前行为见 [DESKTOP-REMOTE.md § 后台任务](../DESKTOP-REMOTE.md#后台任务) 与 [USAGE.md § 2. 会话](../USAGE.md#2-会话)。

## 问题

后台 job 在运行、但 Claude 守护进程本身空闲（`claude --bg` 在后台 shell 运行期间）时，服务端统一 `control` 已是 `background/running`，而旧 `SessionSummary.running` 仍为 `false`（它只表示 Hermit run 或外部进程正在生成）。侧栏各消费点仍各自回退读 `session.running`，于是这类会话不转圈、不归入「正在运行」、收起项目头不呼吸；同一套运行状态在侧栏、项目视图、最近活动与注意力里各判各的，容易继续分叉。CLI job 的回合结束后（`state: "done"`）后台任务仍可能运行，服务端必须把这类 job 仍归为 `background/running`，否则 `background/finished` 会被当成「没有工作在推进」而不显示运行中。

同时，列表运行信号必须随 `control` 变化重算，但 `control` 带着随流式/刷新变化的 `revision` 与 `fork.token`，不能整对象作为列表结构字段。前序决定 [2026-12-20-session-list-background-running.md](2026-12-20-session-list-background-running.md) 已确定本地 run 的列表运行信号（`runRunningInList`）；本记录补上 `control` 这另一半并合并为唯一派生。

## 决定

- **唯一派生**：`sessionRunningInList(summary, runs)` 先判本地持有，再决定来源。本地持有必须是「未结束的 run，或仍有运行中后台任务的已结束 run」；只有此时取 `runRunningInList` 的结果并压过可能滞后的 `control`。只保留的已结束无任务 run（错误提示、本地通知）不算本地持有，回落到 `control`。
- **control 映射**（`controlShowsRunning`）：`background/running`、`external/running`、`external/background` 为运行中；`background/blocked`、`background/finished`、`external/waiting`、`external/idle` 与无 control 为非运行。运行中表示有工作在推进；等待用户、已结束且没有活跃后台任务仍占用与空闲占用只占用会话，不冒充工作。
- **`done` job 是否仍在运行**：CLI 回合结束后（`state: "done"`）后台任务仍可能运行（实测 `inFlight.tasks > 0`，`fan` 中运行中条目没有 `doneAt`）。服务端 `scanBackgroundJobs` 对 `done` 且 `inFlight.tasks > 0` 或 `inFlight.queued > 0` 的 job 归为 `phase: 'running'`、`action: 'stop'`（`stateClass` 保持 CLI 的 `done`，动作校验按 `phase` 而非 `stateClass`）；任务清空后才归 `finished`/`release`。`inFlight` 缺失（旧 CLI 产物）或字段畸形按无活跃任务处理，不臆造运行中；`fan` 保留已完成条目（带 `doneAt`），长度不作活跃判据；不可读、缺失或未知 `state` 维持既有 unreadable 保守占用。因此 `background/finished` 仅指已 done 且没有活跃后台任务，`background/running` 覆盖回合进行中的 `working` job 与 done 但仍有活跃后台任务的 job。
- **`done`+活跃任务的动作对齐 CLI**：实测 Claude Code 2.1.358 对 `state: "done"` 且 `inFlight.tasks > 0` 的 job：`claude stop <id>` 退出 0 但只杀掉 daemon（daemon 日志 `bg settled <id> (killed)`）、把后台 shell 写入 `jobs/<id>/adopt.json`（`origin:"exit"`），`state.json`、job 目录和后台 shell 都保持不变，所以以「目录消失或 `stopped`」为后置校验的 stop 永远失败；`claude rm <id>` 退出 0（输出 `removed <id>`），删除 job 目录并终止后台 shell，是 CLI 对已退出会话的原生命令（`claude rm --help`：works on already-exited sessions）。因此 Hermit 对 `done`+活跃任务的 `stop` 动作执行 `claude rm`，重扫要求 job 目录消失；`finished` 的 `release` 仍执行 `claude rm` 并要求目录消失；`working`/`blocked`/不可读仍执行 `claude stop` 并要求目录消失或 `stopped`。`rm` 非零退出返回 `session_background_action_failed`，脏 worktree 输出（任何 `rm` 动作）返回 `session_background_dirty`；失败时 job 事实、control 与 revision 不变，可在条件满足后重试，成功占用解除。`control.action` 仍为 `stop`、侧栏仍显示运行中、详情浮层仍是「停止任务」与「停止任务后就能在这里继续输入」，与 `rm` 实际终止后台任务并释放会话的效果一致。
- **SDK busy 校正**：`external/running` 且 `turnEnded === true && runningSource === 'external'` 视为非运行，对齐服务端 `mergeRunStatus` 的历史判定（SDK registry 行的进程级 busy 可能在回合结束后残留）；terminal/desktop 写者与 `background` 相位不受影响。
- **单一消费点**：`App` 的 `runningSessionIds` 从会话列表快照与本地 run 集合一次算出（列表外但仍有带 `sessionId` 的 run 按 `runRunningInList` 兜底）；侧栏行、收起项目头、`buildActivitySections`、`hiddenGroupAttention` 只读这个集合，删除各自对 `session.running` 的回退。等待黄点、未读点、通知、删除门禁与输入框门禁的语义不变：`isExternalWaiting`/`isUnseenExternalWaiting` 仍认既有 `held`/`heldBy`/`waitingEpisode` 字段，`deriveSessionControl` 与 `assertWritable` 不动。
- **结构判定只跟派生信号走**：`sameStructure` 在既有结构字段之后追加 `controlShowsRunning(a) === controlShowsRunning(b)`；原始 `control` 不进 `STRUCTURE_FIELDS`。运行信号翻转（含只翻 `runningSource` 使校正生效）会递增 `structureVersion`、重建结构快照并通知结构订阅者；仅 `revision`/`fork.token` 变化仍是行内更新，只通知该行实体订阅者。

## 考虑过的方案

- **服务端把 `running` 改成包含后台任务**：会改变协议语义，输入框空闲判定、删除/写入守卫与外部消费者都依赖「回合在跑、暂停不算」的旧定义；展示层需求不应改协议，否决。
- **把原始 `control` 放进 `STRUCTURE_FIELDS`**：`revision` 与 `fork.token` 随流式刷新、分叉计划重算而变，会让整张列表快照在无关变化上反复重建，破坏行内字段不重建快照的既有规则，否决。
- **把 `blocked`/`finished`/`idle` 也算运行中**：等待处理与占用不是有工作在推进，会把转圈、最近活动分组与项目呼吸都误报；等待黄点仍由既有等待字段负责，本次不新增 `blocked` 提示，否决。
- **保留消费点各自的 `session.running` 回退**：两个信号会再次分叉，且 `background/running` 时旧字段为 `false`，正是要修的问题，否决。
- **`done`+活跃任务继续走 `claude stop` 或先 `stop` 再 `rm`**：`stop` 对已退出会话只杀 daemon、写 `adopt.json`，state 和目录不变且后台 shell 仍在，后置校验失败；再补 `rm` 多一次无效动作，`adopt.json` 也不是 Hermit 要的结果。直接走 CLI 为已退出会话提供的 `rm` 一步完成，否决 `stop`/`stop`+`rm` 组合。
- **对 `done`+活跃任务改用 `release` 动作**：占用期间后台任务仍在运行，归 `finished`/`release` 会把侧栏运行信号和详情文案改成「已结束」，与事实不符，否决。
- **本地持有 = 该会话存在任意 run**：客户端会保留已结束的 run（错误/本地通知），孤立保留的旧 run 会永远压住 `control`，要求重连/清理前一直不转圈，否决。

## 代价

- 列表缓存只保留 `running`、剥离 `control`（`control` 是 live-only 字段）：冷启动/刷新瞬间从缓存画出的列表没有 `control`，等实时列表到达后运行信号才补齐；这是不缓存 live 占用字段的既有取舍，不用旧 `running` 补画以免出现过期转圈。
- `external/running` 的校正依赖 `turnEnded` 与 `runningSource`：服务端缺 `runningSource` 的旧环境或未归类来源仍按运行中显示，向前兼容但不做猜测校正。
- 悬停卡的 `运行中` 状态已由 `runningSessionIds`（control 驱动）派生；后台任务计数与 `activeTurn` 仍只读本地 run 信号（`useSessionRunSignal`），因此 control 驱动的外部/后台运行行悬停卡显示「运行中」但没有后台任务计数；`externalLive` 第二行活动文案继续读旧字段，属两套展示层各自既有契约。
- `background/blocked` 在侧栏没有等待黄点与通知（只有详情页占用浮层与等待文案），本次不新增，保持无额外提示。

## 验证

- 单测：`tests/unit/sessionControl.test.ts`（`controlShowsRunning` 全相位表与 SDK busy 校正、原始 `control` 不在结构字段锁）、`tests/unit/sessionStoreControl.test.ts`（运行信号翻转触发结构重建；`revision`/`fork.token` 与同 control 的预览更新保持行内；`applyServerControl(null)` 翻转；仅 `runningSource` 翻转触发结构）、`tests/unit/session-list-running.test.ts`（`sessionRunningInList` 各态、本地持有优先与保留的已结束无任务 run 不压 `control`）、`tests/unit/activity-grouping.test.ts` 与 `tests/unit/attention.test.ts`（只认传入集合，旧 `session.running` 不再生效，等待仍优先）。
- 服务端单测：`server/src/claude/background-jobs-action.test.ts`（done+`inFlight.tasks`/`queued`>0 → running+stop；drained/旧产物/畸形字段 → finished+release；stop 对 done+活跃任务执行 `rm` 并要求目录消失、`rm` 脏 worktree/非零退出/目录仍在的错误码与可重试、release 拒绝 done+活跃任务、mixed 目标按 `job.stateClass` 分别走 `stop`/`rm`；stopped/unreadable 不变）、`server/src/claude/background-jobs.test.ts`（done+活跃任务仍持有会话，`stopped` 或目录移除后释放）、`server/src/agent/session-control.test.ts`（done+活跃任务 → `background/running` 与 `stop`，任务清空 → `background/finished` 与 `release` 且 revision 变化；done+活跃 stop 成功移除 job 后 control 清除；dirty/失败后 control 与 revision 保持、可重试；done+活跃任务不允许 full fork）。
- 沙箱 e2e：`tests/e2e/sidebar-running-control.spec.ts` 以拦截 `/api/sessions`、`/api/sessions/changes` 改写既有语料的 `control`（不启真实进程、不建后端夹具），覆盖七个相位、SDK busy 校正、项目头呼吸、活动视图分组、等待点/未读不误报，以及经 pin 翻转触发 `sessions_changed` 的 running→非 running 无刷切换；截图在 `artifacts/sidebar-running-control-{project,activity,finished}-light.png`。相关既有侧栏/注意力/悬停卡 e2e 与 `pnpm verify` 一并回归。
