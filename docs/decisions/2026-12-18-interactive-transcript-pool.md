# 交互式详情读走独立 transcript worker 池

Status: accepted (2026-12-18)
这不是现状依据；当前行为见 [ARCHITECTURE.md §6](../ARCHITECTURE.md#6-会话读取) 与 [OPERATIONS.md §1](../OPERATIONS.md#1-环境变量)。

## 问题

会话详情、行分页、子代理、turn diff 和导出在交互请求里高频触发。若在主线程解析，长会话或并发请求会阻塞事件循环、拖慢列表和广播；若与读模型/费用索引共用解析池，重索引或冷重建会和用户正在等的详情争抢 worker，启动峰值也会叠加。详情解析缓存还会长期驻留，若不回收会持续抬高服务端 RSS。

## 决定

- 新增独立交互池 `server/src/transcript/interactive-pool.ts`，默认 2 个 worker（`HERMIT_INTERACTIVE_WORKERS` 可设 1–4，`HERMIT_INTERACTIVE_POOL_DISABLED=1` 时返回可重试 503，不回主线程解析），与读模型/费用池隔离。
- 按 `sessionId` 稳定路由以保持缓存亲和；每 worker 有界队列 64、最大并发 2，同 key 请求合并（detail key 含请求动态快照 hash，meta key 含 backend 与文件路径），同 key 多订阅者引用计数取消（仅最后一个订阅者中止才取消底层 job，各订阅者独立 resolve/reject），并支持按 session generation 取消。
- 两阶段空闲回收：`IDLE_MS`（默认 30s，可配置）后清空解析/导出缓存与 goal 视图，全局 LRU 保留最多 `KEEP_WARM`（默认 1）个热空闲 worker；`max(IDLE_MS, RETIRE_MS)`（默认 10 分钟）后终止并释放线程。启动/就绪阶段预热热槽，减少首次请求冷启动。
- 启动 15s 超时、排队 120s 超时、job 60s 超时只替换卡住 worker；启动失败与 ready 后崩溃均按 200ms 起指数退避（上限 30s）重建，冷却期返回可重试 `transcript_pool_unavailable`。崩溃计数只在 job 成功完成（`result.ok` 或流式 `stream_end`）后清零，`stream_meta`/`stream_chunk` 不清零。
- HTTP 详情/行/子代理/turn-diff/meta 路由把请求断开/响应关闭绑定到 `AbortSignal` 传给池；Hub 在会话切换、连接关闭或会话删除且无其他查看者时调用 `cancelSession`。客户端 abort 记为 499，服务端主动取消返回 409 JSON，两者都不记 ERROR / console error。
- 详情响应带 ETag；304 预解析命中不派发 worker 并立即释放并发槽。ETag 必须绑定实际返回 body 的文件快照，避免“旧 body + 新 ETag”导致永久陈旧 304。流式全量 GET 由 `HERMIT_INTERACTIVE_STREAMS` 并发信号量限制。
- 导出复用同一池的 chunk 缓存（默认 64 MiB / 最多 4 条），捕获预算按已驻留缓存 + 全部在途 capture 计算，接受分块前逐出 LRU；单个 capture 超限只放弃该 capture 并继续流式发送。Markdown 导出只动态加载文本渲染器。
- 每个解析线程（含费用索引器）带 V8 堆 `resourceLimits`（旧生代默认 384MB、young 8MB，可经环境变量调整）；内容超限只拒该 job 并按文件/会话退避，不累计基础设施故障、不禁用池、不回主线程。

## 考虑过的方案

- **主线程直接解析**：省掉 worker 协议，但长会话详情会卡住事件循环并放大响应延迟，否决。
- **共用读模型/费用解析池**：看起来省内存，但重索引会抢占交互请求，冷启动峰值叠加；独立池 + 预热能在可接受内存内保证交互延迟，否决共用。
- **池不可用时回退主线程**：会把故障期间的所有请求重新压回事件循环，正好破坏隔离目标；改为可重试 503，否决。
- **不回收 worker / 只清缓存不保留热槽**：常驻池 RSS 恒定偏高，全部回收又让下一次打开会话回到冷启动；采用“清缓存 + 保留少量热槽 + 超时终止”的折中。
- **导出单独再开一套 worker**：多一份池生命周期与内存峰值；导出与详情共享交互池但单独限额缓存/并发，避免重复实现。

## 代价

- 服务启动与常驻内存多出 worker 线程与 V8 隔离堆；冷槽首请求仍需几十到几百毫秒，热槽首请求明显更快。
- 空闲回收、崩溃退避、超时替换、ETag 快照和取消语义都有状态机复杂度，需要单测和真实并发场景回归。
- 交互池缓存/队列/峰值堆等指标进入性能账本与预算，新增阈值维护成本。
- 流式全量 GET 与导出大文件仍受并发信号量和缓存预算约束，极端大请求需要等待或降级，不保证无限并发。

## 验证

- `server/src/transcript/interactive-pool.test.ts` 覆盖路由、队列/并发上限、同 key 合并、取消引用计数、generation 取消、空闲两阶段回收/LRU、启动与排队超时、崩溃退避及冷却期原因。
- `interactive-stream.test.ts`、详情/导出相关测试覆盖流式全量、导出缓存淘汰、ETag 快照绑定与并发追加竞态（真实 server 13/13 并发探针通过）、客户端 abort 499 / 服务端取消 409。
- `pnpm perf:workload --check --mode ci` 在隔离真实 server 上测量冷槽首/次请求、idle 后首请求、导出首次/重复、并发小请求延迟与 worker 超时/重启计数；`perf:ledger` 约束池缓存、队列、峰值堆与流式高水位。
