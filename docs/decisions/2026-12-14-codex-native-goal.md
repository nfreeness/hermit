# Codex 原生目标由一个长驻 run 持有

Status: accepted (2026-12-14)
当前行为见 [CLI-PARITY.md](../CLI-PARITY.md#4-codex-运行时)、[ARCHITECTURE.md](../ARCHITECTURE.md#5-运行模型) 与 [STATE-MACHINES.md](../STATE-MACHINES.md#1-会话运行)。

## 问题

Codex 的目标由运行时自己驱动：`thread/goal/set` 之后，运行时在每轮结束时自己开下一轮，
直到目标完成、暂停、清除或失败。Hermit 的 run 模型原本是「一条消息一个 run，`turn_end`
释放会话、唤醒队列」。两种语义直接冲突：

1. 如果每个自动回合都结束 run，后续回合的审批、提问、插话就没有 sink；运行时却会继续开回合。
2. 如果下一个 run 在循环中途启动，它会和仍在占用 thread 槽位的循环抢 writer lock。
3. 如果由 Hermit 反复发提示词来「续跑」，等于在运行时之外再造一个 agent 循环，违反
   「Hermit 不实现自己的 agent 循环」。

目标状态也存在同样的问题：清除是运行时操作，rollout 里不一定留下可读的行；刷新页面后
只看 transcript 会把已清除的目标读回来。

## 决定

**一个原生目标循环由一个长驻 run 持有，直到目标停止。**

- `/goal`、`/goal resume`、`/goal clear` 转成 `thread/goal/{set,clear}`，不发给模型。
  设置条件时 run 照常回显这条提示词，live 视图立即显示为用户气泡，和 Claude 的
  `/goal` 行一致；它没有 transcript 行，重连时由 run 快照重放，目标停止后随 run 消失。
  `resume` 与 `clear` 是控制动作，不显示。
- 运行时自动开的回合之间不结束 run，也不释放 thread 槽位；这些回合的 `turn/completed`
  只结算当前回合。目标完成、暂停、清除或失败时，驱动发一次 `turn_end`。
- 循环间隙没有活动回合，但用户消息仍直接下发：间隙用 `turn/start` 开一个带该消息
  `clientUserMessageId` 的新回合，有回合在飞时走 `turn/steer`；不走 Hermit 队列，
  因为队列会等一个只在目标停止时才来的 `turn_end`。
- 暂停或中断先把目标在本地与运行时都置为 paused，再结算 run，避免 sink 消失后运行时
  继续自动开回合。
- 结束循环前用 `thread/read` 向运行时确认状态：`active`（含等待审批/输入）的回合还在跑，
  等它的 `turn/completed` 再结束；只有 idle 才释放槽位，不凭本地没收到 `turn/started` 猜。
  运行时的回答同时记入本地回合状态。间隙里按停止走同一条确认：运行时已开下一回合但
  `turn/started` 未到，就按「回合 id 未知」关连接销毁；确认 idle 才本地释放。
- 读回目标（`thread/goal/get`）与 `/goal` 命令（`thread/goal/set` / `clear`）都是启动序列
  与间隙插话里的 await。停止可以落在这段窗口里，所以每次 await 之后重新检查
  `aborted || ended`。硬停这时不立即结算：槽位保留到请求应答，否则下一个 run 会在
  旧命令落地前接管同一 thread。应答后由发出请求的调用方暂停可能刚被置为 active 的
  目标，再用 `thread/read` 确认运行时有没有已经开出的回合：有就关连接销毁，没有才
  释放槽位。不能让运行时拿着 active 目标、对着一个没有 sink 的连接继续开回合。
- 后续回合由运行时自己开，不经过 Hermit 的 `turn/start`；因此运行中改模型、推理档或权限
  要写 `thread/settings/update`，不能只改下一次 `turn/start` 的参数。
- 打开会话时用 `GET /api/sessions/:id/goal` 向运行时读回当前目标（共享操作连接，
  不加载 thread、不占 writer lock）；live `goal_update` 优先于这个快照。rollout 的
  `readGoal` 返回 `undefined`，只把完成快照用于「目标已达成」notice 和会话标题，
  不拿最后一条目标行推断当前状态。
- 运行时目标状态按原值保留：`paused` / `blocked` / `usageLimited` / `budgetLimited`
  都是 `paused: true`，并分别带 `blocked: true`、`limited: "usage" | "budget"` 与
  `tokenBudget`，不与普通暂停混同。受阻与受限不是活跃循环，不占循环、不提升输入为
  立即送入、不释放队列；预算受限不提供继续按钮，只能清除后新建。`/goal resume`
  返回非 active 时先更新真实目标状态，再以 `goal_budget_limited` /
  `goal_usage_limited` / `goal_blocked` / `goal_resume_refused` 拒绝，不发起新回合；
  编辑条件只发 objective、不隐式清预算。运行时协议不提供原因文案，真实受阻 / 受限
  会话没有 `reason`，界面以状态标题与 token 进度（`budgetLimited`）呈现。

## 考虑过的方案

- **不支持原生目标**：语义最简单，但 Codex 已经提供目标能力，界面只能一直报
  `goal_unsupported`；与「按运行时实际行为工作」的方向相反。否决。
- **每个自动回合一个 run**：审批、提问与插话没有稳定的接收者，且下一回合会和循环争
  thread 槽位。否决。
- **Hermit 自己发提示词续跑**：需要在 Hermit 里重建目标判定、预算与完成检测，
  等于第二个 agent 循环。否决。
- **另起一个观察进程跟随循环**：writer lock 只属于加载 thread 的进程，观察进程拿不到
  同一 thread；多一个进程也不会让事件有稳定 sink。否决。

## 代价

- 一个目标循环会长时间占住 run、连接与 writer lock；目标停止前外部 `codex resume`
  不能接管同一 thread。
- 「停止」在目标循环里表示暂停目标并结束循环，不等同于普通回合的「只中断当前回合」。
- 循环间隙没有活动回合，空闲回收、队列派发与状态展示都要显式识别这个状态。
- 预算受限目标无法直接恢复：编辑条件不会清除运行时预算，解除预算需要清除目标后重新
  新建；界面不显示无效的继续按钮。
- 运行时若在 Hermit 不知情时结束目标，仍要靠 `thread/goal/updated` / `turn/completed`
  收尾。连接崩溃时无法再补发暂停：目标留在运行时侧，按普通 run 崩溃结算；下一条消息
  `thread/resume` 读回后仍为 active 时，新的 run 继续持有这个目标循环。

## 验证

- `server/src/codex/driver/runner.goal-loop.test.ts`：自动回合不让 run 结束、间隙停止保留
  进程与后台终端、清除/暂停/完成后只发一次 `turn_end`、循环中插话与设置变更、失败收尾；
  `budgetLimited` / `usageLimited` / `blocked` resume 拒绝与恢复、编辑保留预算、steer 拒绝
  透传错误码且不影响当前回合。
- `server/src/codex/driver/runner.test.ts`、`server/src/codex/rollout/rollout.test.ts`：
  `/goal` 命令转 RPC、目标状态映射、完成 notice 与读回。
- `tests/e2e/goal-mode.spec.ts`：输入框创建目标、目标条、发送边界拒绝图片/会话引用。
- 手工回归见 [REGRESSION.md](../REGRESSION.md#清单) 的「目标循环」。
