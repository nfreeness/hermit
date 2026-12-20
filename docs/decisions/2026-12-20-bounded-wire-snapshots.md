# 握手与切换快照按整帧预算裁剪回放内容

Status: accepted (2026-12-20)
这不是现状依据；当前行为见 [ARCHITECTURE.md §4](../ARCHITECTURE.md#4-请求与事件) 与 [OPERATIONS.md](../OPERATIONS.md#运行态-spool连接队列与恢复)。

## 问题

`hello` 与 `run_snapshot` 是全局帧，其中每个 `RunSnapshot` 内联最多 4000 条事件（含全部流式 delta 与工具结果）和起始提示词 `seedItems`。单个 run 或所有 run 的总字节超过 `/ws` outbound 硬上限（默认 4 MiB）时，队列立即断开连接并清空待发帧，`hello` 根本发不出去；客户端按重连退避再次连上又收到同样的超大首帧，形成「连上即断」循环，窗口重连状态反复翻转。完整活动状态其实已有分片、流控、校验与原子替换的 `run_resync` 通道，但握手和切换会话的快照本身没有边界。并且 `hello` 在 `client_state` 之前发送，服务端当时不知道客户端是否协商了 `resync`。

## 决定

- 只在 wire 快照（`hello`、`run_snapshot`）的生成处给回放内容加**整帧共享**的字节预算，默认 `min(512 KiB, floor(outbound 硬上限 / 4))`，在帧内各 run 间公平分摊并结转未用余量，使所有 run 的回放字节总和有界，也保证测试或部署调小硬上限时自动覆盖裁剪路径。
- 保留最新尾部：`seedItems` 优先占用预算（单个放不下就省略），`events` 从尾部向前累计连续后缀，遇首条放不下即停；最新一条自身超限时 `events` 为空。所有元数据字段（状态、时钟、模式、模型、任务、卡片、目标、上下文、错误、`seq` 等）保持完整，裁剪时只附加可选 `truncated: true`，未裁剪不写字段。
- `hello` 无条件有界，不等待能力协商；完整状态只继续走现有 `run_resync`。resync payload 仍由完整快照生成（`events: []`、不带 `truncated`），不接入裁剪。
- 客户端在 `hello` 后只对当前查看会话的非 idle run（高优先级）和上一状态标记为 `local` 的非 idle run 请求 resync；`run_snapshot` 后对其中所有非 idle run 以高优先级请求。请求经小型纯调度队列：按 runId 去重、每连接最多 2 个并发、`resync_busy` 有限退避重试，其它错误/超时/取消不重试；所有结束分支释放槽位并继续下一个，`hello` 重置时清空组装、定时器与队列且不启动旧请求。
- 客户端 `hello` reducer 仅对 `truncated: true` 且有旧状态的 run 合并 items（保留旧前缀与 `local`、清掉 `streaming`）；非截断快照保持整体替换。`run_snapshot` 继续沿用既有的合并逻辑。

## 考虑过的方案

- **分片下发 `hello` 或新增只含元数据的 `hello`／新恢复消息类型**：会拖慢首帧、破坏旧客户端解析，或等于再建一套恢复协议；现有 `run_resync` 已具备分片与校验能力，不采用。
- **等客户端声明能力后再决定是否裁剪**：`hello` 先于 `client_state`，能力未知时仍必须能发出；若只在协商后裁剪，问题依然存在。
- **只给每个 run 设独立上限**：多个活动 run 的总和仍可超过单帧硬上限，不能保证帧有界。
- **调整 `EVENT_LIMIT`、给事件日志加内存字节上限，或截断其它超大单帧**：前者改变内存事件日志契约且仍解决不了多 run 总和；后者会改写工具输出、决策正文与排队消息的展示语义，需要单独的产品决定。
- **丢弃 `bufferBroadcast` 暂存帧或调大 outbound 硬上限**：会破坏 resync 期间广播的顺序/完整性，或只是推迟溢出；现有背压与重连恢复保留。
- **服务端在 `hello` 后主动推送完整状态**：同样依赖客户端配合且能力未知，等于第二套恢复路径。

## 代价

- 未声明 `resync` 的旧客户端不再被超大 `hello` 秒断，但只能看到最新尾部事件与完整元数据，历史前缀靠后续广播与 HTTP transcript／详情补齐；旧服务端行为不变，新客户端无法单方面修复旧服务端。
- 其它单帧超大内容（单条巨型工具结果、`notice`、排队提示文本、计划正文等）本次不裁剪；其传输层处理见 [2026-12-20-chunked-wire-frames.md](2026-12-20-chunked-wire-frames.md)（能力协商分片），本次仍是已知残余的后续处理。
- idle／已结束但仍留在 `runs` 清理窗口内的 run 只带完整元数据、`seedItems` 与有界尾部，不请求 `run_resync`（`run_not_active`），完整历史由 HTTP 详情提供。
- 最新一条事件或 `seedItems` 自身超过单 run 份额时，该 run 的 `events` 为空或 `seedItems` 省略；活动 run 靠 `run_resync` 完整替换恢复，期间旧视图保持可见。

## 验证

- 服务端单测：帧回放预算的尾部连续后缀、单条超限、`seedItems` 扣减、多 run 公平分摊与余量结转、`liveSnapshots` 过滤，以及 `startRunResync` payload 无 `truncated`、items 完整。
- Hub 单测与真实 WebSocket 集成：预算按 outbound 硬上限派生；默认 4 MiB 上限下构造 >4 MiB 事件的 `hello`／`run_snapshot` 帧字节小于硬上限、连接保持打开、`truncated: true` 且为尾部、`run_resync` commit items 与完整累积一致；未声明能力的旧客户端同样不被断开；超过 2 个并发仍返回 `resync_busy`。
- 客户端单测：resync 队列并发/去重/优先级/有限重试/`clear` 不 pump 与 `hello` 目标过滤（`activeSessionId` 为 `null` 时不选中其它窗口的 draft）；截断 `hello`／`run_snapshot` 合并、`local` 保留、`streaming` 清理与非截断整体替换。
- 浏览器 e2e：`routeWebSocket` 改写截断 `hello`／`run_snapshot` 并应答 `run_resync`，验证连接不重连、「+」保持可用、只请求当前查看会话 run、并发上限 2、切换会话与双窗口独立同步，commit 后 items 在界面显示。
