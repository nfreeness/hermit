# 暂不接入运行型用量来源

Status: accepted (2026-11-18)
这不是现状依据；当前行为见 [COSTS.md](../COSTS.md)。

## 问题

费用页目前扫描本地 transcript。聊天产生的调用不在 transcript 里，属于运行型来源；要统计它，需要在请求发起时写 ledger，并让聚合器把 ledger 与扫描结果并入同一份事件流，同时给协议加 `source` 维度。

## 决定

当前只做扫描型来源。运行型 ledger、协议 `sources` / `source` 参数和 UI 来源筛选，等到真正接入聊天或第二个 harness 时再加。

## 考虑过的方案

- **现在就加 ledger 和 source 维度**：为尚不存在的第二个来源承担协议、迁移和 UI 成本。
- **把聊天用量写进 transcript**：改变 CLI 的会话文件，违反只读边界。
- **按来源各算一套**：用户看到的总和会分裂，和「一份全局账本」的现有口径冲突。

## 代价

- 费用页只覆盖落盘后的历史，不含运行中的聊天调用。
- 接入第二个来源时要同时改协议（`CostSessionSummary.sessionId` 可能重名）和加 ledger；这一步不能只加适配器。

## 验证

- 现有 `CostSummary` 聚合与冻结语料测试保持通过。
- 接入时对真实数据跑 before/after 的 golden diff，并覆盖来源重名场景。
