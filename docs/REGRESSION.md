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
| 费用页 | `pnpm test:e2e tests/e2e/smoke.spec.ts`；`pnpm -C server test`（`costs/*.test.ts`） | 打开 `/costs` 切换时段；Claude 与 Codex 会话都计入，分叉只计一次，切换来源筛选不报错。 |
| 扩展页 | `pnpm test:e2e tests/e2e/features.spec.ts`；`pnpm -C server test`（`claude/extensions.test.ts`、`codex/extensions.test.ts`） | 打开 `/extensions`；切换运行时后条目随之变化，只读运行时没有写操作入口。 |
| 设置页 | `pnpm test:e2e tests/e2e/smoke.spec.ts tests/e2e/settings-robustness.spec.ts` | 打开 `/settings`，切一次外观与语言再切回；页面不报错，配置写回后刷新仍在。 |
| 日志接口 | `pnpm -C server test`（`http/diagnostics-logs.test.ts`）；`curl -H "Authorization: Bearer $(cat ~/.hermit-ai-dev/token)" 'http://127.0.0.1:8788/api/diagnostics/logs?limit=5'` | 响应含 `entries` 与 `limit`，行上带 `runId` / `sessionId` / `backend`；不带令牌返回 401。 |
| 后台任务面板 | `pnpm -C server test`（`codex/driver/tasks.test.ts`、`http/tasks-route.test.ts`、`http/stale-tasks.test.ts`）；`pnpm test:e2e tests/e2e/third-version.spec.ts` | 打开会话辅助侧栏 → 任务；外部 Codex 会话重启后显示上次清册，运行中可停止，无法确认时标注可能已结束。 |
| 计划交接卡 | `pnpm test:e2e tests/e2e/capabilities.spec.ts`；`pnpm test:unit`（`plan-handoff`） | Codex 会话进入计划模式，且该回合产出了计划快照后出现「计划待实施」；纯文本回合不出现。Claude 只显示自己的审批卡，直接调 `POST /api/sessions/:id/plan-approval` 返回 `session_backend_unsupported`。 |

## 能力位收窄

- 未声明的入口不在 UI 出现，绕过 UI 的请求在服务端被拒绝：`compact` → `compact_unsupported`，`fork` / `rename` / `delete` / 计划交接 → `session_backend_unsupported`。
- 两个已发布运行时都声明 `compact` 与 `fork`，所以这两项的「未声明后端」路径由 server 边界用例覆盖（`agent/run-manager.test.ts`、`claude/session-actions.test.ts`）；计划交接的负路径由 `capabilities.spec.ts` 在真实接口上覆盖。
- 声明与实现的对应关系由 `server/src/agent/feature-contract.test.ts` 守护；改能力位时先改 `packages/protocol/src/index.ts` 与 `server/src/agent/feature-contract.ts`，再同步两个后端的声明。
