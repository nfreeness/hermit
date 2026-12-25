# 统一回合计时展示，按运行时落盘计时事实

Status: accepted (2026-12-17)
当前行为见 [CLI-PARITY.md](../CLI-PARITY.md#1-会话与上下文)、[STATE-MACHINES.md](../STATE-MACHINES.md#11-回合时钟与用时记录) 与 [OPERATIONS.md](../OPERATIONS.md)。
2026-12-25 更新：下方「`turn_end` 用 `message.durationMs ?? clock.activeMs`」已被 [2026-12-25-turn-status-display.md](2026-12-25-turn-status-display.md) 取代（Hermit 时钟运行时统一用结算后的活动时钟）；Hermit 记录、读侧叠加与 Codex 不写记录的部分仍有效。

## 问题

[2026-11-27-turn-clock.md](2026-11-27-turn-clock.md) 确立了「回合起点由服务端记录、用时是模型活动时长」以及「完成时优先用 CLI 的原生时长」。实际运行中暴露了两个缺口：

1. **live 与落盘不是一把尺**：Hermit 驱动的 Claude 回合在暂停等后台任务时冻结时钟，唤醒后等首个模型帧才恢复；而 transcript 经常不写 `turn_duration`，刷新/重启后 digest 回退到整段行跨度，把等后台任务、唤醒准备和重试的时间都算进去。已有 `turn_duration` 时它是 CLI 的按段墙钟，也不等于 Hermit 的活动累计。
2. **等待态被画成已完成**：暂停期间 UI 把 `turnActiveMs` 冒充完成时长，标题行显示「已完成 1分4秒」，恢复后又跳回「工作中」；`paused && aborted` 也需要保留已取消/已中断而不是退回等待态。

## 决定

- **统一展示契约，事实按运行时**：所有运行时共用一套回合状态（工作中 / 等待中 / 已完成 / 已取消 / 已中断 / 失败）与同一个标题行；回合边界、插话是否新开回合、暂停/恢复与原生时长由各自 harness 声明或上报（`steerOpensTurn`、`workedTime`）。状态优先级 `ended` > `paused` > `working`；暂停冻结态用显式 `frozen` 入参，`paused && aborted` 显示已取消/已中断 + 冻结 `turnActiveMs`，`paused && !aborted` 显示 `等待后台任务`/`继续处理中` + `已工作` 冻结时长；都不走 `workedDuration` 的回退。暂停不再伪造完成 `durationMs`；`assistant_started` 后转回「工作中」并从冻结值续算，`run.aborted` 不长期压制后续模型输出。
- **Hermit 记录最终 workedMs**：Claude 声明 `workedTime: 'hermit'`。`RunManager` 在 `turn_end` 与每次切回合（`adoptSteerTurn`、原生目标循环自动回合的 `assistant_started`）前统一 `settleAndRecordTurn`：结算活动时钟，按 UI 回合 id（`turnUuid`）把最终值写入 Hermit 状态目录 `~/.hermit-ai/turn-durations.json`（`turn_end` 用 `message.durationMs ?? clock.activeMs`，切回合点用结算后的 `clock.activeMs`，写入先于 `onSessionChanged`/广播）。每会话保留最近 200 回合、全局 500 会话、180 天过期；写失败静默忽略，只读目录不抛。
- **读侧在缓存外叠加**：`claude/store.ts` 的 `getSession` 返回前按 `turn.id` 叠加记录，返回新 turn 对象、不改 `parseSessionFile` 缓存对象，也不改 `TurnInfo.source` 枚举（保持 `'native' | 'span'`，避免触碰协议、移动端与导出）。优先级 Hermit 记录 > 原生 `turn_duration` > 行跨度；无记录的外部/旧会话保持原生 > 跨度。记录文件损坏、缺失、写失败或状态目录被清后退化到原生/跨度，这是接受的降级。
- **唤醒/暂停语义固定**：暂停等后台任务与唤醒后到首个模型帧（`message_start` 或非 synthetic `assistant`）之间的等待不计入活动时长；首帧后活动段保持到再次暂停或结束，期间重试计入。唤醒不切 UI 回合，带新 `promptId` 的 `<task-notification>` 仍归原回合（补 parser 测试锁住）。
- **Codex 不写 Hermit 记录**：`workedTime: 'native'`，继续透传运行时 `duration_ms`（中止回合有原生值也照常转发），无原生时回退跨度；`turn/steer` 并入当前回合（`steerOpensTurn: false`），没有 Claude 式暂停唤醒。Codex 的目标循环回合 id 存在别名映射，不套用 Hermit 记录。

这是对 2026-11-27 裁决中「完成时优先用 CLI 的原生时长」的有意口径偏离：对 Hermit 驱动的 Claude 回合，记录优先于原生，是为了让 live 与刷新/重启后的同一回合一致；原生时长仍用于 Codex、外部会话与没有记录的旧会话。

## 考虑过的方案

- **全部改成 CLI 墙钟（从 turn 开始全算）**：live 与 CLI 的 turn 时长一致，但把等后台任务、首帧前重试算进「工作时间」，推翻既有活动时长决定；唤醒在 CLI 里是新 turn，Hermit 合并 UI 回合时仍需跨段求和，反而失去冻结语义。否决。
- **一律原生时长优先（不记录 Hermit 活动值）**：暂停→唤醒的回合 live 显示活动累计，刷新后变成原生段和或更大的 span，live/落盘不一致，且直播结束数字会跳变。否决（只在无 Hermit 记录的外部/旧会话使用原生）。
- **全部用 Hermit 活动累计覆盖 Codex**：Codex 没有 pause 事实，覆盖后与运行时的 `duration_ms` 可能不一致，也违背运行时事实优先；目标循环回合 id 还有别名映射问题。否决。
- **只改 UI 不改落盘**：暂停态不再叫「已完成」，但刷新后仍会看到含等待的跨度，live/落盘继续不一致。否决。
- **在 transcript 里写额外标记或改写运行时会话**：违反会话存储只读不变量。否决。

## 代价

- Hermit 驱动的 Claude 回合界面用时与 CLI 的原生 `turn_duration` 会有意不同（暂停等待和首帧前等待不计）；依赖 `turn_duration` 的外部工具看到的仍是 CLI 的口径。
- 记录只在 `turn_end` 或切回合时落盘：服务端在暂停期间崩溃或被强杀，最后这个回合退化为原生/跨度。
- `turn-durations.json` 需要上限与过期清理，否则无限增长；状态目录被清或旧会话数据仍会退化到 transcript 口径。
- 暂停态仍保留现有折叠控件，不新增状态墙或第二行；等待标签与列表共用同一份 `waitingActivityLabel` 文案。

## 验证

- `server/src/state/turn-durations.test.ts`：按会话/回合读写、幂等覆盖、非法键值、损坏文件、每会话 200、全局 500、180 天过期、写失败静默。
- `server/src/agent/run-manager.test.ts`：`turn_end` 记录先于 `onSessionChanged`、runner 原生值记录、steer 切回合记录旧回合、暂停后插话记录冻结值、原生目标循环自动回合记录旧回合、唤醒后首帧前不计/首帧后续算、Codex 不写记录且保留原生时长、写失败不抛。
- `server/src/agent/claude-runner.paused-failure.test.ts`：task-notification 不恢复，`message_start` 才发 `assistant_started`，后台等待后的 `turn_end` 不带原生 `durationMs`。
- `server/src/claude/turns.test.ts`：带新 `promptId` 的 task-notification 仍归原 turn。
- `server/src/claude/turn-overlay.test.ts`：记录叠加在 parser 缓存外、transcript 文件签名不变立即读到、记录优先于原生/跨度且不改 `source` 与缓存对象。
- `server/src/agent/turn-identity.test.ts`、`server/src/codex/driver/runner.hard-abort.test.ts`：Codex 原生时长透传（含中止回合）。
- `tests/unit/turn-timing.test.ts`：暂停等待标签 + 冻结时长不显示已完成、恢复后工作中、`paused && aborted` 已取消 + 冻结时长及 `assistant_started` 转回工作中、ended 优先级、`workedDuration` 优先 durationMs。
