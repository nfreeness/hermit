# 会话打开失败不覆盖已显示内容

Status: accepted (2026-12-26)

这是取舍依据；当前行为见 [docs/ARCHITECTURE.md](../ARCHITECTURE.md#6-会话读取)、[docs/STATE-MACHINES.md](../STATE-MACHINES.md#14-会话打开与恢复sessionopen) 与 [docs/OPERATIONS.md](../OPERATIONS.md#2-数据位置)。

## 问题

打开状态只记录 phase，不记录屏上是否已有读者可见的内容。新会话首轮已通过 live 行显示在转录里，但详情刷新仍在等待/失败，两次超时后 `failed` 整页面板会盖住已显示的行；已确认缓存或记忆窗口的重开在后台刷新失败时也会被整页面板整页替换。另一方面，404 与瞬时失败共用 `failed`/`missing` 的整页语义，无法区分「持久 transcript 已确认删除」与「仅活动 run 还没落盘的 live 行」。

## 决定

- 状态机显式携带 `content: 'none' | 'transcript' | 'live'` 与可选 `degraded`/`suppressLive`，phase 保持不变；整页加载与失败面板只在无可见内容（`content === 'none'`）时渲染。
- 活动 run 的真实可见行（排除 `internal` 与原生 goal 控制命令）在无 transcript 内容时标 live，run 结束即撤销，不把已结束 run 的残留行当可见内容。
- 已在屏的 transcript 窗口或空会话里的 live 行后台刷新失败不进入 `failed`；记为 `degraded` 并保留 phase/`unconfirmed`，顶部给非阻塞状态条与重试，`online` 或重试清除；未确认缓存与 live 行都不暴露或清除未读（`canAutoReadOpen` 拒绝 `content: 'live'`）。
- 404 对持久化 transcript（当前 transcript 内容，或 transcript/`memoryRef`/tail 记录含真实行；空窗口不算）视为确认删除：清 transcript/memory/tail 缓存并设置 `suppressLive`，`suppressLive` 跨非清除 `missing`/`retry` 保留到切会话或确认内容恢复，live 行不能重生。仅 live 行存活时（含空会话已 settled 的 live 行）保留内容与非阻塞 `missing`，沿用有界 catch-up 重试，run 结束撤销 live 内容后整页 `missing` 生效。
- 不新增客户端日志事件名；沿用 `session_open_failed` / `session_open_offline`，只记录 `code`/`source` 等标量，不记正文或内容负载。

## 考虑过的方案

- 在 App 层用 `rows.length` 隐藏失败面板：会与 live 行、已结束 run 的残留行和空会话耦合，且无法区分持久 transcript 与 live-only 的 404。
- 保留 `failed` phase 但延迟覆盖内容：状态机仍会丢失「曾有内容」与「确认删除」的区别，重试和 unconfirmed 语义也不清晰。
- 404 一律整页清屏：会把首轮还没落盘的 live 会话误判为已删除并闪空；一律保留内容又会让已删除会话的 live 行残留。

## 代价

`SessionOpenState` 增加几个字段、 reducer 条件分支变多；页面只在有内容时显示顶层状态条，样式需避开旧的手动加载入口。持久 transcript 确认删除时会丢弃同会话仍活动的 live 行显示，直到重新打开成功。

## 验证

- `tests/unit/sessionOpen.test.ts`：content 转移、degraded 去重/清除、live/transcript 404 分支、online 恢复。
- `tests/e2e/session-open-degrade.spec.ts`：live 行穿过两次超时与重试、冷打开失败整页与重试、离线保留 transcript 并 online 恢复、未确认缓存后台失败不标已读、live-only 404 在 run 结束后落整页 missing。
- `pnpm verify`（类型、单测、服务端测试、web 构建、文档与死代码检查）。
