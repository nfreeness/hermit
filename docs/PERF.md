# 性能观测与预算

本文描述性能观察、泄漏门禁、分项账本与预算检查的当前实现。计划与审查记录不进文档；数字阈值只在 `tests/perf/perf-budgets.json` 维护。

## 1. 观察开关

性能插桩由构建期常量 `__HERMIT_PERF_OBSERVE__` 控制（Vite `define`）：

- **观察构建**：`pnpm perf:build` 设置 `HERMIT_PERF_OBSERVE=1` 后构建 `web/dist`。客户端只在这份产物里注册观察器和 `window.__hermitPerf`。
- **发布构建**：普通的 `pnpm -C web run build` 使常量折叠为 `false`，观察器代码、全局对象和快照 tag 字符串都不进入产物。`pnpm verify` 末尾以及 CI 的 PR `verify` job（`run_web_build` 为真时紧接 web 发布构建之后）都会运行 `pnpm perf:check-release` 扫描 `web/dist/assets/*.js`，出现观察器标记即失败。
- **服务端端点**：只有进程环境 `HERMIT_PERF_OBSERVE=1` 时才创建服务端观察器并挂载 `GET /api/diagnostics/perf`；开关关闭时路由不存在（404）。端点仍走现有鉴权，只返回聚合计数，不包含路径、标题或转录内容。性能沙箱自动打开该环境变量。

客户端观察器（`web/src/perf/observe.ts`）以非枚举属性给每次渲染看到的发布对象打 tag，并用 `WeakRef` 登记：

- `context`：`App` 当前渲染收到的 `sessionsData` 顶层对象；
- `sessions`：发布出去的会话列表数组；
- `detail`：当前详情对象。

登记只保存弱引用，不会阻止回收。`window.__hermitPerf.sample()` 返回按 kind 统计的存活数/陈旧存活数与最早 generation，以及 `performance.memory` 堆用量、DOM 节点数、活跃事件监听器/定时器计数和 longtask 计数。`reset()` 只清空快照登记与 generation，保留已安装的监听器/定时器计数基线。

服务端快照包含主进程 RSS/heap/external/arrayBuffers/最大 RSS、事件循环延迟直方图（采样后重置）、读模型状态、解析缓存条目/字节与上限、服务端投影缓存（来源版本、布局/基础顺序/统计缓存条目与字节预算、构建与增量次数）、worker 池高水位统计与车道占用/队列/上限（`workers.lanes`）、费用查询统计（`costQueries`：查询次数、耗时、窗口扫描行数）、app-state 写队列与写/同步/回声计数（`appState`）、搜索与缓存统计（`search`：session/file/git/extension）、终端 ring/背压与 outbound 统计（`terminal`）、`/ws` outbound 队列与 resync 统计（`queues.hub` 的 `outboundQueuedBytes/outboundQueuedFrames/outboundMaxQueuedBytes/outboundMaxQueuedFrames/outboundCoalescedFrames/resyncActive`）、run spool 统计（`queues.runSpool`：活跃 run/字节/待写字节/全局字节/压缩次数/硬上限终止/写失败/活跃 resync）、运行/任务队列计数、WebSocket 客户端与 `bufferedAmount` 聚合、读模型旧版 JSON 文件、读模型 SQLite 存储（`readModelStore`：DB/WAL/SHM 字节与合计、cache/mmap 上限与换算字节、page_count/freelist、写次数与写字节、checkpoint/vacuum 计数、加载/回退/队列状态）以及费用 SQLite 的 DB/WAL/SHM 字节、页缓存/mmap 配置和只读 PRAGMA 信息。

## 2. 渲染泄漏门禁

```bash
pnpm perf:build
pnpm perf:renderer                    # observe：记录 violations 与预算结果，退出码 0
pnpm perf:renderer --enforce          # 有 violation 或预算失败时退出码 1
pnpm perf:renderer --mode ci          # 只按所选的 CI 相对层检查（默认 nightly 绝对层）
pnpm perf:renderer --out tmp/gate.json --snapshot tmp/gate.heapsnapshot
```

门禁在隔离沙箱（生成的 `tests/e2e/corpus.ts` 语料，独立端口/状态/配置/令牌/`HOME`）上运行，不读写真实用户目录。环境固定为 Playwright Chromium 无头、zh-CN、UTC、1440x900、`deviceScaleFactor: 1`、`reducedMotion: 'reduce'`，加载观察构建的生产 bundle；该环境（Playwright Chromium + 生产构建）是已接受的门禁环境，不另设 Electron 壳门禁。预热依次打开两个会话后调用 `reset()`，每个样本追加一行真实转录、切换未读状态触发服务端 `sessions_changed` 广播、轮换打开的会话，然后通过 CDP 连续两次强制 GC 并采样。

门禁做两层检查，结果都写入报告：

- `renderer.gateBudget`：旧 `context`/`sessions`/`detail` 在两次强制 GC 后仍可达的数量上限与样本内增长，GC 后 JS 堆增长，以及活跃监听器和定时器增长；
- 共享预算的 `renderer` 三层：`--mode ci` 对比冻结相对基线，`nightly` 检查夜间绝对上限，`soak` 检查 8h 上限与漂移（由 `scripts/perf-budget.mjs` 执行）。

当前渲染路径通过稳定引用读取会话列表、当前详情与 Sidebar 列表，旧 generation 不再被 mount 期监听器或效果清理闭包钉住；门禁在预算文件无法读取/解析、缺少所选层 `renderer` 配置或预算检查抛出异常时按失败处理（报告 `budgets.failures` 记录原因、`pass: false`，不会回退内置阈值通过）。CI 覆盖：`scripts/ci-scope.mjs` 的 `run_perf`（涉及 `web/`、`server/` 或协议/根配置等运行时改动）触发 `e2e` job 的 `perf:build` 与 `perf:ledger --check --mode ci`，`run_web_build`（涉及 `web/` 或运行时改动）同时触发 `perf:renderer --mode ci --enforce`（并安装依赖与 Chromium）；纯 `server/` 改动也跑账本，仅文档改动全部跳过。`main-full` 用 `--mode nightly --enforce` 与 `--check --mode nightly` 阻断，账本 `perf:ledger --check` 是独立阻断步骤。定位用 `node scripts/perf-heap-retainers.mjs <heapsnapshot> '__hermitPerfSnapshot_*' --targets=N` 打印最短 retainer 链；沙箱 `stop()` 默认清理 `tmp/perf-<name>`（需要保留状态重启时传 `{ preserve: true }`）。

## 3. 分项账本与预算

```bash
pnpm perf:build
pnpm perf:ledger --check --mode ci --out tmp/perf-ledger-ci.json
pnpm perf:ledger --check --mode nightly --out tmp/perf-ledger-nightly.json
pnpm perf:soak                         # 8h：2880 个样本，每 10s 一个
pnpm perf:soak:smoke                   # 短时门禁冒烟：6 个样本 × 1s，跳过漂移，校验结构/绝对上限
pnpm perf:desktop-memory --check --mode ci --log ~/.hermit-ai/logs/desktop.log
pnpm perf:desktop-startup --check --mode ci --log ~/.hermit-ai/logs/desktop.log
pnpm perf:desktop-run --mode nightly --out tmp/perf-desktop-nightly.json   # 启动真实桌面壳并运行上面两个门禁
pnpm perf:desktop-run --mode soak --out tmp/perf-desktop-soak.json         # 8h，与 perf:soak 并行
pnpm perf:mobile --check --mode ci --out tmp/perf-mobile.json
pnpm perf:multi-window --check --mode ci --out tmp/perf-multi-window.json
pnpm perf:workload --check --mode ci --out tmp/perf-workload-ci.json
pnpm perf:workload --check --mode nightly --out tmp/perf-workload-nightly.json
node scripts/perf-freeze-baseline.mjs --ledger-report <report> --renderer-report <report>
node scripts/perf-freeze-baseline.mjs --workload-report <report> --export-report <report>
```

固定协议写在 `tests/perf/perf-budgets.json` 的 `protocol`：渲染 10 样本/1s，账本 10 样本/1s、预热 2s 后再等读模型首次持久化并经过一个 9s 静默窗口（持久化 debounce 为 8s），soak 8 小时。账本同样使用隔离沙箱（含独立 `HOME`）与生产观察 bundle，Chromium 开启 `--enable-precise-memory-info`，每个样本追加一行转录后采集客户端 CDP GC 结果与服务端 `/api/diagnostics/perf`。`--check` 下 `observerReady !== true`，或非 Windows 下 `client.rssBytes` 缺失会直接失败；其余字段缺失由预算检查按缺少指标跳过（当前 `sample()` 固定返回这些字段）。

`pnpm perf:workload` 在独立隔离沙箱里启动真实服务端与 1200 轮合成长会话（`tmp/perf-workload` 语料，含工具输入/结果），默认 `protocol.trials=5`：每个 trial 都重新启动全新隔离服务端，且都完整跑完延迟、读模型落定、空闲回收与磁盘（idle RSS、状态/读模型磁盘各有 5 次采样）；计时取 5 次最小值，ready/load/idle RSS 与磁盘取中位数，吞吐取最大值，超时/重启计数取最大值（任一次异常即失败）。`min`/`median`/`max` 聚合用于抗瞬时抖动：单个 trial 的延迟瞬时过线但超时/重启计数正常时不会失败，绝对阈值仍作用于聚合值。单个 trial 按顺序实测：服务端 ready RSS、`GET /sessions?compact=1` 列表耗时、冷详情、替代会话详情（`workload.detailDistinctMedianMs`/`workload.detailDistinctMaxMs` 记录替代会话样本的中位数与最大值，不再只留最后一个样本）与热详情延迟、Markdown 导出 prepare/首字节/总时长/吞吐/重复导出（缓存命中），以及等待读模型 debounce（8s）与空闲回收（`HERMIT_INTERACTIVE_IDLE_MS`/`RETIRE_MS`）后的稳定状态磁盘与空闲 RSS。报告带 `provenance`（commit/dirty/Node/平台/架构/内存）与 `server`（label/dir/commit/dirty）来源；`--check` 在缺指标、provenance/commit 不符、基线缺失或值为 0 时 fail-closed 失败，不再把空报告或零基线当跳过。工作负载使用双基线：`baseline.workload` 冻结自本地 main 的实际报告（列表/详情冷路径/RSS/磁盘等，见 `tests/perf/perf-baseline-workload.json` + `baselineSources.workload`），`baseline.export` 冻结自参考实现分支的导出路径报告（导出 prepare/首字节/总时长/吞吐/重复导出与 worker 详情热请求地板，见 `tests/perf/perf-baseline-export.json` + `baselineSources.export`）；两者都由 `scripts/perf-freeze-baseline.mjs` 从带 commit、干净工作区与 Node `24.24.0` 的源报告生成（要求 `protocol.trials=5`，基线已按新协议从同一 main/参考 stage 服务端重采），并校验源报告 sha256、fixture 的 `ok`/label/commit/协议/指标一致（冻结 fixture 顶层 `git` 与 `server.runtimeCommit` 记录冻结时 harness 所在工作树，基线来源以 `provenance.commit` 与 `server.commit` 为准，校验脚本按后者检查）；`tests/unit/perfBudget.test.ts` 与 `perfFreezeBaseline.test.ts` 覆盖冻结校验、篡改/坏 commit/缺指标/缺基线/脏工作区/无 `--allow-dirty`/错误协议等 fail-closed 负例。`ci.workload.relative` 约束列表 4.0×、ready/加载/空闲 RSS 各 1.18×（较旧 1.25/1.3 收紧，仍拒绝任意 +20% RSS 回归）、冷详情 4.0×、状态磁盘 1.2×、读模型 SQLite 1.6×；`ci.export.relative` 约束导出耗时段 3.0×（prepare/重复 prepare）、首字节/总时长/重复首字节 1.5×、重复导出 1.0×（基线基于 main `8605bd4` 与 export 参考 `d24ebe` 在新 5-trial 协议下由 `perf-freeze-baseline.mjs` 重冻；仍拒绝 cold ~300ms、重复导出 ~467ms、显著首字节/吞吐回归与 RSS +20% 等已知回归），worker 详情热 Median 4.5×；`ci.export.relativeMin` 对导出字节（≥0.98×）与吞吐（≥1.2×/重复 ≥1.2×）设下限，防止靠少导出内容通过检查；`ci.workload/export.absolute` 设冷详情 80ms（nightly 300ms）、替代会话中位 120ms/最大 500ms（nightly 400/1000ms）、热详情 5ms、导出 prepare/total 各 1000ms、首字节 500ms、重复 prepare/首字节 250ms 等绝对上限与 worker 超时/重启为 0。本地压测在 host load 最高约 21 时连续 5 次 clean `--check --mode ci` 全部通过；该门禁计时敏感且冻结基线在固定硬件上采集。全部性能采样门禁（渲染器/账本/workload/export/mobile/multi-window 与 nightly soak 冒烟）统一放在 `ci.yml` 的 `perf-gate` 作业，跑在 `[self-hosted, macOS]` 固定硬件 runner：同仓库 PR 与分支门禁（`run_perf` 为真）执行 CI 档，每日定时执行 nightly 档，fork PR 不触发（避免不可信代码占用自托管 runner）；失败直接阻断（不自动重试；确认是环境噪声后人工重跑，重跑结果和报告仍可追溯），报告上传为 `perf-observe` artifact。`e2e` 与 `main-full` 的 GitHub 托管作业不再包含性能采样，只跑功能 e2e、验证与静态检查。

账本记录（每样本还有完整原始字段）：

| 领域 | 指标 |
| --- | --- |
| 客户端 | CDP JS heap used/committed、`performance.memory`、DOM 节点/文档数、监听器、定时器、longtask、陈旧快照、Chromium renderer 进程 RSS（CDP `SystemInfo.getProcessInfo` + `ps -p <pid> -o rss=`；Windows 无法采集时为 null） |
| 服务端主进程 | RSS、heap total/used、external、arrayBuffers、maxRSS |
| 服务端 worker / 缓存 | worker 池 index/cost 的 isolate 峰值 heap（`process.memoryUsage().heapUsed`）与解析缓存 transcript/compact/detail 条目与字节、summary 条目；交互 transcript worker 池的 worker 数、在途/排队 job、累计/峰值耗时、取消/失败、跨 worker 实际驻留存求和的 cache/compact 条目/字节、缓存中保留的 oversized compact 条目数（未保留的超限条目不计数，空闲回收销毁 worker 后清零）、真实周期与结果峰值堆、合法排队上限 `server.interactiveWorkersMaxQueued`（`maxQueue × workers`）、流式全量 GET 的并发/排队/最大并发/高水位/累计字节/次数（`server.interactiveWorkers*`、`server.interactiveStream*`），以及 W2.3a live run 物化器（`server.liveRuns`、`server.liveRunItems`、`server.liveRunBytes`） |
| 服务端投影缓存 | 布局缓存、基础顺序缓存、项目统计缓存的条目与估算字节（对照各自字节预算与 LRU）、布局/基础顺序/统计构建与增量次数、`transcriptVersion`/`projectionRevision`/`discoveryRevision`/`layoutConfigRevision`/`worktreeEpoch`/`layoutVersion`/`stateVersion`/`runtimeVersion` |
| SQLite / 磁盘 | 读模型旧版 JSON 文件、读模型 SQLite 存储 DB/WAL/SHM 分项与合计、cache/mmap 预算字节、队列与加载/回退状态、读模型写入次数与实际写入字节（`read-model` 写路径计数，含 SQLite 写入与导入，同长度重写也计入）、按小时折算的写入字节与写入次数（`server.readModelWriteBytesPerHour`、`server.readModelStoreWriteBytesPerHour`、`server.readModelStoreWritesPerHour`）、费用 DB/WAL/SHM 分项与合计及读写页缓存/mmap 配置（`server.diskCosts*`）、跟踪状态文件总字节；SQLite cache_size/page_count/page_size/freelist_count |
| W3 调度与外围 | 后台 index/cost 车道的配置/活跃/排队/队列上限；费用查询次数/最大耗时/最大窗口行数；app-state 排队/批写/外部同步/回声忽略；session 搜索与 file/git/extension 缓存条目/字节/命中/淘汰及命令队列活跃/排队/上限；终端 ring 字节/上限、暂停终端数、outbound 排队/高水位/低水位/硬上限、硬断连与发送错误计数 |
| W4 传输与 spool | `/ws` 每连接 outbound 排队字节/帧、峰值排队字节/帧、合并次数、活跃 resync（`server.wsOutboundQueuedBytes/Frames`、`server.wsOutboundMaxQueuedBytes`、`server.wsOutboundMaxQueuedFrames`、`server.wsOutboundCoalescedFrames`、`server.wsResyncActive`）；run spool 活跃 run 数/字节/待写字节/全局字节/压缩次数/硬上限终止/写失败/活跃 resync（`server.runSpoolRuns/Bytes/PendingBytes/GlobalBytes/Compactions/HardTerminations/WriteFailures/ResyncActive`） |
| 事件循环 / 队列 | 事件循环延迟 mean/p95/p99/max；运行与可排空 run 数、活跃任务；WebSocket 客户端/仅查看客户端/待发 activity/bufferedAmount/maxBufferedAmount |

磁盘只统计 Hermit 自有状态文件：读模型 SQLite 存储（DB/WAL/SHM 合计）+ 旧版读模型 JSON（默认 SQLite 存储下为 0）+ 费用库 DB/WAL/SHM；不把附件、日志、隔离备份 `*.bak-*` 或语料计入。`disk.readModelBytes` 语义保持为旧版 JSON 字节；SQLite 存储字节、cache/mmap 与写计数在顶层 `readModelStore` 字段，账本把它们展开为 `server.readModelStore*` 指标。费用 SQLite 没有逐字节写计数，用 DB/WAL/SHM 大小快照记录；读模型写入字节来自实际写路径（SQLite 事务写入与旧 JSON 导入/回退写入都计数）。worker 线程共享 Node 进程地址空间，worker RSS 不能单独测，因此账本只把 worker isolate 的 peak heap 当作 worker 分项；读模型 SQLite 的 page cache 与 mmap 有固定小上限，字节数一并计入账本与预算。客户端 renderer RSS 是 Chromium renderer 进程集合的总 RSS，不是单个 JS isolate 的堆大小。

预算分三层，检查器在 `scripts/perf-budget.mjs`，三个模式都会跳过报告里不存在的指标：

1. **CI 相对阈值**（`ci.*.relative`）：`实际最大值 <= baseline × factor`，只用于同机同协议复测；零基线指标不做相对判断（需要约束时用绝对/漂移上限）。
2. **夜间绝对上限**（`nightly.*.absolute`）：固定上界，覆盖客户端/服务端内存、DOM、监听器/定时器、缓存、队列、SQLite cache 与磁盘。
3. **8h soak 上限**（`soak.*.absolute` + `soak.*.driftPerHour`）：固定上界加上每小时漂移上界；稳态漂移应接近 0，超出任一即失败。

`perf-budgets.json` 的 `baseline` 由 `scripts/perf-freeze-baseline.mjs` 从报告生成，同时把源报告存到 `tests/perf/perf-baseline-{ledger,renderer}.json`，并在 `baselineSources` 记录 sha256、commit、dirty、环境与样本协议（workload/export 另记 `trials=5`，校验与冻结脚本都要求 `report.protocol.trials=5`，缺协议或旧单次报告 fail-closed）；单测会核对冻结值、报告和哈希一致。`environment` 记录冻结时的平台、Node、Chromium 与视口；当前冻结基线在仓库固定的 Node `24.24.0` 上采集（Playwright Chromium + 生产构建，已接受环境）。`scripts/perf-node-version.mjs` 在这些门禁（`perf:ledger`、`perf:renderer`、`perf:validate`、`perf:workload`、`perf:freeze`）启动前校验当前 Node 与 `.node-version` 及 `perf-budgets.json` 的 `environment.node` 一致，不一致时直接以清晰提示失败退出（不采样、不写报告或基线），避免在其它 Node 版本上产生假失败或污染冻结基线；`tests/unit/perfNodeVersion.test.ts` 覆盖匹配、版本不符、两处声明不一致与缺失的负例，`tests/unit/perfFreezeBaseline.test.ts` 覆盖 `perf-workload` 采样前先校验以及部分冻结（如仅重冻 workload/export 或 ledger）时保留 `environment` 的 `chromium`/`viewport`/`corpus` 字段。预算检查失败时脚本退出非零；`pass`/`failures` 写入报告。渲染器门禁在预算文件缺失/非法 JSON、缺少所选层配置或检查抛错时同样记录 `budgets.failures` 并令 `pass: false`，`--enforce` 退出非零；账本 `--check` 在预算文件或检查异常时直接抛出并以非零退出。投影缓存的字节/条目指标（`server.projectionLayoutEntries/Bytes`、`server.projectionBaseOrderEntries/Bytes`、`server.projectionStatsEntries`）已列入 `nightly.ledger.absolute`：布局 16 条/1,000,000 B、基础顺序 16 条/4,000,000 B、统计 4,096 条；`ci.ledger.relative` 也列入相同指标，当前 Node 24 冻结基线已包含这些键，CI 按冻结基线的相对因子检查（`tests/unit/perfBudget.test.ts` 覆盖超限失败、nightly 通过及 CI 相对基线检查）。

交互 worker 池与 live run 指标（`server.interactiveWorkers`、`server.interactiveWorkersActive/Queued/MaxQueued/CacheBytes/PeakHeapBytes`、`server.liveRuns`、`server.liveRunItems`、`server.liveRunBytes`）列入 `ci.ledger.absolute`、`nightly.ledger.absolute` 与 `soak.ledger.absolute`：worker 上限 4、在途 8、排队 256（每 worker 队列 64 × 4 worker 的合法上界，与 `interactiveWorkersMaxQueued` 一致）、缓存 128 MiB、峰值堆 256 MiB、live run 4 个、10,000 items、64 MiB；这些指标不列入 `ci.ledger.relative`，由三档 absolute 固定上界生效，不放松既有阈值。`DETAIL_CACHE_BYTES` 是交互 worker 全局缓存总预算（默认 128 MiB）：先预留 `min(64 MiB, floor(total/2))` 给 worker 0 的单条 oversized compact 例外，余下按 worker 数均分正常份额，份额之和加预留不超过总预算；主线程解析器缓存默认配额为 0、不再保留第二份额度；完整 `ParsedSession` 与紧凑索引共用统一权重预算（items/graph/rows/增量状态/checkpoint），超正常份额只缓存紧凑索引，紧凑索引超份额仅能使用中央预留额度的一条例外，其余 LRU/淘汰重建；缓存统计跨 worker 求和实际驻留，峰值堆取任务运行期间 250ms 心跳与 job 结果的真实峰值（空闲 worker 不再发周期心跳，仅由 job 事件驱动；读模型存储 worker 的空闲 checkpoint/freelist 维护同样由读写活动重置一次性定时器，不再 500ms 轮询）。`tests/unit/perfBudget.test.ts` 覆盖超限失败、缺键跳过与排队/compact 条目合法上限（每 worker compact 条目上限 8 × 最多 4 worker = 32）。

交互 worker 的 compact 与流式指标（`server.interactiveWorkersMaxMs`、`server.interactiveWorkersCanceled/Failures/CompactEntries/CompactBytes/OversizedCompact`、`server.interactiveStreamsActive/Queued/MaxStreams`、`server.interactiveStreamHighWaterBytes/BytesTotal/Count`，以及主线程缓存 `server.cacheCompactEntries/Bytes/Oversized`）列入 `ci.ledger.absolute`、`nightly.ledger.absolute` 与 `soak.ledger.absolute`，不加入 `ci.ledger.relative`，由各档 absolute 的固定上界生效（compact 条目 32（每 worker 8 × 最多 4 worker）/ 字节 128 MiB / 超限 1，流式在途 8 / 排队 128 / 最大并发 8 / 高水位 16 MiB / 单次账本总字节 1 GiB / 次数 10,000，任务最大耗时 60s，取消 10,000、失败 1,000；nightly/soak 按各自更高的总量上界）。紧凑路径同一窗口的 `CompactItemMaterializer` 对每个 256KB 压缩 chunk 只 inflate 一次并复用（`compact-cache.test.ts` 覆盖）。worker 的 `clear_caches` 同时清空 parser 缓存、goal 视图缓存（先保留各文件 generation 元数据）与导出 chunk 缓存；导出 chunk 缓存默认 64 MiB/最多 4 条；捕获预算按已驻留缓存 + 全部在途 capture 计算并按 worker 共享上限，接受分块前驱逐旧 LRU，`exportCacheResidentPeak` 如实记录缓存与所有在途 capture 的驻留峰值（不超过预算）；任一 capture 超出剩余预算时只放弃当前 capture 并继续流式发送，Buffer 分支仅在该 capture 接受时复制，取消/失败在 finally 释放 capture。新增 `server/scripts/transcript-interactive-bench.ts --tier smoke|full` 以确定性临时语料输出同 worker 大转录并发小请求延迟（断言小请求不超过 5s 上界）、1 MiB 份额下 compact 驱逐与重建耗时/条目/字节/超限数、旧式全量 GET 流式累计字节与高水位及主线程堆增长（断言 ≤64 MiB）、分页/around 与 around+maxBytes 延迟及主线程堆增长（断言目标行保留）、读模型搜索就绪与查询延迟；流式高水位只计主线程在途 chunk 字节，不含 worker 侧序列化/gzip 缓冲；它不替代账本门禁。冻结基线由 `scripts/perf-freeze-baseline.mjs` 维护，当前 Node 24 基线从完整报告重采集，但未列入 `ci.ledger.relative` 的指标仍只由绝对层约束。

读模型 SQLite 存储的新指标同样不加入 `ci.ledger.relative`：`server.readModelStoreBytes`（DB+WAL+SHM 合计 384 MiB，其中 DB/WAL/SHM 分项上限 192/192/16 MiB，DB 分项只在 nightly/validate 检查）、cache 4 MiB、mmap 8 MiB、排队会话/忽略项各 10,000、paths/touch/persistRunning/loading/fallback 按上限 1/1/1/0/0、写字节每小时与 SQLite 写字节每小时各 512 MiB、SQLite 写次数每小时 10,000，都列入 `ci.ledger.absolute`、`nightly.ledger.absolute` 与 `soak.ledger.absolute`；`soak.ledger.driftPerHour` 增加 `server.readModelStoreBytes` 1 MiB/h。它们不列入 `ci.ledger.relative`，因此 CI 里由 `ci.ledger.absolute` 生效，nightly 由 `nightly.ledger.absolute` 生效；`tests/unit/perfBudget.test.ts` 覆盖这些指标的 CI/nightly 绝对值超限失败与不在相对层校验。既有阈值未被放宽。`server.readModelStoreFallback` 只在运行时真正切换到旧版 JSON 时变为 1（worker 退出、不可重试写入错误或连续失败达到阈值，见 `docs/OPERATIONS.md` 的「回退」）；`HERMIT_READ_MODEL_STORE=json` 强制模式不计为回退，也不会被该预算标记为失败。

W3 调度、写入与外围指标（`server.worker*`、`server.costQueryMaxMs`、`server.costQueryMaxWindowRows`、`server.appStateQueued`、`server.sessionSearchMaxMs`、`server.fileSearch*`、`server.gitCache*`/`server.gitRunner*`、`server.extensionCache*`、`server.terminal*`、`server.diskCostsReaderCacheKib`/`WriterCacheKib`/`MmapBytes`）列入 `ci.ledger.absolute`、`nightly.ledger.absolute` 与 `soak.ledger.absolute`，不加入 `ci.ledger.relative`，由各档固定上界生效（终端 ring 256KB/终端、outbound 高/低/硬 1MiB/256KiB/4MiB、后台车道队列 256、缓存 4MiB 等；CI 费用查询最大窗口行数 50 万、nightly/soak 200 万，最大耗时 5s/10s）。`tests/unit/perfBudget.test.ts` 覆盖这些指标不在 CI 相对层、三档上限通过与超限失败；既有阈值未被放宽。

W4 传输与 spool 指标（`server.wsOutboundQueuedBytes/Frames/MaxQueuedBytes/MaxQueuedFrames/CoalescedFrames`、`server.wsResyncActive`、`server.runSpoolRuns/Bytes/PendingBytes/GlobalBytes/Compactions/HardTerminations/WriteFailures/ResyncActive`）同样只列入 `ci.ledger.absolute`、`nightly.ledger.absolute` 与 `soak.ledger.absolute`，不加入 `ci.ledger.relative`，由三档固定上界生效。CI/三档的 outbound 排队字节与峰值 16 MiB、排队帧与峰值帧 65536、合并次数 100000（nightly/soak 1000000）、活跃 resync 4（nightly/soak 8）、spool 活跃 run 8（nightly/soak 16）、spool 字节/全局 256 MiB、待写 128 MiB、压缩 10000（nightly/soak 100000）、硬上限终止与写失败 CI 为 0（nightly/soak 为 4）。`tests/unit/perfBudget.test.ts` 的 W4 用例断言三档绝对上限存在、不在 CI 相对层、空 summary 缺键跳过、每个指标在 ci/nightly/soak 超限均失败。`sessions_changed` 服务端合批未实施：基准（4 个窗口 × 100ms 内 50 次 62B 通知，记录见 `tmp/perf-w4-evidence/benchmark.json`）显示客户端已按窗口以 120ms 定时合并并在 `POST /api/sessions/changes` 聚合 ids，请求数从 200 降到 4（-98%）；服务端再加 50ms 合批只把广播帧从 200 降到 8（-96%，字节 12.4KB→0.5KB），请求数仍是 4，且需引入 revision/flush 同源与交错并发语义，收益不足以证明复杂度，因此保留单次 stringify 立即广播。高水位同 block delta 合并由 `server/src/ws/outbound.test.ts` 与 `hub-resync.test.ts` 验证；同一基准对 4000 个 512B 同 block delta 的结果为发送帧 4000→1676（-58%）、字节 2,504,000→2,239,064（-11%），合并掉的是重复 JSON 外壳。共享 Buffer 未加入（单次 stringify + 连接级过滤已满足预算）。

### W5/W6 平台、弱网与多窗口门禁

W5/W6 的新指标全部走 `ci`/`nightly`/`soak` 三档 `absolute`（不加入 `ci.relative`）；`checkPerfBudgets` 的返回值新增 `missing` 数组，记录因缺值、缺基线或缺少时长而跳过的指标（`reason: missingValue | missingOrZeroBaseline | missingDuration`），既有跳过语义不变但报告可区分“跳过”和“通过”。`tests/unit/perfBudget.test.ts` 覆盖 desktop/desktopStartup/mobile/multiWindow 三档上限通过、每个指标超限失败、W5 账本新指标（`client.staleContexts`、`server.wsBroadcasts/wsBroadcastFrames/wsBroadcastBytes`、`server.sessionsChangesRequests/Builds/Coalesced/ProjectsCalls/InFlight/MaxInFlight`）三档存在与超限、缺值与缺基线 `missing` 语义；`tests/unit/perfDesktopStartup.test.ts` 与 `tests/unit/perfDesktopMemory.test.ts` 覆盖日志解析、缺日志、坏行、阈值、冷却、周期采样与隐藏窗口提前加载负例；`tests/unit/desktop-startup.test.ts` 与 `tests/unit/desktop-startup-flow.test.ts` 覆盖启动缓存白名单/损坏/超大、骨架内容安全边界，以及隐藏窗口延迟加载、用户关闭后不弹回、启动期菜单命令排队、加载失败重试与 server 恢复后重新加载；`tests/unit/perfDesktopRun.test.ts` 用假 Electron 可执行文件端到端验证桌面壳运行器、隔离 userData 不注册登录项、门禁失败传播、缺二进制明确失败与 soak 时长门槛；`tests/unit/wsTicket.test.ts` 覆盖换票单飞、超时/强制作废与挂起 fetch 中止。

- **桌面启动（`perf:desktop-startup`）**：桌面壳把启动里程碑写入 `logs/desktop.log`（`window-created` 带 `loadPlan`/`show`，`skeleton-loaded`、`window-ready-to-show`、`server-ready`、`window-loaded` 带 `deferred`/`shown`/`reason`、`window-load-deferred`、`window-load-retry`，均有 `sinceStartMs`）。`scripts/perf-desktop-startup.mjs` 解析日志为 `summary`（`desktopStartup.skeletonLoadedMs/readyToShowMs/serverReadyMs/windowLoadedMs` 的 max/min/median、`windowCount`、`hiddenDeferredWindows`、`hiddenEarlyLoads`），缺日志、无有效里程碑、坏行或隐藏窗口（`loadPlan=defer`）在首次显示前就加载完整应用会明确失败（报告 `budgets.failures` 的 `desktopLogPresent`/`desktopStartupSamples`/`desktopStartupMalformedLines`/`desktopStartupHiddenLoadedBeforeShow`），不会把空门禁判绿。三档绝对上限：骨架 1000ms、首屏可显示 1000ms、本地 server 就绪 3000ms、窗口加载完成 5000ms（本机 Electron 实测骨架与首屏约 0.3–0.4s、server 就绪 1–3s、窗口加载完成 2–3.5s；旧日志基线未冻结在当前 Node 24 环境下，阈值按实测上界收紧并保留慢机与冷启动余量）。`pnpm perf:desktop-run --mode nightly|soak` 在隔离 `HERMIT_DESKTOP_HOME`/端口/`userData`（预置 `login-item-setup`，避免在 runner 上注册登录项）中启动真实桌面壳（`HERMIT_DESKTOP_STAGE_DIR` 指向 stage server），等待 `server-ready`/`window-loaded` 后运行到目标时长（nightly 默认 20 分钟，soak 8 小时），终止壳并归档 `desktop.log`，再对日志运行启动与内存门禁；缺少 Electron 二进制、无 GUI 会话（WindowServer）、stage/main 未构建或壳提前退出都会带可操作信息失败。
- **桌面渲染进程内存（`perf:desktop-memory`）**：桌面壳每 60s 采样一次，工作集超过 1.5 GiB 才写 `renderer-memory`（壳侧按窗口 id 10 分钟冷却，行内 `pid` 为渲染进程 pid；门禁按 `pid:window` 校验冷却）；`HERMIT_MEMORY_SOAK=1` 时每次采样另写一条 `periodic=true` 行（不计入冷却）供 soak/nightly 漂移检查。`scripts/perf-desktop-memory.mjs` 解析日志并按窗口/进程检查冷却违规（`desktop.rendererCooldownViolations` 上限 0）、工作集/峰值工作集/JS 堆上限（2048/4096/3072 MiB，nightly/soak 堆上限 2048 MiB）及 nightly/soak 工作集漂移 32 MiB/h（漂移按每个窗口/进程样本时间序列的最小二乘斜率换算到窗口时长，只对正向增长计费；单次采样抖动或内存回落不会误报）；缺日志、无样本、坏行明确失败（`desktopLogPresent`/`desktopRendererMemorySamples`/`desktopMalformedLines`）。该门禁已与 `desktop.log` 的既有采样衔接，不改变桌面壳只记录不重载/不结束窗口的行为。
- **桌面门禁 CI 接线**：`desktop-gate` 作业在独立 workflow `.github/workflows/perf-desktop.yml`：每日 `schedule`、手动 `workflow_dispatch`，以及同一仓库分支的 PR 打上 `perf:desktop` 标签时运行（fork PR 不触发），跑在带已登录 GUI 会话的自托管 macOS runner 上，执行 `pnpm perf:desktop-run --mode nightly`；`workflow_dispatch(soak=true)` 或每月 1 号的 `soak` 作业先创建 `tmp/` 并预检运行日志可写，再并行运行 `perf:desktop-run --mode soak` 与 `perf:soak`（分别捕获退出码），同时覆盖桌面壳启动、渲染进程内存漂移与服务端账本（内存/DB+WAL/DOM/context/队列/定时器）。两者都上传报告与 `desktop.log` artifact。PR/`main-full` 的 GitHub 托管 runner 不启动真实桌面壳，仅由单测与 fixture 校验门禁逻辑。
- **移动弱网与 WebView（`perf:mobile`）**：`scripts/perf-mobile.mjs` 在隔离沙箱上用 Playwright Chromium 以 390x844、`isMobile`、`hasTouch`、`reducedMotion: reduce` 加载观察构建，经本机 TCP 代理套 CDP 慢 3G（延迟 200ms、下行 60KB/s、上行 20KB/s），记录首屏加载时间、传输字节、请求数、重复 API 请求、列表/增量请求、WebSocket 数，再打开分页长会话（`tests/e2e/corpus.ts` 的 `scroll` 会话）量 DOM 节点/JS 堆/横向溢出，最后断网再恢复验证重连与页面恢复。当前实测：慢网首屏约 11.8s、34 个请求、615KB 传输、重复 API 请求 0、`/api/sessions` 1 次、`/api/sessions/changes` 0 次、WebSocket 1 个；长会话 635 DOM 节点、7 行、JS 堆约 17.7MB、无横向溢出；断网恢复约 104ms 重连并补收帧。预算（三档 absolute）：首屏 30000ms、传输 8 MiB、请求 400、重复 API 请求 0、列表请求 1、增量请求 0、WebSocket 1、横向溢出 0、DOM 节点 3500、JS 堆 160 MiB、断网恢复 12000ms。`perf:mobile` 同时校验 `assertions`（含无页面错误、离线恢复后壳可见等）与预算，失败退出非零；`tests/unit/perfBudget.test.ts` 覆盖这些上限的通过/超限。原生 WebView 的内存/进程指标无法由 Playwright 自动采集，真机步骤见 [MOBILE-APP.md](MOBILE-APP.md) 第 9 节。
- **多窗口 fanout 与重复请求（`perf:multi-window`）**：`scripts/perf-multi-window.mjs` 起 4 个 WebSocket 窗口（其中 1 个 `viewingOnly: true` 查看另一会话），连续 12 次 unread 写入（间隔 350ms）测 `sessions_changed` 广播放大、`POST /api/sessions/changes` 的 20 个并发相同请求合并（经单 keep-alive socket 管线化确保同时到达），以及暂停读取的慢连接在 160 次 32KB `PATCH /preferences` 下的每连接 outbound 队列上界与恢复/断开。当前实测：每个广播 4 帧/约 338B、`viewingOnly` 窗口仍收到全局广播；20 个相同 changes 请求合并为 1 次构建 + 1 次项目列表（`coalesced=19`）；慢连接峰值排队 4,090,439B（≤4MiB 硬上限）、122 帧（≤4096）、峰值 `bufferedAmount` 33,808B，连接按硬上限关闭。服务端在 `api.ts` 对相同 revision+ids 的并发 `/sessions/changes` 做 in-flight 共享（不缓存完成结果，保留 `sessions-projection.test.ts` 语义），`Hub` 统计 `broadcasts/broadcastFrames/broadcastBytes` 并保留 `viewingOnly` 连接级过滤；`perf-multi-window` 断言 `viewingOnlySeesGlobal`、请求合并、慢连接有界与排空/关闭，三档预算约束 fanout 帧/字节、changes 构建与项目列表比例、慢连接排队字节/帧与 `bufferedAmount`。
- **8h soak 门禁**：`pnpm perf:soak` 仍为 2880 样本 × 10s（8 小时）；报告新增 `soak`（`targetHours/elapsedHours/completed/smoke/samples/intervalMs/driftChecked`）与 `checks`（`observerReady/clientRssMeasured/pageErrorsClean/soakDurationSatisfied`）。非 smoke 的 `--mode soak` 若实际时长不足 `protocol.soakHours` 会以 `soakDurationHours` 明确失败；`--soak-smoke` 显式标记短时验证并跳过 `driftPerHour`（`budgets.driftSkipped: true`、`soak.driftChecked: false`），仍检查绝对上限、观察器就绪与客户端 RSS 采集。`--check` 继续强制 Node 版本与 `.node-version`/`environment.node` 一致，缺指标按上述 `missing` 记录而不误判通过。CI 接线：PR 的 `e2e` job 只跑功能 e2e；全部性能门禁由自托管固定硬件上的 `perf-gate` 作业在同仓库 PR/分支门禁（`run_perf` 为真）跑 CI 档（渲染器门禁仅在 `run_web_build` 为真时跑）、每日定时跑 nightly 档（含 `perf:soak:smoke`），fork PR 不触发；每日 `main-full` 在 GitHub 托管 runner 只跑功能全量与静态检查；`desktop-gate`（自托管 macOS GUI runner）每日、手动或 PR 打 `perf:desktop` 标签时运行 `perf:desktop-run --mode nightly`；每月 1 号定时或 `workflow_dispatch` 的 `soak=true` 在自托管 macOS runner 上并行跑完整 `perf:soak` 与 `perf:desktop-run --mode soak`（GitHub 托管 runner 单 job 上限 6 小时，不能承载 8h）。

### 本地门禁、Node/Electron 升级与基线维护

- **本地跑同一组 CI 门禁**：`pnpm perf:gate` 依次运行观察构建、渲染器泄漏、账本、workload/export、mobile、multi-window 的 CI 档检查；`perf:workload` 要求干净的已提交 checkout（脏工作区必然 provenance 校验失败），所以改完先提交再跑。`scripts/verify-gate.mjs` 的 Stop 检查在改动 `web/`、`server/`、`packages/protocol/` 或 `desktop/` 且未见成功 `pnpm perf:*` 命令时只提醒、不阻断；PR 模板也有对应勾选项。桌面真实壳本地用 `pnpm perf:desktop-run --mode nightly`，或在同一仓库 PR 打 `perf:desktop` 标签触发自托管 runner。
- **Node/Electron 升级**：`.node-version`、`perf-budgets.json` 的 `environment.node` 与冻结基线必须一致；升级 Node 时在同一个改动里更新 `.node-version`，按新版本重新采集并 `pnpm perf:freeze` 重冻全部四份基线（ledger/renderer/workload/export），再跑全套 `perf:gate`；`scripts/perf-node-version.mjs` 在门禁启动前 fail-closed 拒绝其它 Node 版本。Node 26 兼容任务只跑功能验证，不跑性能门禁。Electron 升级后执行 `pnpm perf:desktop-run --mode nightly` 并检查桌面启动/内存门禁，必要时按实测更新桌面绝对阈值。
- **月度基线复核**：每月 1 号的 8h soak 与每日 `main-full` 全绿后，在干净 `main` 检出上按同一 Node 重采 ledger/renderer/workload/export 四份报告并用 `pnpm perf:freeze` 冻结，人工审 `perf-budgets.json` 与 `tests/perf/perf-baseline-*.json` 的数值变化再提交；禁止手改基线数字，也不在 nightly 变红时重冻掩盖回退。发版前确认最近一次月度 soak 与 `desktop-gate` 通过（见 [OPERATIONS.md §5](OPERATIONS.md#5-版本与发版)）。

## 4. 四张清单的基线校验

这些校验只度量当前行为，不替代目标实现；对应的断言/脚本随代码演进更新。

### 4.1 路由解析器调用计数

`server/src/http/route-parser-spy.test.ts` 用计数桩替换注入 API 的 `deps.transcript`，记录每个 HTTP 路由经该端口的调用；设置 `HERMIT_PERF_SPY_OUT=tmp/perf-route-spy.json` 可写出机器可读报告。原生会话动作（`fork`/`rename`/`delete`/`plan-approval`）、HTTP 的 `POST /sessions/:id/plan-approval`、类型化 `readSessionModeInfo` 端口与 WebSocket `Hub` 入口由 `server/src/agent/transcript-port-spy.test.ts` 计数：测试用 mock 拦截 SDK 原生动作、注册带计数 `TranscriptSource` 的假 harness，并通过 registry 的测试 spy（`__setTranscriptPortSpyForTests`，生产路径为空操作）记录经聚合 `transcripts` 端口的真实调用；plan-approval 的路由请求通过 `ApiDeps.sessionActionDeps` 注入假的 Codex app-server 序列，不启动真实进程。

`server/src/agent/run-callbacks-spy.test.ts` 用真实 `RunManager` 与生产同源的 `transcriptRunCallbacks()` 工厂（`server/src/agent/run-callbacks.ts`，`index.ts` 直接展开同一工厂）做集成计数，驱动恢复启动、`turn_end` 回执、空闲切模式与编辑门禁的进程退出路径：未注入交互池的同步基线路径中，启动时 `hasRuntimeSession`→`hasSession`、`readSessionModeInfo`、`readGoal` 各一次，`referenceContext` 按引用会话 `getSession` 一次，`turn_end` 再 `readGoal` 一次，空闲 `setSessionMode` 经 `readSessionCwd`→`getSession` 与 `readSessionModeInfo` 各一次，进程退出时 `verifyEditCheckpoint`→`getSession` 一次；注入交互池后 `referenceContext`/`verifyEditCheckpoint` 各走一次 `pool.reference`/`pool.verifyCheckpoint`，`getSession=0`；`resolveBackend` 通过选中的后端和启动模式验证结果（不经转录端口），`readModeAvailability` 读取 Claude settings 文件、不经转录端口。`readSessionModeInfo` 已收敛为 `TranscriptSource` 的类型化方法，由聚合 `transcripts` 分派到所属 harness 并被 spy 计数；Claude 实现只在 `claudeTranscript` 内调用，Codex 返回 `null`。`server/src/claude/sync-parse-boundary.test.ts` 是同步解析调用的可执行回归屏障：扫描生产源码并精确比对允许清单（`parseSessionFile`、`parseForIndex`、`readCodexRollout` 的既有调用点），任何新增直接同步解析都会使测试失败，除非显式评审并更新清单。

搜索与读模型的后台解析不计入按 HTTP/WS/run 请求的端口计数，但有独立 before 基线：`server/src/read-model/background-parse-baseline.test.ts` 在全新进程启动读模型，断言共享 worker 池 `poolStats().index.count` 的增量等于 Pass1 摘要与 Pass2 文本索引 job 数（`indexed + textIndexed`），`readModelStatus()` 的 `indexed`/`total`/`textIndexed`/`textTotal`/`pending` 同步可见；搜索查询只读投影 `units`，不增加 worker job。读模型默认解析并发按可用并行度一半（上限 4），显式 `HERMIT_COST_WORKERS` 可放宽到池上限 8。

当前基线（实测见 `tmp/perf-route-spy.json`；下表首先是无交互池时的同步端口计数）。生产启用交互池时（且未禁用 `HERMIT_INTERACTIVE_POOL_DISABLED`）：详情 `GET /sessions/:id` 走 `pool.detail`/`detailStream`，`GET /sessions/:id/internal/:line`、`turn-diff`、`subagents`、`subagents/:agentId` 走对应 worker job（Claude Code 且存在文件时；无池才回退旧同步路径），状态写 pin/unread/waiting-ack/archive/model/effort 与 sidebar move 走 listed/origin 摘要或 `pool.meta`（仅 summary），原生动作 fork/rename/delete/plan-approval 走 `resolveSummary`/`resolveForkPoint` worker job，RunManager `referenceContext`/`verifyEditCheckpoint` 走 `pool.reference`/`pool.verifyCheckpoint`，以上均不调用主线程 `getSession`（`route-parser-spy.test.ts` 的注入池用例、`run-callbacks-spy.test.ts` 与 `transcript-port-spy.test.ts` 断言 `getSession=0`）。下表各行的同步调用只描述无池基线或其回退路径：

| 路由 / 入口 | 转录端口调用 |
| --- | --- |
| `GET /projects` | `listProjectsAsync`（各 harness 异步实时 stat，不跨请求缓存 `exists`） |
| `GET /sessions?compact=1` | `listSessions`（首次按 `transcriptVersion` 惰性构建基础顺序，响应每次叠加易变 state） |
| `GET /sessions?projectId=…` | `listSessions` → `projectPathFromId` → `sessionsForProject` |
| `POST /sessions/changes` | `listedSummary`（每个 id 索引查找，不调用 `listSessions`）→ `listProjectsAsync` 一次 |
| `GET /sessions/:id`（含 `after`） | 无池基线 `getSession`；池模式 `pool.detail`/`detailStream`（`getSession=0`） |
| `GET /sessions/:id/internal/:line` | 无池基线 `hasSession` → `transcriptFile` 再读第 N 行；池模式 `hasSession` 探活后走 `pool.line` |
| `GET /sessions/:id/goal` / `subagents` / `tasks` | 无池基线 `hasSession`；池模式 `subagents` 走 `pool.subagents`/`pool.subagent`，goal/tasks 语义不变 |
| `GET /sessions/:id/turn-diff` | 无池基线 `getSession`；池模式 `pool.turnDiff`（`getSession=0`） |
| `POST /sessions/:id/reveal` | `transcriptFile` |
| `GET /search/sessions` | 无该端口调用；搜索只读投影 `units`，后台解析由读模型 worker 池独立计数（见下） |
| `POST /sessions/:id/effort` | 无池基线写入前后各 `getSession` 一次；池模式 listed/origin 摘要或 `pool.meta` summary-only，`getSession=0`，池错误按 unavailable/busy 503、canceled（客户端 abort/断开 499 空响应；服务端 `cancelSession` 409 JSON `transcript_job_canceled`）、changed 409、failed 502 映射且不写状态 |
| `POST /sessions/:id/pin` / `unread` / `archive` / `model` | 无池基线写入前后各 `getSession` 一次；池模式同 effort 走摘要/`pool.meta`，`getSession=0` 并映射池错误码 |
| `PATCH /projects/:id` | `projectPathFromId` → `projectIdFor` |
| `POST /projects` / `POST /projects/restore` | `projectIdFor` |
| `POST /projects/merge` | `listSessions`（归并成员实时解析） |
| `POST /projects/unmerge` | 无该端口调用 |
| `DELETE /projects/:id` | `projectPathFromId` → `sessionsForProject` |
| `POST /projects/:id/open` | `projectPathFromId` → `knownProjectPaths`（无法读到会话目录时用布局路径枚举） |
| `DELETE /sessions/:id`（仅 origin 记录路径） | 无池基线写入前后各 `getSession` 一次并探测 `transcriptFile`；池模式 `cancelSession(sessionId)` 后经 summary 解析不调用 `getSession` |
| `POST /sessions/:id/fork` / `PATCH /sessions/:id` / `DELETE /sessions/:id`（原生动作路径） | 无池基线 SDK mock 命中且每次动作 `getSession` 一次，HTTP 路由另有写入前后 `getSession` 与 `transcriptFile`；池模式动作经 `pool.meta`/`pool.forkPoint` 等 worker job，`getSession=0` |
| `POST /sessions/:id/plan-approval` | 无池基线经 registry spy `getSession` 一次；池模式经注入池 worker job（`getSession=0`），再由注入的 Codex app-server 序列返回批准提示词 |
| `run` / `rename` / `delete` / `plan-approval` 原生动作（直接调用） | 每个动作经 registry spy `getSession` 一次（`delete` 还可能探测 `transcriptFile`） |
| 类型化 `readSessionModeInfo` 端口 | registry spy 按 `readSessionModeInfo:<id>` 计数并分派到所属 harness；Claude 返回解析后的模式信息，Codex 返回 `null` |
| RunManager 恢复启动 / `turn_end` / 空闲 `setSessionMode` / 编辑门禁退出 | 无池基线：启动 `hasSession` + `readSessionModeInfo` + `readGoal` 各 1、`referenceContext` 按引用 `getSession` 1；`turn_end` `readGoal` 1；`setSessionMode` `getSession` + `readSessionModeInfo` 各 1；退出 `getSession` 1。池模式 `referenceContext`/`verifyEditCheckpoint` 改走 `pool.reference`/`pool.verifyCheckpoint`，`getSession=0` |
| WebSocket `Hub` 运行消息 | 无池基线 `getSession` 解析会话目录并按类型调用 `knownProjectPaths`；`startRun` 在 `await ensureSessionMeta` 后复核连接、会话目录/cwd、权限模式与外部占用，失败清理 `ownedRuns` 并 reject；会话切换/最后查看者断连触发 `cancelSession` |

覆盖边界：`run-manager.ts` 自身不直接调用 registry 的 `transcripts`，而是调用 `index.ts` 通过 `transcriptRunCallbacks()` 注入的回调；`run-callbacks-spy.test.ts` 用真实 `RunManager` + 同一工厂覆盖这些回调，但直接构造管理器而不启动 HTTP/WS 服务进程，HTTP 路由由 express 路由测试单独计数。`resolveBackend` 的端口外效果由后端/模式选择断言验证。搜索与读模型后台解析不按请求计入上表，它们的独立 before 基线由 `background-parse-baseline.test.ts` 的 worker job 与 `readModelStatus()` 计数给出。

### 4.2 字段失效

`pnpm perf:validate` 在隔离沙箱里逐项写入状态字段，断言 `GET /sessions?compact=1` 的 ETag/响应体、行字段值与 `POST /sessions/changes` 是否报告该 id；任一不成立或其它清单断言失败时脚本退出非零：

| 字段 | 写入接口 | 列表行 | ETag/列表 | `/sessions/changes` |
| --- | --- | --- | --- | --- |
| `pinnedAt` | `POST /sessions/:id/pin` | 置顶/取消后立即反映 | 变化 | 报告 id |
| `unreadAt` | `POST /sessions/:id/unread` | 已读/未读立即反映 | 变化 | 报告 id |
| `archivedAt` | `POST /sessions/:id/archive` | 归档/恢复立即反映 | 变化 | 报告 id |
| `preferredModel` | `POST /sessions/:id/model` | 覆盖值写入/清除 | 变化 | 报告 id |

`server/src/http/sessions-projection.test.ts` 扩展了表驱动失效验证：

- 在 hidden / merged / origin / command 项目条件下，`/sessions?compact=1` 与 `/sessions/changes` 的返回 id 集与顺序一致，且保留 compact 截断、origin 未落盘摘要与 hidden 项目差异；
- 逐项改转录 summary、项目统计、配置名称、hidden、origin state、pin、unread、archive、permissionMode、context（完整 `/sessions`，compact 本身丢弃 context）、model、effort、run working/running、live activity、prompt binding 后，响应体与 ETag 均变化；
- worktree 归并变化改变 `/changes` 的项目列表与 ETag；pin/unread 写入后 `/sessions` 不重建基础顺序/布局/统计，`/changes` 不遍历 `listSessions`，且只调用一次 `listProjectsAsync`。

`server/src/read-model/projection-cache.test.ts` 覆盖来源版本与缓存失效：`transcriptVersion` 变化前基础顺序惰性构建、只在完整列表路径构建；统计按受影响项目增量更新，pin/unread 不重建布局或统计；会话跨项目移动更新成员，删除/移出最新成员或 `substantive=false`/`messageCount=0` 时项目 `lastActiveAt` 与排序按剩余成员重算；配置/hidden、Pass1 与 `invalidateLayout('worktree')` 推进布局版本并重新解析候选路径；TTL 过期且 worktree 关系变化时（不显式 `invalidateLayout`）重建布局并刷新该 scope 统计缓存，`sessionCount`/`lastActiveAt`/排序即时正确；布局缓存版本在构建前锁定，各 scope（`*` 与每个 backend，含复合 `knownProjectPaths()`）共享同一版本，不再因某 scope 构建而互相作废；空目录创建/删除在同步与异步项目列表即时反映 `exists`/`missingPaths`；布局 TTL 可注入过期。授权等热路径在布局缓存未过期且版本未失效时通过 `knownProjectPaths()` 做到零目录 stat、零 canonical 重解析、零 worktree 探测；TTL 过期（默认 30s）或 config/discovery/pass1 失效后的首次读取会在该次调用同步完成一轮候选探测并重建，之后恢复命中；TTL 过期重建不改变 `layoutVersion`，若该 scope 的 `pathGroup` 变化则同步失效该 scope 的项目统计缓存，`sessionCount`/`lastActiveAt`/排序立即按新归并计算，`pathGroup` 未变时保留统计缓存；多 scope 交替读取互不作废；`exists`/`missingPaths` 始终按响应实时 stat。布局与基础顺序缓存按字节预算做 LRU 淘汰：单测通过测试钩子注入真实超预算的预算值，验证新构建淘汰最久未访问条目、保留并命中最近访问项；对应字节/条目指标纳入账本与 nightly 绝对预算门禁。`stateVersion` 与 runtime 诊断版本在 S1 只落最小版本读取/失效钩子；完整内存状态 store 与写语义属于后续 W3，当前缓存仍由上述版本与测试约束。

### 4.3 10k 会话/条目增量复制计数

`tests/unit/perfDeltaBaseline.test.ts` 固定旧纯函数参考路径（`applyServerDeltaList`/`applyUpdatedItems`）的复制量，作为阶段 B 之前的基线；生产会话 delta 已改走 `resolveServerDelta` + `SessionListStore.applyDelta` 增量路径，不再全量复制/排序：

- 10k 会话 + 1 条变更 delta（旧纯函数）：结果数组复制 10,000 个槽位，仅 1 个新行对象，9,999 个行引用复用；
- 10k 会话 + 空 delta（旧纯函数）：仍重建/排序整个 10k 数组；
- 10k 条目 + 1 条修订（旧纯函数）：返回新数组，替换 1 个条目，复用 9,999 个引用；
- 无更新：原样返回同一数组，0 次复制。

`tests/unit/clientStore.test.ts` 在 10k 会话与 10k transcript item / run item 上验证 Provider 实例 store 的增量成本（以下计数均指 store 内部发布/复制/扫描，不含消费端读取）：

- 会话 server delta 生产路径（`resolveServerDelta` + `store.applyDelta`，不重建整表、不全表深比较）：单条 summary 原地更新（排序键不变）`entityCopies = 1`、`orderCopies = 0`、`fullScans = 0`，10k 行本机（Node 24.24）约 0.006 ms/次、全量刷新约 1.3 ms/次；排序键变化时重建一次顺序快照（`orderCopies = 1`、`fullScans = 1`）；删除/新增为结构变化，同样计一次扫描与顺序复制。全量刷新 `replaceAll` 如实计 `fullScans = 1`。增量结果在 overlay/activity clock/缺失会话/排序上与 `applyServerDeltaList` 等价。本地单条更新、按 sessionId 订阅只通知受影响 id，selector 同依赖版本不重算。
- transcript 一次流式 delta：store 内部 `entityCopies = 1`、`orderCopies = 0`、`fullScans = 0`，未变 item 引用保持，detail 订阅只收到一次通知、顺序订阅不通知；append/trim 结构操作标记为 O(N) 顺序复制与一次扫描，trim 保留 pinned 行与 `before` 游标。meta/version 与 detail 失效在 item/order 通知前完成，监听器内 `getMeta()`/`getDetail()` 不撕裂。
- runs 一次 `block_delta`：dispatch 本身 `entityCopies = 1`、`orderCopies = 0`、`fullScans = 0`、`topLevelCopies = 0`，只通知该 item/run/global，不通知 order 或其他 slice；流式与批量事件输出与 `runsReducer` 深等价。slice/run/order/item 监听器内读 `getState()` 与版本一致（含删除 run）。
- 消费端按域订阅（阶段 C 已接入生产路径）：`tests/unit/clientStoreConsumers.test.ts` 在 10k 会话/transcript item/run item 上通过生产 hooks（`renderToStaticMarkup` 渲染 `useSessionsData` 同源 hooks：`useSessionStructureSnapshot`/`useSessionEntity`/`useTranscriptStructure`/`useTranscriptItem`/`useRunsMetaIndex`/`useRunMeta`/`useRunItem`/`useRunIdForSession`/`useSessionLiveRows`/`useRunStructure`/`useRunActivity`/`useViewRowItem`/`useViewRowItems`）与生产 channel 验证：流式 delta 后 `entityCopies = 1`、`orderCopies = 0`、`fullScans = 0`、`topLevelCopies = 0`，transcript 只通知被改 item，`transcriptStructure`/run meta index/run structure/run index/session live rows 不通知，`viewRowChannel` 只通知受影响行、`viewRowsChannel` 未变行保持引用，run activity 只通知该 run；selector 求值/遍历量有界（transcript 与 run 各 ≤4 次/重渲染）。会话行内字段 delta `entityCopies = 1`、`orderCopies = 0`、`fullScans = 0`，只有该实体通道通知，结构快照不重建且保持同一引用；结构字段变化才重建结构快照一次（`fullScans = 1`）。runs `block_delta` 只通知该 item 通道，不通知 run meta 或其他 slice；`goal_update` 只通知 goals slice。`useSessionsData` 的 `detail` 不再订阅整 detail 或 `getDetail()`；App 转录合并、`FindBar` 数据索引与 live run 合并均走描述符/按 item/按 run 订阅（`web/src/state/rowDesc.ts`、`viewRowChannels.ts`、`search/findIndex.ts`），`tests/unit/clientStore.test.ts` 的旧整快照测试保留为 store 原始接口记录。
- 虚拟化：侧栏会话列表（含项目分组会话列表，五条预览与「显示全部」按钮在虚拟列表外）与转录行都采用 DOM 卸载式窗口。侧栏 >80 行时按视口 ± 6 行（`VIRTUAL_OVERSCAN`）挂载；`tests/unit/virtual-window.test.ts` 覆盖固定/测量行高、overscan、边界夹紧、prepend 锚定、裁剪后锚点失效与 `offsetForRow`。转录行 >80 行时使用 `web/src/utils/virtualRows.ts` 的 keyed 窗口（视口 ± overscan，行高 DOM 测量缓存，`.transcript-spacer` 保持高度，选区行与视口分段渲染以保留跨行复制），保留 `WINDOW_ROWS` 加载窗口、older 分页/`windowEpoch` 锚定、`liveRowIds` trim、折叠展开重测、查找/导航跳转与移动端布局；查找索引对已挂载行读取实际 DOM 渲染文本（与高亮共用采集器），未挂载行按默认折叠/披露状态从 item 数据推导（Markdown 解析为纯文本，折叠回合与未展开的 thinking/tool/compact summary 不计；两条路径同样跳过卡片标题/计数、脚注上标与回链等 chrome，改动卡片提示与客户端提示行（`notice:history`/`notice:interrupt`）按同一本地化文本计入，notice 用本地化文本，用户提示按引用渲染后的文本），同一渲染行 key 内跨 item 连续分配 ordinal，DOM 展开/折叠触发重扫；`tests/unit/virtualRows.test.ts`、`tests/unit/findIndex.test.ts`、`tests/e2e/transcript-virtual.spec.ts`、`tests/e2e/find-semantics.spec.ts` 与 `tests/e2e/sidebar-virtual.spec.ts` 覆盖窗口/行高/锚定/分页/折叠/查找语义/导航/跨行复制/侧栏虚拟化/手机端，两套 shell 既有 e2e 回归。
- 大文本缓存：`web/src/utils/weightedCache.ts` 统一按条目数与权重双上限 LRU（复用 `memoryBudget.ts` 的 `evictWeighted`）；Markdown 解析结果按文本+语言+插件/处理器上下文缓存（`MARKDOWN_ENTRIES = 64`、`MARKDOWN_CHARS = 2_000_000`、单块上限 `MARKDOWN_MAX_CHARS = 512_000`，单实体版本变化换 key 失效）；高亮结果沿用字符预算缓存并改用同一 `WeightedCache`（40 条 / 4M 字符 / 单文件 256k 上限，暴露命中统计）；diff 的 `diffRows`/`splitRows` 按 hunks/rows 数组引用（item 版本）用 `WeakMap` 缓存，`parsePatch` 按补丁文本用 32 条 / 2M 字符 LRU；`tests/unit/large-text-cache.test.ts` 覆盖命中、版本变化失效、超限淘汰与预算。既有懒载视图（Settings/Costs/Extensions/Remote/Terminal 等）保持不变。
- 入口字节：`scripts/perf-entry-bytes.mjs` 解析构建后的 `web/dist/index.html`，测量 entry JS、modulepreload JS、CSS 的 raw/gzip、合计及最大资源，基线写入 `tests/perf/perf-entry-baseline.json`（当前冻结：entry JS 1,358,991 B raw / 441,452 B gzip；initial JS 1,674,744 B / 543,673 B gzip；CSS 332,907 B / 53,655 B gzip；initial total 2,007,651 B / 597,328 B gzip；最大资源 1,358,991 B / 441,452 B gzip；33 个资源）。`pnpm perf:entry-bytes` 输出当前值，`pnpm perf:entry-bytes:check` 按相对 5% + 绝对 4096 B 容差比较，超限或缺指标退出非零；`tests/unit/entry-bytes.test.ts` 覆盖测量、容差通过与超限/缺键失败、基线字段完整性。该脚本未接入既有 perf 账本/预算门禁（不放松既有门禁）。
- 测试模式用 generation + `WeakRef` 观察旧实体和旧 detail 快照在替换后及 `dispose()` 后回收（`tests/unit/fixtures/clientStoreGc.ts`），并验证实例销毁清空监听、delta 定时器与索引。
- per-entity 快照通道（`web/src/state/clientStoreChannels.ts`）每 store 只缓存最近使用的 512 个未订阅实体，卸载后失去订阅的通道可被 LRU 淘汰，仍在订阅的通道不被淘汰；`createClientStores().dispose()` 清空三张 store 的通道表；`tests/unit/clientStoreConsumers.test.ts` 验证长期卸载/新建不线性累积、活跃通道保留及 dispose 释放。

### 4.4 慢连接、溢出与恢复

`pnpm perf:validate` 连接一个真实 `/ws` 客户端后暂停读取端 socket，通过 `PATCH /api/preferences` 持续广播约 32KB 的帧，采样服务端 `/api/diagnostics/perf` 的 `queues.hub.maxBufferedAmountBytes`，随后恢复读取并等待缓冲归零。脚本断言首帧广播成功、缓冲确实增长、恢复后缓冲归零、socket 仍打开且收到帧（`recovered`）。

当前行为（具体数值见 `tmp/perf-validate.json`）：W4 已为每连接启用 outbound 队列（高水位 1 MiB、硬上限 4 MiB 或 4096 帧，见 `docs/ARCHITECTURE.md` §4）；该脚本的 32KB 负载低于高水位，暂停读取时服务端 `bufferedAmount` 仍随广播增长（实测峰值约 33.8KB），恢复读取后缓冲排空、socket 保持打开并收到帧（`recovered`），验证队列在阈值内不阻塞广播且能排空。`/ws` 与终端网关的入站帧 `maxPayload` 上限均为 64 MiB（按自由文本上限 `CLIENT_TEXT_MAX=10 MiB` 最坏 JSON 转义 6 字节/码元再留 4 MiB 头部余量推导，合法最大文本不会被 1009 误断；自由文本与 `text`/`answers` 等字段共用 `CLIENT_TEXT_MAX + 64 KiB` 预算，ID/path/image URL 等小字段用各自更小上限且不占共享预算，避免大文本+多图片 URL 被误拒），超过时由 `ws` 以 1009 关闭；`client_state.capabilities` 只接受白名单（当前 `resync`）字符串数组且最多 16 项，非法帧整帧丢弃并保持旧客户端断线路径（`parse-client-message.test.ts`、`hub-resync-ws.test.ts` 覆盖）。全量详情 `GET /sessions/:id` 的弱 ETag 在解析前由 `detailEtagFor` 按请求输入、动态快照、父转录文件 stat 与启用时的 subagent 目录文件 stat 计算，命中 `If-None-Match` 直接 304 不进入 worker；200 响应在 worker 中单遍流式序列化（不再先完整序列化一遍算哈希），解析/构造 body 前后各捕获一次 `captureDetailEtagSnapshot`（主转录与 subagent 文件/目录版本），两次一致才用该快照 `detailEtagFromSnapshot` 生成最终 ETag 随 `stream_meta` 回传，不一致最多重试 3 次后抛 `transcript_changed` 交由 API 重试，保证不会出现旧 body+新 ETag；HTTP 重试重新调用 `detailEtagFor` 并以 worker 最终 ETag 写响应头，冲突持续时保持 409，gzip 由 HTTP 层按 `Accept-Encoding` 选择。导出与全量详情流式写出的背压等待共用 `server/src/http/backpressure.ts` 的每响应单 drain 监听并随完成/中止/关闭移除，避免压缩中间件转发 `res.once('drain')` 残留监听触发 `MaxListenersExceededWarning` 或泄漏（`backpressure.test.ts` 用真实 br 压缩流覆盖）。超过硬上限时的断开与两阶段恢复由 `server/src/ws/hub-resync.test.ts` 与 `outbound.test.ts` 覆盖（旧客户端 1013 等价断线、声明 `resync` 能力的新客户端 4003 可重试并通过 `run_resync` 原子恢复），不再由该脚本的慢连接基线表达。

### 4.5 读模型 SQLite 冷启动与磁盘上界

同一脚本让沙箱首次构建并写入 `read-model.sqlite`（首次启动若存在旧 `read-model.json` 会由存储 worker 无损导入并删除），等待 `/api/diagnostics/perf` 的 `readModelStore` 落定、空闲维护将 WAL 截断为 0 且至少一次 truncate checkpoint，再检查库文件与权限；随后停止服务并用保留状态重启同一沙箱，确认从 SQLite 加载的投影版本仍为 11、会话列表非空、存储未回退。

- 断言主库 `meta.read_model_version = 11`（投影版本未变）、`PRAGMA user_version = 2`（SQLite schema v2：`units` 表由 `WITHOUT ROWID` 改为普通 rowid 表，避免大 unit 行落进独占 4KiB overflow page 使 DB 接近翻倍；工作负载实测主库约 6.4MB→3.06MB，状态总磁盘回到 main 水平）、`PRAGMA quick_check = ok`；状态目录 0700，主库及存在的 `-wal` / `-shm` 为 0600；旧 `read-model.json` 在导入后已删除；
- 断言 `readModelStore.mode = "sqlite"`、`available = true`、`loading = false`、`fallback = false`、`journalMode = "wal"`、`walAutocheckpointPages > 0`，且 WAL 经截断 checkpoint 收敛为 0；
- 记录并检查 `readModelStore` 的 DB/WAL/SHM/合计、cache/mmap 字节、排队计数、旧 JSON 字节、费用库 DB/WAL/SHM 字节与 SQLite `cache_size` 对照夜间绝对值预算，并断言 `page_count`/`freelist_count` 可读；
- 重启后断言 `disk.readModelVersion` 等于落盘版本、`readModelStore` 已加载且未回退；结果写入报告 `sqliteV11` 字段；脚本对上述断言失败退出非零。

### 4.6 W3 调度、写入、缓存与终端校验

W3 的行为与预算由以下可执行测试和基准覆盖（文档断言与测试一一对应）：

- **后台 worker 车道**：`server/src/costs/worker-lane.test.ts`（index/cost 独立车道、队列上限拒绝 `ERR_WORKER_QUEUE_FULL`、排队/运行中取消与 worker 重建、同 `sessionId` slot 亲和、index 饱和不阻塞 cost 与交互池、cost 池不可用回退主线程）；原 `worker-pool*.test.ts` 保持通过。
- **app-state 写队列**：`server/src/state/app-state.test.ts`（并发 mutation 单次批写、读不推进版本、锁内 `stillWanted`/匹配判定、外部变更采纳与回声忽略、损坏/部分外部文件保留 store、写失败回滚且无临时文件残留、崩溃残留临时文件忽略、启动损坏回退并在下次写修复、两子进程并发写）。
- **费用 SQLite 查询预算**：`server/src/costs/store/read-budget.test.ts`（writer/reader 页缓存与 mmap PRAGMA、`EXPLAIN QUERY PLAN` 使用 `session_events_at` 覆盖索引且无 `session_events` 全表扫描、summary 的 `limit`/窗口统计）；冷启动、增量与查询基准沿用 `pnpm -C server costs:bench --tier smoke` 及既有 `warm-start`/`incremental`/`corpus` 测试。
- **命令队列与缓存失效**：`server/src/process/command-runner.test.ts`（有界并发/队列、排队与运行中取消计数、超时后复用）；`server/src/http/files-async.test.ts`（异步搜索 runner 与快照/TTL 缓存、失效、异步后缀解析、`rg` 超时回退目录遍历）；`server/src/http/git.test.ts`（status 不陈旧、diff 快照缓存命中与失效、共享 inflight 请求单方断开不影响其他等待者、全部断开才取消子进程）；`server/src/extensions/cache.test.ts`（版本键 miss、条目/字节 LRU 驱逐、超预算不缓存）、`server/src/claude/extension-version.test.ts` 与 `server/src/claude/extensions-provider-cache.test.ts`（Claude settings/插件文件指纹驱动缓存键、外部修改在 TTL 内失效）、`server/src/extensions/projection.test.ts`（版本变更不画旧投影）。
- **终端 ring 与背压**：`server/src/terminal/output-ring.test.ts`（256KB 字节上界、多字节截断不留残缺字符、清空）；`server/src/terminal/outbound-queue.test.ts`（逐帧确认、高/低水位暂停与恢复、硬上限断开、发送错误与关闭释放）；`server/src/terminal/terminal-backpressure.test.ts`（真实 PTY 大输出后 ring 截断与重连回放、慢连接越过硬上限以 1013 断开并恢复 PTY）；原 `manager.test.ts`/`gateway.test.ts` 保持通过。

### 4.7 W4 传输、resync 与 spool 校验

W4 的行为与预算由以下可执行测试和基准覆盖（文档断言与测试一一对应）：

- **协议与共享转移**：`tests/unit/run-resync.test.ts`（base64/sha256 与 Node 一致；多块组装与 commit；重复/乱序/溢出/不完整/校验失败/超限/非法 payload/error 帧/超时状态机；服务端 `RunLiveAccumulator` 与客户端 `runsReducer` 对同一事件流的 items 与待处理问题等价，含无 pending 的 `question_resolved` 跳过与空 `answers` 归一化；`run-resync` reducer 原子替换并保留 local/streaming、goals/contexts、终态与任务 settle）。
- **run spool**：`server/src/agent/run-spool.test.ts`（溢写、软水位压缩、按 `boundarySeq` 重建一致、0700/0600 权限、每 run/全局上限含待写字节、`tool_input`/`tool_result` 按与 `JSON.stringify` 一致的迭代式 JSON UTF-8 字节（含多字节/转义最坏膨胀、任意深嵌套与 Invalid Date 输出 `null`，不做全量 `JSON.stringify` 热路径）估算且单条估算上限 64 MiB（大 payload/大中文触发 `spool_limit` 或全局/每 run 限额）、ENOSPC 写失败、分块流控等待 ack、孤立 spool 启动清理、open-ack 释放快照 hint 后 pending 归零且不双计、`open-ack` 按 seq 释放已落盘待写项且 stale ack 不误释放新项、`writeChunked` 分块与短写、worker 崩溃后重建并从 spool 恢复已有 run 与新 run 溢写、重建失败有界重试后受控终止、退避期间关闭 run 删除 spool 文件、放弃重建清理全部 spool 文件、恢复时清扫无主残留与 `.tmp`、同 runId 复用路径不与旧删除竞态、0 退出按失败处理）；`server/src/agent/run-manager.test.ts`（队列变更后立即 shutdown 仍落盘、重载可见、移除生效）；`server/src/agent/run-manager-spool.test.ts`（超过内存溢写后 resync 与内存累积一致、draft run 在 sessionId 建立前发出的开场用户消息进入 resync、跨 `EVENT_LIMIT` 4000 的超长 run resync 与累积状态一致、per-run 硬上限与写失败走受控终止并广播 `run_resource_limit`、取消/释放/关闭删除 spool、断线无客户端动作保留 spool）。
- **`/ws` outbound 与两阶段恢复**：`server/src/ws/outbound.test.ts`（逐帧确认、高水位同 block delta 保序合并且结构帧断开、字节/帧硬上限、发送错误、onSent 仅在发出后触发、关闭清空）；`server/src/ws/hub-resync.test.ts`（慢连接能力客户端 4003、未声明能力 1013、广播只入队/有界/`viewingOnly` 过滤、高水位合并统计、resync 分块流控与发送 ack、期间广播暂存到 commit/error/cancel 后按序 flush、并发上限 2 返回 `resync_busy`、resync 期间慢连接溢出取消 resync、经 `parseClientMessage` 的原始 JSON 端到端覆盖 start/chunk/commit/error/cancel/busy 与非法帧丢弃）；`server/src/ws/parse-client-message.test.ts`（`run_resync`/`run_resync_cancel` 合法与非法/空/超长字段）；`server/src/ws/hub-resync-ws.test.ts`（真实 WebSocket 连接：溢出 4003 断开后重连经 `run_resync` 恢复已溢写 run 并校验完整 payload）。`hub.test.ts` 保持通过。
- **终端语义核对**：W3 已有 256KB ring + 每连接 outbound 高/低/硬水位实现满足清单 D 口径；`terminal-backpressure.test.ts` 覆盖 ring 截断/重连回放与慢连接越过硬上限以 1013 断开并恢复 PTY，`outbound-queue.test.ts` 覆盖高水位暂停/低水位恢复/硬上限断开/发送错误；不重复实现，口径见 `docs/OPERATIONS.md`「运行态 spool、连接队列与恢复」。
- **基准**：`tmp/perf-w4-evidence/benchmark.json`（4 窗口 × 50 次 `sessions_changed` 与 4000 × 512B block delta 的合并收益）及结论见 §3 W4 段；预算负例与缺键语义由 `tests/unit/perfBudget.test.ts` 的 W4 用例覆盖。
