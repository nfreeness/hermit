# 性能回退用冻结基线 + 多层门禁长期防守

Status: accepted (2026-12-18)
这不是现状依据；当前行为见 [PERF.md](../PERF.md) 与 [DEVELOPMENT.md §3](../DEVELOPMENT.md#3-测试)。
2026-12-27 更新：PR 性能门禁已改为夜间/手动触发，见 [开发流程分档与 CI 分工](2026-12-27-dev-flow-tiers-and-ci-allocation.md)；预算、冻结基线、三档与 soak 规则仍有效。

## 问题

内存与性能优化靠一次性 A/B 实测证明，后续改动没有自动门禁：前端虚拟化、worker 池、导出缓存、SQLite 读模型和队列上限都可能被后续提交悄悄改回退。手工基准受机器负载、缓存冷热、Node/Chromium 版本和采样次数影响，单轮对比既容易误报也会漏报；`pnpm verify` 太重不可能塞进所有性能采样，而 PR 若失败自动重试变绿又可能吞掉偶发回退。

## 决定

- 预算唯一事实源是 `tests/perf/perf-budgets.json`，冻结基线保存在 `tests/perf/perf-baseline-*.json`，通过 `scripts/perf-freeze-baseline.mjs` 从带 commit、干净工作区、固定 Node 与协议的报告生成，记录 sha256/provenance；缺基线、哈希不符、commit/环境不匹配或零基线 fail-closed 失败，不手改数字。
- 三层预算：CI 相对冻结基线（`actual <= baseline × factor`，捕获同机回退）；nightly 绝对上限（防止整体内存/磁盘/缓存/队列无界增长）；soak 8h 绝对上限 + 每小时漂移上限（稳态泄漏）。
- 统计协议固定：workload/export 默认 5 个 trial，每个 trial 启动全新隔离 server 且都完整跑完延迟、读模型落定、空闲回收与磁盘；计时取最小值，RSS/磁盘取中位数，吞吐取最大值，超时/重启取最大值（任一异常即失败）。渲染 10 样本/1s、账本 10 样本/1s + 预热与静默窗口、soak 8h 写入预算 `protocol`。
- 冻结环境固定为 `.node-version` 的 Node `24.24.0`、Playwright Chromium、固定视口与语料；`scripts/perf-node-version.mjs` 在门禁启动前校验当前 Node 同时匹配 `.node-version` 和 `perf-budgets.json` 的 `environment.node`，不匹配直接退出，不采样也不污染基线。
- CI 接线：PR 的 `e2e`（必需检查）只跑功能 e2e；全部性能采样门禁（渲染器/账本/workload/export/mobile/multi-window 与 nightly soak 冒烟）放在 `ci.yml` 的 `perf-gate` 作业，跑在固定硬件的自托管 macOS runner 上：同仓库 PR 与分支 `workflow_dispatch`（`run_perf` 为真）用 CI 档、每日定时用 nightly 档，fork PR 不触发；每日 `main-full` 在 GitHub 托管 runner 只跑功能全量与静态检查；桌面真实壳门禁在独立 `perf-desktop.yml`，每日、手动或同一仓库 PR 打 `perf:desktop` 标签时运行；每月 1 号自动跑 8h soak；发版前确认最近一次月度 soak 与 desktop-gate 通过。
- 本地与 agent：`pnpm perf:gate` 聚合与 CI 同档的门禁，`scripts/verify-gate.mjs` 在改了 `web/`、`server/`、协议或桌面壳且未见成功 `perf:*` 命令时提醒（不阻断），PR 模板要求勾选；`pnpm verify` 只保留发布构建剥离观察器的轻量检查。
- 维护流程：每月 nightly 全绿后在干净 `main` 上重采四份报告并重新冻结，人工审 diff；升级 Node/Electron 时同一个改动更新 `.node-version`、重冻全部基线并跑全套 `perf:gate` 与桌面门禁；nightly 变红时先修回退，不靠重冻基线绕过。

## 考虑过的方案

- **每次 PR 现场和 main 交替 A/B**：最贴近真实差异，但需要双份构建/服务端、耗时长且噪声大，不适合作为强制门禁；保留为一次性验证手段，日常用冻结基线 + 多 trial。
- **只设绝对上限**：实现简单，但无法发现同一硬件上“从 20ms 退化到 60ms”这类相对回退；只用绝对值会漏掉大部分性能退化。
- **只设相对基线**：基线本身可能已经偏高或偏低，且无法约束缓存/队列/磁盘无限增长；absolute 档负责硬上界。
- **workload 失败自动重试一次**：能吸收主机瞬时抖动，但重试通过会让 PR 变绿，偶发/概率性回退可能被漏掉；改为失败即红，人工确认噪声后重跑。
- **性能门禁继续跑在共享 GitHub 托管 runner 上并校准阈值**：共享机器噪声要求把延迟/内存阈值大幅放宽，会削弱对真实回退的敏感度；按硬件固定 runner 分层，功能与确定性检查留在托管 runner，整套性能采样门禁迁到自托管固定硬件 runner。
- **允许手工修改 `perf-budgets.json`**：改阈值比修回退省事，容易把门禁改绿；冻结脚本 + 哈希/来源校验迫使基线更新有审计记录。
- **在 `pnpm verify` 里跑性能门禁**：会让每次本地验证增加数分钟到数十分钟且需要干净提交与固定 Node；保留为独立命令，由 CI 强制。

## 代价

- CI 时间增加：PR 的 `perf-gate` 在涉及运行时改动时跑性能构建与五组性能门禁（渲染器/账本/workload/export/mobile/multi-window）；workload 5 个 trial 全部做落定/空闲/磁盘阶段，比只跑最后一个 trial 更慢，换来 RSS/磁盘多次采样。
- 固定 Node 与机器环境意味着 Node 26 等兼容版本不跑性能门禁；升级 Node/Electron 必须同步重冻基线，维护成本落在升级改动里。
- 冻结基线可能随 main 演进逐渐偏离当前最优值，需要月度人工复核；固定硬件 runner 降低但未消除噪声误报，失败后仍需人工看报告判断；fork PR 不跑 workload 门禁，由合并后夜间检查兜底。
- 桌面真实壳门禁与 8h soak 依赖自托管 macOS GUI runner，PR 默认不跑桌面壳，只对打了 `perf:desktop` 标签的同仓库分支运行；fork PR 不触发，避免不可信代码占用自托管 runner。
- 月度 soak 与 nightly 在 GitHub 托管 runner 之外运行，运行状态需要人看通知；超过一个月没跑时发版检查要求补跑。

## 验证

- `tests/unit/perfBudget.test.ts` 覆盖三档预算、缺键/缺基线/超限/相对下限负例与 workload 5-trial 聚合口径；`perfFreezeBaseline.test.ts` 覆盖冻结协议/哈希/来源校验与部分重冻保留环境字段；`perfNodeVersion.test.ts` 覆盖 Node 版本不一致 fail-closed。
- `tests/unit/workflowGate.test.ts` 覆盖 Stop 门禁与 `perf:gate` 提醒；`perf:workload`/`perf:ledger`/`perf:renderer`/`perf:mobile`/`perf:multi-window` 在本地和 CI 上分别验证相对与绝对预算。
- 真实环境交替 A/B（main vs 优化分支）确认前端收益、导出逐字节一致、冷槽/空闲后请求、取消路径和 ETag 竞态；`perf:workload --check --mode ci` 在本地连续 5 次和高负载下通过。
