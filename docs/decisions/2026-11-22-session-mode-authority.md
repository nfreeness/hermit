# 会话权限模式由服务端保存

Status: accepted (2026-11-22)
这不是现状依据；当前行为见 [CLI-PARITY.md §2](../CLI-PARITY.md#2-执行权限与提示词)。

## 问题

权限模式既是 CLI 的运行时状态，也是 UI 的当前选择。把 transcript 当作唯一权威会丢两类事实：运行中切换模式不会写 `permission-mode` 行，计划批准的目标也不存在于 transcript。客户端各自从 transcript 反推，就会在刷新后把 `plan` 的 base 当成 `default`，并让旧 transcript 覆盖用户刚做的选择。

## 决定

- `app-state` 按会话保存 `permissionMode`、`planBaseMode`、`bypassAvailable`，一次原子写入；这是 Hermit 启动已有会话、刷新列表和计算计划批准目标的唯一权威。
- transcript 只在会话还没有 Hermit 记录时兜底；`permissionMode` 从 prompt 行或显式 `permission-mode` 行观察，`planBaseMode` 在进入 plan 时记住前一个真实模式，离开时清空，`bypassAvailable` 是会话级事实。
- 已有会话启动时由服务端解析模式：保存值优先，客户端值只在请求进入 plan 且与服务端记录不同时被尊重。draft 没有保存值，按启动表归一化后随会话 id 写入。
- 计划批准的确认选项由服务端计算并通过 SDK 的会话级 `setMode`（`updatedPermissions` / `permissionUpdates`）应用；目标按 CLI 的顺序取 bypass → auto → acceptEdits，设置禁用时跳过对应项。空计划只给 default。
- UI 消费 `run_status` / `session_mode` / `SessionSummary`，不再从 transcript 反推模式，也不在本地假设退出 plan 的目标是 `default`。

## 考虑过的方案

- **transcript 与 app-state 双权威并按时间对账**：需要处理写入序号、客户端缓存 epoch、外部 CLI 并发、审批与队列交错，任何一处缺口都会让模式回跳；把全链路并发硬化打包进同一次改动会掩盖真正要修的问题。
- **只改客户端反推**：刷新和重启后仍会丢失运行中切换与计划 base，因为信息不在 transcript 里。
- **退出 plan 一律回 `default`**：与 CLI 的 bypass/auto 恢复行为不一致，会让用户重新配置一遍。

## 代价

- 外部 CLI 在已有会话里切换模式不会实时写回 `app-state`；用户再次在 Hermit 切换前，下一次 Hermit 运行沿用 Hermit 的记录。这是已知缺口，已写入 CLI-PARITY。
- 每次启动已有会话要多读一次 transcript 作为无保存记录时的兜底，并多一次 `app-state` 原子写。
- 计划批准目标依赖读取 user/project/local settings 的禁用标志；设置文件不可读时按未禁用处理，与 CLI 的默认一致。

## 验证

- 运行中切到 plan，刷新后仍是 plan 且 base 不变；退出 plan 按会话 bypass 事实落到 bypass / auto / acceptEdits。
- 计划批准卡按选项应用目标模式，广播后 composer 与服务端一致；空计划只出现手动批准。
- 已有会话从不同客户端启动时使用服务端保存的模式；无保存记录的旧会话按 transcript 兜底并在启动后补齐记录。
