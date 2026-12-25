# 请求主线程交互隔离与回填门禁

Status: accepted (2026-12-26)
这不是现状依据；当前行为见 [ARCHITECTURE.md](../ARCHITECTURE.md)、[PERF.md](../PERF.md)、[COSTS.md](../COSTS.md) 与 [VERIFY.md](../VERIFY.md)。

## 问题

大规模语料启动或 schema/parser 升级触发全文回填时，请求主线程上的同步 `fs` / SQLite / 子进程调用会和回填 worker 争用事件循环：列表、详情、pin、费用摘要与 WS 广播出现秒级延迟，打开会停在等待态。单个模块去掉显式 `readFileSync` 不够：`canonicalPath`、`transcriptFileVersion`、`hasCurrentTail`、`reloadPricingIfChanged` 等 helper 会把同步 sink 藏在调用链深处；按需页面与短缓存（扩展、设置、会话注册表、后台任务、能力清单、system prompts）又保留了首次探测的同步读取。既有 `perf:workload` 只测稳态路径与冷详情，没有覆盖「全量回填进行中的交互延迟」。

## 决定

- **热路径异步化，按需/写/启动路径保留同步**：HTTP 中间件、鉴权/设备、文件与目录策略、附件、导出/fork 校验、父会话恢复时间扫描、详情 ETag/回合用时、日志与审计写入全部改为异步读取、内存快照或有界异步队列；费用摘要查询在 `cost` 车道 worker 内以只读连接执行，主线程只读版本化 LRU 缓存与旧快照/骨架；外部 `pricing.json` 由非持久 watcher 后台重载。启动阶段预热 config token、telemetry、app state、task inventory、费用目录与能力缓存，之后请求只读内存；`session-registry`/`background-jobs` 仅保留 400ms 短缓存 miss 扫描，`system-prompts`/扩展/设置按需探测保留同步并单列归属。
- **同步调用守卫**：`server/src/interactivity-boundary.test.ts` 在 `pnpm test:server` / `pnpm verify` 中运行。它（1）统计生产源码（排除测试/bench）全部直接同步 fs/SQLite/子进程 sink，与 reviewed allowlist 精确比对，新增文件/调用点或空原因、缺归属直接失败；（2）从 axios 路由、WS 与广播入口构建静态调用图（含同步数组回调和 Promise executor），在 reviewed 的 `BOUNDARY` 缓存 helper 处截断，要求热点入口零可达同步 sink；（3）断言费用主线程无 `DatabaseSync`/`openReader`/store 读取导入，且全仓无主线程 `parseFile` 回退。守卫只维护两项清单：allowlist 是当前行为事实，`BOUNDARY` 是允许从请求图截断的缓存边界，各自带原因与归属，不从受评测的分支自身读取规则文本。
- **allowlist 边界（按原因与归属）**：
  - worker 内同步 fs/SQLite：解析器、读模型存储/持久化、费用索引器与 SQLite、交互/行/检查点/文件元数据读取、Codex rollout 解析与 discovery（归属：worker 模块，不迁主线程）。
  - 启动、锁、写路径与一次性清理：配置读写/锁/恢复、日志生命周期、实例锁、app-state/task-inventory 写与清理、子进程与进程树、spool 启动清理、费用目录/旧缓存清理、`pricing.json` 写与启动加载（归属：启动/写路径维护者，后续只单独评估异步锁与 watcher 读取）。
  - 按需页面与短缓存：extensions、settings/settings-probe、session-registry、background-jobs、plugins、capabilities、system-prompts、usage probe、icons（归属：按需页面/缓存后续异步化，保留现有缓存语义）。
  - 保留的同步 helper：`fsutil`/路径 helper、附件同步写入、导出同步校验、`worktree-root`/`subagents`/`detail-etag` 同步入口、`read-model` 同步项目列表回退、`agent/session-control` 的 `guardSync`、`terminal/gateway` 的 `terminalCwd`（归属：对应模块 helper 或命令式状态检查，不扩面重构）。
  - 诊断与观察：`observability/perf`、日志读取、诊断导出（归属：诊断/观察模块）；`transcript/detail-clock` 每 1024 order 提交极小同步行（归属：观察事件循环预算后决定是否改预取/worker）。
  - `BOUNDARY` 截断项：config 首次加载/token 缓存、capabilities/system-prompts 首次探测、telemetry 首次加载、session-registry/background-jobs 400ms 短缓存、费用价格首次预热/保存/watcher、读模型布局首次构建（归属：各缓存后续异步化，保留失效/写路径语义）。
- **交互延迟门禁**：`scripts/perf-interactivity.mjs` 生成 800 会话/40 项目/1–5 MiB 文本语料加一个 12 MiB 超大文件的隔离沙箱，先完成投影与费用预热；每个 trial 篡改读模型 SQLite（`parser_version=0`、清尾投影表）并重启，让全量回填与并发交互探测重叠。100ms 有界轮次里并发调用 health、列表、有界 tail、费用摘要冷/热、changes 与 pin，并保持 WS 连接；诊断轮询采集事件循环延迟与 index/cost/tail 车道占用。所有指标取各 trial 最大值，写入 `tests/perf/perf-budgets.json` 的 `interactivity.absolute`（三档均 absolute，不进入 `ci.relative`）。
- **先观察再强制**：CI/nightly 与 `perf:gate` 先以 `--observe` 运行（冻结场景、报告结构、缺失指标、采集异常仍失败；仅绝对阈值超出不阻断并写入报告）；观察稳定后改为 `--check` 强制，阈值/规则来自受信任基线，不能从被评判的分支读取预算规则。CI 新步骤在 `perf-gate` 作业运行，报告纳入 `perf-observe` artifact。

## 考虑过的方案

- **只按模块做一次性审计/异步化**：同步调用会从 helper、回调或新增路由绕回主线程，没有回归守卫就无法长期保持；用静态调用图 + allowlist 精确比对把边界变成可机检约束。
- **在请求路径禁用所有同步 fs/SQLite**：会破坏启动恢复、写路径原子锁、按需页与惰性缓存语义，也扩大与交互目标无关的改造；保留这些路径并写明原因/归属，只冻结热入口可达性。
- **把 `perf:interactivity` 直接以 `--check` 开闸**：本地首次实测（800 会话/3 trials）约 77s，但固定 runner 与新场景尚未观察，阈值过紧会把噪声当回归；先 `--observe` 积累报告，再冻结/收紧为强制。
- **在 `perf:workload` 上追加回填阶段**：workload 的 5-trial 稳态协议和冻结基线已服务多组门禁，混入大面积回填会改变既有口径并拉长所有路径；独立协议/独立预算段更清晰，也避免放宽既有 workload 基线。
- **用稀疏/小语料做交互门禁**：小语料回填太快，无法把请求压到回填窗口内；需要密集文本的大文件量，同时避免把数值型 usage 行塞满费用账本（初稿 800 会话小行导致账本与 WAL 膨胀、耗时不可接受），因此复用 dense 文本 fixture 并只保留一个超大文件。

## 代价

- 门禁在固定 runner 上增加一轮 3-trial 大语料（本机约 77–90s；语料与读模型沙箱峰值约 2.5 GiB，结束时清理，`timeout-minutes: 30` 有余量），nightly 另跑一次；CI 首次以观察级运行，后续转强制需要人工确认报告无噪声。
- 守卫要求新增同步调用时显式更新 allowlist 与归属；worker 内与启动/写路径代码不能随意被主线程热入口引用，必要时必须经过 reviewed 缓存边界。
- 保留的按需页面/短缓存与同步 helper 仍有首次 miss 的主线程同步延迟（例如扩展/设置探测与 `guardSync`）；它们是已知遗留，后续按归属单独异步化，不在本裁决内扩面。
- 稳态 `degraded: true` 可能由 dense 大文本触发读模型 `unitsTruncated` 合法降级，报告会保留该状态但不视为门禁失败；真实语料的搜索截断语义不变。

## 验证

- 守卫：`pnpm -C server exec tsx --test src/interactivity-boundary.test.ts` 与 `pnpm test:server`，覆盖 allowlist 精确比对、热点入口零泄漏、费用主线程无 SQLite/parseFile、边界项存在性。
- 门禁：`pnpm perf:interactivity --mode ci --observe --out tmp/perf-interactivity-observe.json`（脏工作区用 `--allow-dirty`）、提交后干净树 `--check --mode ci`；`pnpm perf:workload --check --mode ci` 不回归；`tests/unit/perfBudget.test.ts` 覆盖 interactivity 三档 absolute、超限/缺指标/缩水协议/脏 provenance 负例与 max 聚合。
- 端到端：全量 `pnpm test:e2e` 覆盖鉴权/登录、会话打开/详情、附件/文件、导出、WS resync 与连接恢复；`pnpm verify` 覆盖格式、文档、单测、server 测试、构建与观察器剥离。
