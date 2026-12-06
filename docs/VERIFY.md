# 验证改动

本文是验证流程的事实源。`verify` skill 负责触发、路由到这里，并补充 agent 的执行纪律；其他 agent 直接按本文执行。

目标不是“跑过命令”，而是拿到能说明**用户会看到什么**的证据。类型检查和单测只证明代码能编译、纯逻辑成立；交互、布局、进程、权限、原生桥必须实际运行。没有证据就写“未验证”，不要用“应该没问题”。

## 通用规则

- 优先用现有入口：`pnpm dev`、`pnpm test:e2e`、各包脚本。不另写 harness。
- 复用已在跑的 dev：Vite 热更新能反映改动就直接验证；只有 dev 没开、改的是 server 或构建配置，或热更新没生效时才启动/重启。
- 不写 Hermit 自己的正式状态（`~/.hermit-ai`）：用 e2e 沙箱或 dev 实例。手动起的 dev 与会话层仍读真实 `~/.claude`，不要手动删除/重命名/fork；`pnpm test:e2e` 的沙箱自带生成语料（`tests/e2e/corpus.ts`、`tests/e2e/codex-corpus.ts`），不读也不写真实 `~/.claude` / `~/.codex`。临时起隔离实例时同时设置 `HERMIT_STATE_DIR` 与 `HERMIT_DATA_DIR`（必要时再设 `HERMIT_CONFIG_FILE`）；只设 `HERMIT_STATE_DIR` 时，若 dev 开着“共用正式环境数据”，配置仍会写进 `~/.hermit-ai`。
- dev 的端口、状态目录和 token 以实例目录下的 `instance.json` 为准（只在实例运行时存在）：在 worktree 里默认是 `<worktree>/tmp/dev-state/instance.json`，主仓库是 `~/.hermit-ai-dev/instance.json`。自定义 Vite 端口由 `HERMIT_WEB_PORT` 声明后会通过 Origin 校验，不需要再设 `HERMIT_ALLOWED_ORIGINS`。
- 证据落盘：截图放 `artifacts/`（已 ignore）；记录命令、退出码、关键响应。
- 先跑受影响包的检查，再做真实运行验证；最后按改动面跑 `pnpm verify` 对应的检查。

## 按改动面

### server / 协议 / 会话解析

1. `pnpm -C server typecheck && pnpm test:server`；跨 `packages/protocol` 时加 `pnpm typecheck`。
2. 起真实服务：`HERMIT_NO_DESKTOP=1 pnpm dev`（或复用已在跑的 dev）。
3. 从 `<状态目录>/instance.json` 取端口和 token 路径，用 `curl` 检查受影响接口：
   `TOKEN=$(cat ~/.hermit-ai-dev/token); curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8788/api/...`
   （worktree 里把 `~/.hermit-ai-dev` 换成 `instance.json` 里的 `stateDir`，端口按 `port` / `webPort`。）
   - `GET /api/health`：pid、buildId、活跃 run/task；
   - 会话：列表、`GET /api/sessions/:id`、`?after=` 增量与重连快照；
   - 权限/设置/设备：按改动面各取一条真实响应。
4. 涉及 run / 权限 / 终端时，在真实会话里走一遍：发消息、权限询问、中断、重连；确认事件顺序与最终状态。
5. 解析器改动：`pnpm -C server view:corpus`（本机真实语料，增量 == 全量），再跑 `pnpm test:server`。

### web / 交互 / 布局 / CSS

1. `pnpm -C web exec tsc --noEmit`；改 CSS 必须 `pnpm build`。
2. 优先跑相关 e2e：`pnpm test:e2e tests/e2e/<spec>.spec.ts`（沙箱自带 server + Vite）。
3. 需要看真实布局/动画/输入法时，复用已在跑的 dev，用浏览器打开 `instance.json` 里的 `webUrl`（`http://127.0.0.1:<webPort>/?token=$(cat <tokenFile>)`）；没跑就先 `HERMIT_NO_DESKTOP=1 pnpm dev --takeover`。
4. 至少走完一条完整用户流程（例如：打开会话 → 滚动/加载更早 → 发送 → 切分支/搜索/设置），断言可见结果，不只断言 DOM 存在。
5. 记录：截图、console error（除资源 404 外应为空）、窄窗口与浅/深色各一张（涉及布局时）。

### desktop / 窗口 / 托盘 / 更新

1. `pnpm -C desktop typecheck`。
2. 复用已在跑的 dev（没有就 `HERMIT_NO_DESKTOP=1 pnpm dev` 起 server + Vite），再 `pnpm desktop:dev` 打开开发壳；实际操作窗口/托盘/通知/角标。关窗口应隐藏，Cmd+Q 应退出。
3. 更新流程：`pnpm desktop:dist:arm64:fast` 后运行打包产物；至少验证检查更新、下载进度、重启入口。
4. 记录：平台、构建方式、实际看到的窗口/托盘状态。

### iOS / Android 原生壳 / 桥

1. 按 `docs/MOBILE-APP.md#8-验证状态` 选择模拟器或真机。
2. `pnpm app:ios:sim` 或 `pnpm app:android`；涉及桥契约时两端都装。
3. 手动走受影响能力：扫码/配对、返回、回前台、文件选择、系统栏、主题。
4. 记录：设备/模拟器型号、系统版本、装的是哪个 scheme（Hermit / HermitDev）。

## 报告格式

- 命令：实际执行的命令与退出码。
- 结果：用户可见行为（截图路径、页面状态、API 响应摘要）。
- 未覆盖：哪些平台/路径没跑，为什么。
- 不贴大段日志；只留失败输出和关键证据。
