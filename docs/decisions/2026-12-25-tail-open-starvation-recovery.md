# 尾回填饥饿与打开恢复

Status: accepted (2026-12-25)

这是取舍依据；当前行为见 [docs/ARCHITECTURE.md](../ARCHITECTURE.md#6-会话读取)、[docs/PERF.md](../PERF.md) 与 [docs/STATE-MACHINES.md](../STATE-MACHINES.md#14-会话打开与恢复sessionopen)。

## 问题

大规模只读语料（约 2300 个会话）启动后，后台尾回填每完成一次就做一次全量可见性刷新，并对每个会话做 live 文件系统探测（stat/readdir/exists）来判断尾投影是否仍然新鲜；回填本身上千次因认证/投影失败触发的全量解析与主线程 fs 探测叠加，形成 O(N²) 的同步 fs 与 worker 队列压力，`/api/health` 和详情请求出现秒级到上百秒延迟。与此同时，client 详情 HTTP 没有截止时间，服务端卡住时打开状态永久停在 `waiting`，用户只能切换会话才会重新发起请求；被新请求/卸载取消的请求还可能被报成打开失败。

尾认证还把「turn 单元首个条目」直接当作必须可见 user，而 parser 会在单元开头保留内部 enqueue/dequeue 行，导致大量正常会话被误判 `incomplete/latest-turn-cut`，诱发不必要的后台全量解析回退。另有两个放大器：后台有界解析后的投影失败仍回退整文件全量解析（确定性失败重试不出不同结果），以及 `transcriptFile`/`hasSession` 每次都扫描项目目录。

## 决定

- 尾认证按单元内首个可见项判断是否以可见 user 开启；前导 parser 内部行不再误伤，截断/未归因可见 user 的既有拒绝规则保持不变。
- 回填的入队与 freshness 使用内存版本登记做 O(1)/会话判断；被内存预算淘汰但保留版本字段的投影不重新入队，`metadata=complete` 与 watch 态帧按需从 SQLite 懒加载并校验快照，交互打开先校验快照再走有界尾读。仅交互路径和读取路径保留 live 探测。
- 后台回填 pass 逐会话让路，批内吸收中途新请求，遇到 building 把剩余候选放回队列；单个后台 run 结束不再触发全量可见性刷新。后台有界结果为 `incomplete` 投影失败时直接标不可用（键为当前文件身份），不回退全量解析；`uncertified`（如 compaction seam）仍保留既有回退，`oversized` 仍跳过交 HTTP。
- `transcriptFile`/`hasSession` 优先用 read-model 快照里的路径，只有快照未命中时才回退目录扫描；各端点仍通过既有 transcript 端口调用。
- 客户端详情 HTTP 统一 10s 截止；冷打开 `waiting`/`reading-cache` 的瞬时失败保持等待并在 2s 后自动重试一次，取消与本请求无关的 `AbortError` 不报失败，重连/online/手动重试/内容到达清定时与预算。不新增客户端日志事件名，保持既有诊断白名单与未读门控语义。

## 考虑过的方案

- **把回填改成更小批次但仍每次刷新可见性**：只降低每批 N，O(N²) 探测与重排仍存在；且 live stat 数据曾在每次完成时决定是否重排，造成淘汰投影与运行结束互相循环。改为内存登记 + 懒加载直接去掉循环。
- **对所有后台失败都保留整文件全量解析**：能覆盖某些未见边角，但数据库级认证/投影失败是确定性的，会导致同一文件反复全量 parse。保留 `uncertified` 回退（例如 compaction seam 可能靠全量上下文认证），只去掉 `incomplete` 投影失败回退。
- **放宽尾认证**：截断证据、最新单元硬上限、未读覆盖与多客户端语义都不能动；修复 parser 内部前导行的误判即可去掉绝大多数假阳性。
- **客户端把投诉转成无限重试或更长超时**：会让真正的服务端故障一直显示加载；一次有界自动重试在 10s + 2s + 10s 内收敛，持续失败进入现有可重试失败态。更短超时会在慢链路上误伤首屏。
- **把打开恢复做成整页刷新/切换会话**：会破坏未读确认与滚动状态，也违背用户无需操作即可恢复的目标；保持同一状态机并让重连与自动重试驱动它。

## 代价

- 被标记为不可用的会话在文件字节或投影输入变化前不会再次自动全量解析；打开会走 HTTP 详情回退或明确失败，文件变化后再重新入队。
- 一次自动重试意味着最坏约 22s 才看到 `failed` 面板（10s 超时 + 2s 延迟 + 10s 超时），换来不外切会话即可自愈；移动端长首屏仍受单次 10s 上界约束。
- 只是内存快照路径的快路径在快照尚未建立或文件未登记时仍回退目录扫描，冷启动极早期请求仍可能付出一次扫描。

## 验证

- 服务端：`transcript/tail-window.test.ts`（前导 internal 认证）、`read-model/tail-fallback.test.ts`（投影失败不回退、回填探测上限、快照文件查找）、`read-model/tail-logging.test.ts` 与 `pnpm test:server`。
- 客户端：`tests/unit/openRecovery.test.ts`、`tests/unit/detailTimeout.test.ts`、`tests/e2e/session-open-recovery.spec.ts`（10s 超时自动重试、断线重连恢复），以及存量打开/未读/重连 E2E。
- 隔离真实语料实测：见 `tmp/session-tail-open-stall-report.md`（启动回填、health/详情延迟、CPU、`tail_unavailable` 计数与 `bd1602bd` 打开时间）。
