# 多 harness 回归清单

改动运行时注册、会话后端绑定、能力位、读侧投影、费用、后台任务或计划交接时，逐项跑本清单。e2e 默认自带隔离沙箱（见 [DEVELOPMENT.md](DEVELOPMENT.md#3-测试)），不读写真实的 `~/.claude` / `~/.codex`；手工操作在 dev 实例上做：

```bash
HERMIT_NO_DESKTOP=1 pnpm dev --takeover
open "http://127.0.0.1:5173/?token=$(cat ~/.hermit-ai-dev/token)"
```

全量门禁是 `pnpm verify`；e2e 不在其中，需要单独跑。单条 e2e 用 `pnpm test:e2e tests/e2e/<spec>.spec.ts`；单条 server 用例用 `pnpm -C server exec tsx --experimental-test-module-mocks --test src/<path>.test.ts`。

## 清单

| 项 | 自动验证 | 手工确认 |
| --- | --- | --- |
| Claude 会话主路径 | `pnpm test:e2e tests/e2e/fourth-version.spec.ts tests/e2e/smoke.spec.ts` | 打开任一 Claude 会话发一轮；运行结束后回答只出现一次，刷新后仍在，压缩边界只出现一次。 |
| 权限卡 | `pnpm test:e2e tests/e2e/fourth-version.spec.ts`；`pnpm -C server test`（`agent/run-manager.test.ts`、`claude/session-mode.test.ts`） | 把会话切到「手动」，让模型执行一条需要确认的命令；确认权限卡出现，放行和拒绝都生效，切换会话后模式不串。 |
| 提问卡 | `pnpm test:e2e tests/e2e/codex.spec.ts`；`pnpm test:unit`（`question-flow`、`question-reply`、`open-question`）；`pnpm -C server test`（`claude/question-answers.test.ts`、`codex/driver/runner.test.ts`） | 让 Claude 用 AskUserQuestion 提一个问题并回答；历史里问题与答案可见。Codex 外部会话的提问只显示问题，不出现「和助手讨论」。 |
| 费用页 | `pnpm test:e2e tests/e2e/costs-view.spec.ts tests/e2e/smoke.spec.ts`；`pnpm test:unit`（`costsRead`）；`pnpm -C server test`（`costs/*.test.ts`） | 打开 `/costs` 切换时段；Claude 与 Codex 会话都计入，分叉只计一次，切换来源筛选不报错；切时段先见骨架不串上一时段数字，刷新失败保留旧数据并给重试。 |
| 扩展页 | `pnpm test:e2e tests/e2e/features.spec.ts`；`pnpm -C server test`（`claude/extensions.test.ts`、`codex/extensions.test.ts`） | 打开 `/extensions`；切换运行时后条目随之变化，只读运行时没有写操作入口。 |
| 设置页 | `pnpm test:e2e tests/e2e/smoke.spec.ts tests/e2e/settings-robustness.spec.ts` | 打开 `/settings`，切一次外观与语言再切回；页面不报错，配置写回后刷新仍在。 |
| 日志接口 | `pnpm -C server test`（`http/diagnostics-logs.test.ts`）；`curl -H "Authorization: Bearer $(cat ~/.hermit-ai-dev/token)" 'http://127.0.0.1:8788/api/diagnostics/logs?limit=5'` | 响应含 `entries` 与 `limit`，行上带 `runId` / `sessionId` / `backend`；不带令牌返回 401。 |
| 后台任务面板 | `pnpm -C server test`（`codex/driver/tasks.test.ts`、`http/tasks-route.test.ts`、`http/stale-tasks.test.ts`）；`pnpm test:e2e tests/e2e/third-version.spec.ts` | 打开会话辅助侧栏 → 任务；外部 Codex 会话重启后显示上次清册，运行中可停止，无法确认时标注可能已结束。 |
| 计划交接卡 | `pnpm test:e2e tests/e2e/capabilities.spec.ts`；`pnpm test:unit`（`plan-handoff`） | Codex 会话进入计划模式，且该回合产出了计划快照后出现「计划待实施」；纯文本回合不出现。Claude 只显示自己的审批卡，直接调 `POST /api/sessions/:id/plan-approval` 返回 `session_backend_unsupported`。 |
| 目标循环 | `pnpm -C server test`（`codex/driver/runner.test.ts`、`codex/driver/runner.goal-loop.test.ts`、`codex/rollout/rollout.test.ts`、`agent/registry.test.ts`） | Codex 会话发 `/goal <条件>`：条件立即作为用户气泡出现（刷新/重连由 run 快照重放，目标停止后随 run 消失），目标条出现，会话列表出现以该条件为标题的会话（无用户消息也可见），运行时自动续跑多个回合而 run 不结束，插话直接生效；间隙停止保留进程与后台终端，目标转为 paused；`/goal resume` 不出现在会话里，也不改标题；`/goal clear` 或暂停后运行结束，重建会话时目标仍能读回；目标完成后在完成回合内显示「目标已达成」，刷新后仍在；暂停后刷新，目标条仍显示「已暂停的目标」，继续不会打断正在进行的普通回合；受阻、使用受限、预算受限目标条分别显示「目标已停滞」「目标使用受限」「目标受限」与警示图标（`role=img` + aria-label），预算受限有 `used / budget` 进度（如 `30.3万 / 25万`）且不显示继续，暂停/受阻/使用受限仍显示继续；受限与受阻不占循环，不把输入提升为立即送入；`/goal resume` 对 `budgetLimited` / `usageLimited` / `blocked` / 其它非 active 分别返回 `goal_budget_limited` / `goal_usage_limited` / `goal_blocked` / `goal_resume_refused` 并保留真实状态；编辑 `budgetLimited` 不发送 `tokenBudget`、仍显示「目标受限」并保留预算；手机 390px 下标题、条件、token 进度与操作可见，只隐藏运行时长，无横向溢出。真实 Codex 不提供受阻/受限原因文案，仅以标题 + 进度验证；原因的单行截断、桌面悬停、触屏点按展开、点外部或 Escape 关闭用带 `reason` 的 mock/构造 `GoalState` 回归，不列为真实 Codex 会话预期；空 `/goal` 返回明确错误而不是发给模型，带图片或会话引用的 `/goal` 在发送边界被拒绝；目标运行中切换模型、推理档或权限，下一个自动回合使用新值；清除或暂停时若运行时回合仍在跑，run 等该回合完成再结束，不提前释放槽位。Claude 的 `/goal` 仍按对话内命令执行。 |
| 消息级分叉 | `pnpm test:e2e tests/e2e/fork.spec.ts`；`pnpm -C server test`（`claude/session-actions.test.ts`、`agent/registry.test.ts`） | 从某条 AI 回复处分叉：Claude 用条目的 chain uuid、Codex 用条目所在回合 id 作为切点；新会话标题带 `[Fork]`，打开后保留切点之前的对话，切点之后的回复不再出现。 |
| 侧栏分区与置顶 | `pnpm -C server test`（`sidebar-commands.test.ts`、`http/sidebar-commands-route.test.ts`）；`pnpm test:unit`（`session-menu-groups.test.ts`、`sidebarOptimistic.test.ts`、`optimisticSessionMutations.test.ts`）；`pnpm test:e2e tests/e2e/sidebar-section-menu.spec.ts tests/e2e/optimistic-feedback.spec.ts tests/e2e/sidebar-motion.spec.ts` | 会话菜单分开「移至项目」「移至分区」；没有分区时「移至分区」仍显示「新建分区…」，输入名称后会话直接进入新分区；当前分区带勾，可移出回原项目或移到其他分区（单个分区也可移出）；未入分区时列出全部分区且没有移除项；置顶与分区归属独立，置顶后菜单仍标出当前分区、取消置顶回到该分区，移入/移出分区不改置顶状态。 |
| 跨项目移动 | `pnpm -C server test`（`claude/session-actions.test.ts`、`claude/session-relocation.test.ts`、`http/session-relocate.test.ts`、`read-model/relocate-refresh.test.ts`、`agent/run-manager.test.ts`、`costs/*.test.ts`、`state/app-state.test.ts`）；`pnpm test:unit`（`optimisticSessionMutations.test.ts`）；`pnpm test:e2e tests/e2e/session-relocate.spec.ts` | Claude 会话「移至项目」列出其他侧栏项目（不列当前项目与缺失目录），请求中会话立即显示在目标项目，确认信任后移入目标并展开定位，失败回滚原项目，最后提问时间不变，费用与搜索归到新项目，移动期间拒绝新运行；Codex 会话菜单没有「移至项目」但仍显示「移至分区」，接口返回 `session_backend_unsupported`。 |

## 能力位收窄

- 未声明的入口不在 UI 出现，绕过 UI 的请求在服务端被拒绝：`compact` → `compact_unsupported`，`fork` / `rename` / `delete` / `relocate` / 计划交接 → `session_backend_unsupported`。
- 两个已发布运行时都声明 `compact` 与 `fork`，所以这两项的「未声明后端」路径由 server 边界用例覆盖（`agent/run-manager.test.ts`、`claude/session-actions.test.ts`）；计划交接的负路径由 `capabilities.spec.ts` 在真实接口上覆盖。
- 声明与实现的对应关系由 `server/src/agent/feature-contract.test.ts` 守护；改能力位时先改 `packages/protocol/src/index.ts` 与 `server/src/agent/feature-contract.ts`，再同步两个后端的声明。
