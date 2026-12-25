# 回合头只显示「工作中」与读秒，Hermit 时钟运行时完成时长以活动时钟为准

Status: accepted (2026-12-25)
这不是现状依据；当前行为见 [CONVERSATION-INTEGRITY.md](../CONVERSATION-INTEGRITY.md)、[STATE-MACHINES.md](../STATE-MACHINES.md#11-回合时钟与用时记录) 与 [CLI-PARITY.md](../CLI-PARITY.md)。

## 问题

把启动阶段与等待文案搬进回合头（并在 live 过程组头接管时清空回合头标签）后，实际使用暴露三个问题：

1. **阶段文案闪烁**：`starting` → `preparing` → `running` 常在一秒内走完，阶段标签还没有被看清就换掉，用户不知道发生了什么。
2. **回合头只剩秒数**：流式正文、live 组头展开或无 `stage` 时，回合头标签为空，只剩一个跳动的数字；本地乐观回合又没有回合起点，连秒数都没有，看起来像卡住。
3. **完成时长与等待时间不一致**：Claude 的 `turn_end` 用运行时原生 `duration_ms` 覆盖 Hermit 活动时钟，而原生时长不含 stop hook 等结果前耗时，且 effort 读取阻塞 `turn_end` 十几秒；用户等了 40 秒，摘要却显示「已完成 9 秒」。

## 决定

- **回合头恢复「工作中」+ 跳动读秒**：回合运行中始终显示「工作中」与从本回合起点起跳的计时；本地发送尚未被服务端确认（`delivery: 'sending'`）时显示「发送中」与计时。启动阶段（正在启动运行时、正在准备消息、已交给运行时，等待输出）、等待模型响应、正在思考、正在运行命令等具体阶段只写在 live 过程分组标题和会话列表第二行，不再替换回合头标签，也不因组头展开/折叠而搬动。暂停冻结态（等待后台任务 / 继续处理中 + 已工作）与完成摘要保持原样。这是恢复 [CONVERSATION-INTEGRITY.md](../CONVERSATION-INTEGRITY.md) 原有的回合头契约，撤销「同一时刻只有一个等待标签」的分配规则。
- **本地乐观回合写入发送时间作为回合起点**：Web `local-run` 把本地发送时间写入 `turnStartedAt`，发送后立即有读秒；服务端 `user_item` 与快照到达后仍以服务端 `turnStartedAt` 为准。仍不借用 `run.startedAt` 或首行时间；外部会话或旧服务端拿不到回合起点时不显示时长，本窗口刚发出的乐观回合沿用本地发送起点。
- **Hermit 时钟运行时的完成时长以活动时钟为准**：`workedTime: 'hermit'`（Claude）的回合在 `turn_end` 与切回合时，把结算后的 Hermit 活动时钟 `clock.activeMs` 作为 `turn_end.durationMs`、完成摘要时长与 Hermit 时长记录值，不再被运行时原生 `duration_ms` 覆盖，保证 live 读秒、完成后摘要与刷新/重启一致。Codex 保持 `workedTime: 'native'`，继续透传原生 `duration_ms` 且不写记录（目标循环回合 id 别名问题不在本次范围）；外部 CLI / Desktop 会话与无记录的旧会话仍按原生 `turn_duration` > 行跨度。
- **Claude `turn_end` 不被 effort 读取阻塞**：result 路径的 `getSettings()` 读取给 500ms 预算，超时返回空并记 `effort_read_timeout`，立即发出 `turn_end`；迟到的结果不修改已结束的 run（`turn_end` 发出后不再发布 `effort_update`）。正常路径仍在 `turn_end` 前发布 `effort_update`。

## 考虑过的方案

- **保留阶段文案替换回合头，加最小展示时长**：阶段仍会在流式正文或组头接管时消失，裸秒数问题仍在；最小展示时长又会让真实进展被延迟显示。否决。
- **回合头显示运行时原生时长**：原生时长不含启动准备、stop hook 等用户等待时间，且与 live 活动时钟口径不同，完成后数字会跳变。否决。
- **把 Hermit 活动时钟扩展到 Codex**：Codex 没有 Claude 式暂停事实，原生 `duration_ms` 是运行时事实，且目标循环回合 id 存在别名映射；按 [2026-12-17-turn-timing.md](2026-12-17-turn-timing.md) 保持 native。否决。
- **为准确对账 effort 而继续等待 `getSettings()`**：慢控制通道会把完成延迟十几秒，用户看到回合迟迟不结束。否决，改为有界等待并忽略迟到结果。

## 代价

- Hermit 驱动的 Claude 回合界面用时与 CLI 原生 `turn_duration` 会有意不同（含启动准备与 stop hook 等模型活动期间，不含暂停等待）。
- 若 `getSettings()` 超过 500ms，用户输入 `/effort` 后的 `effort_update` 可能要到下一次读取才同步；超时本身有结构化日志。
- 在第一个过程分组出现之前，启动阶段只能从会话列表第二行看到，回合头只显示「工作中」。
- 本决定取代 [2026-11-27-turn-clock.md](2026-11-27-turn-clock.md) 中「完成时优先用 CLI 原生时长」以及 [2026-12-17-turn-timing.md](2026-12-17-turn-timing.md) 中「`turn_end` 用 `message.durationMs ?? clock.activeMs`」的部分；回合起点事实、活动时钟语义、Hermit 记录与 Codex native 的口径不变。

## 验证

- `server/src/agent/run-manager.test.ts`：Hermit 时钟回合的 `turn_end.durationMs` 与记录值取活动时钟、忽略原生 `durationMs`；Codex native 保留原生时长且不写记录；暂停后插话、切回合记录不变。
- `server/src/agent/claude-runner.paused-failure.test.ts`：正常路径在 `turn_end` 前发 `effort_update`；慢 `getSettings()` 不阻塞 `turn_end`，迟到结果在 result、暂停收尾、启动超时与首条 prompt 前 abort 各出口都不再发 `effort_update`。
- `tests/unit/run-clock.test.ts`：`local-run` 写入本地发送起点，服务端 `user_item` 覆盖为权威起点。
- `tests/e2e/conversation-motion.spec.ts`：回合头在 starting/preparing/running、流式正文、折叠/简洁、非 live 组下始终为「工作中」+ 计时，阶段只出现在 live 组头。
- `tests/e2e/message-delivery-state.spec.ts`：发送中显示「发送中」+ 计时，确认后回到「工作中」+ 计时。
