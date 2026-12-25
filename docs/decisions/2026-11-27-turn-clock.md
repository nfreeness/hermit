# 回合计时以服务端记录的回合起点为准

Status: accepted (2026-11-27)
这不是现状依据；当前行为见 docs/CLI-PARITY.md 与 docs/ARCHITECTURE.md。
2026-12-17 更新：Claude 的 `now` 立即发送会切开当前请求并由 CLI 记为新回合，live 回合 id 与时钟随新回合切换；下方「运行中插入的消息不改变 UI 的回合身份」只适用于并入当前回合的插话（如 Codex 的 `turn/steer`）。
2026-12-25 更新：下方「完成时优先用 CLI 的原生时长」已被 [2026-12-25-turn-status-display.md](2026-12-25-turn-status-display.md) 取代（Hermit 时钟运行时以活动时钟为准）；回合起点事实与不借用 run 起点/首行的部分仍有效。

## 问题

会话顶部的「工作中 / 已完成 用时」是**回合**的时钟。但 live 回合拿不到自己的起点时，会回退到 run 的启动时间。一个 run 可以包含多个回合：

- 运行中插入的消息并回当前回合（CLI 的 `promptId` 不变，`turn_duration` 只有一条）；
- 上一回合结束后再发消息会开新回合（新 `promptId`、新 `turn_duration`）。

run 起点当回合起点，会让新回合一出生就显示整个 run 的年龄。后台任务把一回合拖成「回复已完成、只剩任务在跑」的暂停态时，这个问题最明显。

## 决定

- 回合起点是服务端记录的显式事实（`turnStartedAt`），随 `user_item` 与 `RunSnapshot` 下发；活动累计（`turnActiveMs`）另随 `user_item`、`assistant_started`、`turn_pause` 与 `RunSnapshot` 下发。前端不再从 run 或首条消息推断；重连时以快照的时钟为准，事件日志里的旧值不覆盖它。
- 拿不到回合起点时，顶部不显示时长，而不是借用 run 起点或第一条消息的时间。
- 「用时」的语义是**模型活动时长**：暂停等后台任务时冻结，恢复后继续累计；完成时优先用 CLI 的原生时长，缺省用本回合的活动累计。暂停过的回合在 transcript 里可以有多条 `turn_duration`，解析时按回合相加；但唤醒行可能报出含等待、甚至跨回合的墙钟值（实测有 31 秒的回合报 12 分钟），累计超过该回合自身墙钟跨度的值不采信。
- 运行中插入的消息不改变 UI 的回合身份；暂停后的插入才开新回合。服务端在广播 `assistant_started` 时把回合 id 对到当前回合，runner 内部用于匹配 result 的 id 保持不变。
- 外部 CLI（终端 / Desktop）没有 Hermit run，继续按 transcript 的回合起点计时，不套用活动累计。

## 考虑过的方案

- **前端从 items 的最早时间戳推断回合起点**：run 的事件日志有上限并会裁掉最早的条目，重连后可能已经取不到；暂停了多久也无法从事件推断。
- **只修显示，继续用墙钟**：运行态与完成态口径不一致，完成时数字会突然变小；等后台任务的时间也会被算进「用时」。
- **把暂停后的每一段当作新回合**：与 CLI 的 transcript 冲突——CLI 把唤醒后的工作写回同一个回合，刷新后又会合并。

## 代价

- 暂停等后台任务时，顶部数字会停住；这段时间的信息由后台任务行和任务面板承担。
- 权限确认、提问等待没有暂停，会算入活动时长，可能与 CLI 的 `turn_duration` 有小幅偏差。
- 外部 CLI 的 live 计时仍是 transcript 回合起点 + 墙钟，不覆盖活动口径。

## 验证

- `server/src/agent/turn-clock.test.ts`：暂停冻结、恢复续算、新回合归零。
- `server/src/agent/run-manager.test.ts`：暂停后插话开新回合、运行中插话带上当前活动段、唤醒广播带上已结算活动、`turn_end` 用活动累计兜底。
- `server/src/claude/turns.test.ts`：活动段相加；超过回合自身跨度的原生时长被丢弃。
- `tests/unit/run-clock.test.ts`：重连以快照时钟为准，唤醒后时钟重新走。
- `tests/unit/turns.test.ts`：live 回合只认自己的起点，缺起点返回 null。
