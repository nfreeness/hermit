# 开发流程分档与托管/自托管 CI 分工

Status: accepted (2026-12-27)
这不是现状依据；当前行为见 [DEVELOPMENT.md §3](../DEVELOPMENT.md#合并与验证分档) 与 [REVIEW.md](../REVIEW.md)。

## 问题

此前每个改动都串行走方案、方案独立审查、实现、独立验证、代码独立审查，`pnpm merge:local` 还固定跑性能门禁与分片全量 e2e。结果是一个局部修复常拖到数小时：主会话空等后台会话，验证又反复跑性能门禁，合并被 flake 挡住后继续修门禁。单台 Mac、单个 GitHub 账号下，自托管 perf-gate 被 PR 触发后会与本机任务和下一个 PR 抢同一台机器；共享托管 macOS runner 又曾排队或取消。另一方面，流程没有说清文档何时必须更新、哪些规则该变成脚本或测试、同类问题的多个表现该由谁统一处理，导致修得越多、方案越分叉。

## 决定

- 流程按风险分三档：快车道（单包局部修复，默认）单会话直接改、补最低层回归测试、跑受影响检查与真实运行证据，`merge:local` 合并本地 main；标准档（功能/跨文件）同一会话写 5–15 行方案，走托管 CI（`merge:ci`，只合并本地 main）；高风险档（协议、服务端运行/会话/权限、解析、写路径、持久化、原生桥、跨模块不变量、验证基础设施）才做一次独立方案审查与一次独立代码审查，修复后只复审阻塞项与回归。主控模式不再作为默认流程。
- 验证分工：本地只承担受影响检查与用户可见证据；托管 CI（GitHub Ubuntu + Namespace macOS）承担 verify + e2e；自托管 Mac 只跑定时/手动重型门禁（每日 `perf-gate`、`perf-desktop`，每月 8h `soak`）。PR、普通合并 dispatch、`merge:ci` 与 `merge:main` 不触发自托管任务。
- `ci.yml` 的 `perf-gate` 去掉 PR 与普通 dispatch 触发，增加显式 `perf` 输入；`perf-desktop.yml` 去掉 PR 标签触发。性能回归的阻断点是每日 nightly `perf-gate`/`perf-desktop` 与发版前检查，nightly 红灯先修再发版。
- `merge:local` 本地门禁去掉性能与 e2e，保留格式、文档、CSS、deadcode、类型、单测、受影响 server 测试、web 构建、i18n 与发布剥离检查；`merge:ci` 推任务分支跑托管 CI，绿后只 ff 合并本地 main；`merge:main` 保留推 main 的远端模式。
- 文档只同步受影响的契约（行为、不变量、状态机、权限、日志事件、性能预算、操作步骤）；测试按最低失败层补回归；能机检的规则进脚本/CI；共享层同一时间只保留一个负责会话。
- 取代 [2026-12-18 性能门禁决定](2026-12-18-perf-regression-gates.md) 中 PR 触发性能门禁的接线部分；预算、冻结基线、三档与 soak 规则仍有效。

## 考虑过的方案

- **继续每次重流程**：验证了简单修复不会因流程变慢，反而让验证本身成为主要耗时；默认把速度寄托在用户口头特赦，不能成为常态。
- **把所有检查都推到本地**：只有一台 Mac，并发 worktree、Playwright 与桌面壳会互相抢 CPU，性能与 e2e 观测互相污染；托管 CI 更适合确定性检查。
- **把性能/桌面门禁留在 PR 上**：固定硬件 runner 能保证采样环境，但排队会阻塞合并；PR 只应阻断确定性与功能回归，性能回退由高频 nightly 与发版前检查兜底。
- **所有档位都取消独立审查**：高风险改动缺少独立视角，协议、写路径与验证基础设施一旦破坏很难由测试兜住；保留少量高风险审查。
- **让 `merge:local` 继续跑 e2e 与 perf，只改为异步**：本地仍会被重任务占住，且下一次提交要等结果；把重型验证明确交给托管 CI 与定时任务更清晰。

## 代价

- 快车道与标准档不默认独立代码审查，依赖实现会话的回归测试、真实运行证据与托管 CI；nightly 性能/桌面回退可能到次日或发版前才暴露，必须及时处理 nightly 红灯。
- 标准档合并需要等待托管 CI；本地快车道依赖实现会话自觉跑受影响检查，不能把 `merge:local` 当成完整验证。
- nightly 与发版前检查仍不可省略；单机资源仍需要避免多个本地重任务并行。

## 验证

- `tests/unit/ciScope.test.ts` 与 `tests/unit/localGateSteps.test.ts` 覆盖去掉 `run_perf`、本地快检不跑性能/e2e；`tests/unit/ciWorkflow.test.ts` 覆盖 `perf-gate` 仅定时/显式 perf 触发与 `perf-desktop` 去掉 PR 触发；`tests/unit/workflowGate.test.ts` 覆盖 Stop 提醒改为 nightly 口径。
- 文档口径与链接由 `pnpm check:docs`、`pnpm check` 校验；CI 触发条件由 `ciWorkflow.test.ts` 实际读取 workflow 文件校验。
