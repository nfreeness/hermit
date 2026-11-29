# 子代理状态以 live 任务集为准

Status: accepted (2026-11-18)
这不是现状依据；当前行为见 docs/ARCHITECTURE.md#5-运行模型。

## 问题

子代理状态有两个来源：SDK 的 `background_tasks` 任务集，以及从父/子 transcript 重建的代理列表。默认以 transcript 为准时，恢复被中断的子代理会出现一段「实际在跑、界面显示已结束」的窗口：

- resume 后，父 transcript 里的恢复凭据可能晚于客户端拉取子代理列表；列表按旧 transcript 返回上一轮的终态。
- 同一次 run 内再次 resume 时，live 任务仍保留第一次观察到的 `startedAt`，而 `SubagentInfo.endedAt` 是子 transcript 最后一行活动时间（含 resume 写入的行），两者不构成可靠的新旧判据。
- 用户只能等下一次 `subagent_event` 或手动重载，后台任务 dock 与任务面板才会恢复。

## 决定

- run 存活期间，最新 `background_tasks` 快照中 `status === 'running'` 且非 ambient 的 `local_agent` 是子代理状态的权威。`/api/sessions/:id/subagents` 与详情接口直接用该集合覆盖 transcript 重建结果，不再用时间戳推断归属。
- 任务列表按 `taskId` 合并时，带 `runId` 的 live running 记录压过没有 `runId` 的 transcript 终态；两边都有 `runId` 时按 run 先后，时间只作最后兜底。
- `turn_end` 后 run 不再拥有任务，权威回到 transcript；外部会话没有 live 任务集，继续使用原有的归属判定。

## 考虑过的方案

- **在 web 用 `startedAt > endedAt` 判断新 run**：时钟跨进程不一致，`endedAt` 不是结束时间，且 task 的 `startedAt` 不随 resume 更新；会误判 live running 为旧记录。
- **状态矛盾时让客户端重拉列表**：仍依赖拉取时机，每个客户端都要重复同一套规则，治标不治本。
- **服务端在 resume 时补推 `subagents_changed`**：列表读取仍可能与 transcript 落盘竞速，没有消除根因。

## 代价

- 通知已写入 transcript、但 live 快照尚未结算的毫秒级窗口里，界面会短暂显示 running，下一次 `background_tasks` 到达后自愈。
- 对于外部写入或旧版 SDK 不提供 `runId` 的场景，web 仍回落到时间比较，任务行可能缺少 live 元数据；子代理列表本身已由服务端修正。
- 服务端 RunManager 需要长期保存最新任务快照；它随 run 结束清空，不额外持久化。

## 验证

- `server/src/claude/subagents-status.test.ts`：live 集合压过 transcript 终态与 `stoppedByUser`。
- `server/src/agent/run-manager.test.ts`：`background_tasks` 快照到 `liveAgentIds` 的过滤，`turn_end` 后清空。
- `tests/unit/tasks.test.ts`：带 `runId` 的 live running 压过无 `runId` 的 transcript 终态。
