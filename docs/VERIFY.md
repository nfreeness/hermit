# 验证改动

本文是验证流程的事实源。`verify` skill 负责触发、路由到这里，并补充 agent 的执行纪律；其他 agent 直接按本文执行。

目标不是“跑过命令”，而是拿到能说明**用户会看到什么**的证据。类型检查和单测只证明代码能编译、纯逻辑成立；交互、布局、进程、权限、原生桥必须实际运行。没有证据就写“未验证”，不要用“应该没问题”。

## 验证分配

分档、各档验证分工与合并门禁见 [`DEVELOPMENT.md`](DEVELOPMENT.md#合并与验证分档)。

## 通用规则

- 优先用现有入口：`pnpm dev`、`pnpm test:e2e`、各包脚本。不另写 harness。
- 验证以实际运行输出为准；失败先复现确认根因，不能以「既有 / 不是本次引入 / 隔离重跑通过」结案，要写明依据与归属。子代理或会话自述不算验证。
- 复用已在跑的 dev：Vite 热更新能反映改动就直接验证；只有 dev 没开、改的是 server 或构建配置，或热更新没生效时才启动/重启。
- 不写 Hermit 自己的正式状态（`~/.hermit-ai`）：用 e2e 沙箱或 dev 实例。手动起的 dev 与会话层仍读真实 `~/.claude`，不要手动删除/重命名/fork；`pnpm test:e2e` 的沙箱自带生成语料（`tests/e2e/corpus.ts`、`tests/e2e/codex-corpus.ts`），不读也不写真实 `~/.claude` / `~/.codex`。临时起隔离实例时同时设置 `HERMIT_STATE_DIR` 与 `HERMIT_DATA_DIR`（必要时再设 `HERMIT_CONFIG_FILE`）；dev 的数据目录默认就在自己的状态目录里，不会写进 `~/.hermit-ai`。
- dev 的端口、状态目录和 token 以实例目录下的 `instance.json` 为准（只在实例运行时存在）：在 worktree 里默认是 `<worktree>/tmp/dev-state/instance.json`，主仓库是 `~/.hermit-ai-dev/instance.json`。自定义 Vite 端口由 `HERMIT_WEB_PORT` 声明后会通过 Origin 校验，不需要再设 `HERMIT_ALLOWED_ORIGINS`。
- 证据落盘：截图放 `artifacts/`（已 ignore）；记录命令、退出码、关键响应。
- 先跑受影响包的检查，再做真实运行验证；最后按改动面跑 `pnpm verify` 对应的检查。
- 语义 / 运行时改动用真实 Claude 和 Codex 会话分别验证；只跑单测、类型检查或解析器语料不算完成。
- 验证范围以本次任务的验收为准：核心用户流程和受影响面必须有实际运行证据；边角组合、历史平台、性能预算或 soak 不在本次验收时，在报告「未覆盖」写明原因与后续归属即可，不因此扩大改动。
- 除耗时 8 小时的 soak 外，范围与验收内的项不因耗时跳过验证；没跑的项在报告「未覆盖」中写明原因。重型性能、桌面壳或 soak 验证不在本次验收范围时，写明留给 nightly/发版前复核。
- 提交/合并前跑受影响检查；跨包、高风险或无法缩小范围时跑 `pnpm verify`（含 `pnpm check`、`pnpm check:docs`、`pnpm check:css`、`pnpm deadcode`）。格式、lint error、新增死代码与未引用 CSS 必须清零。`pnpm check` 的历史 warning 不批量清，但改动或触碰的文件不新增 warning；能安全自动修的用 `pnpm exec biome check --write <files>`，其余手动处理或按行 `biome-ignore` 并写原因。

## 真实模型回合

- 真实模型回合（发送、继续、激活暂停目标、触发唤醒等会实际调用模型的路径）消耗账号额度；任务书一次列全本任务必须真实跑的路径和回合次数上限，能由隔离 rollout、回放、app-server 探针或纯 UI 检查覆盖的路径不列入。
- 正常批次一次跑完列出的路径；失败后修复复验、额度 / 时间 / 环境中断续跑允许下一轮，但每轮只跑受影响或未完成的路径，不重跑无代码改动且已通过的路径。
- 每轮先落盘已完成的证据和结果；同一路径在无代码变化时不反复试同一动作；修复后同一路径连续两轮仍失败就停下，带着日志和截图报告，不再继续消耗额度。
- 预计会超出任务书预算时先停下说明剩余路径，由用户决定是否追加，不静默跳过也不无限重试。
- 真实回合只断言 Hermit 的发起、状态变化、按钮与提示，不断言模型自由生成的具体内容。

## 横切清单

按影响选，不必全跑；没跑的写进「未覆盖」。

- **端**：Web、macOS 桌面、iOS/Android 原生壳；触及桥契约时两端都看。
- **运行时**：Claude Code 与 Codex 分别验证；只改工作台共用层时说明为何不需要。
- **环境**：窄屏 / 宽屏、浅色 / 深色、zh-CN / en / zh-TW；涉及连接、鉴权或终端时补本地与远程访问。
- **输入**：鼠标、键盘快捷键、触屏 / 移动端手势，按平台取舍。
- **数据**：改行为、格式或默认值时，说明已有数据、旧会话和旧配置如何表现；不迁移就写明后果。

## 按改动面

### server / 协议 / 会话解析

1. `pnpm -C server typecheck && pnpm test:server`（含 `src/interactivity-boundary.test.ts` 主线程同步调用守卫）；跨 `packages/protocol` 时加 `pnpm typecheck`。
2. 起真实服务：`HERMIT_NO_DESKTOP=1 pnpm dev`（或复用已在跑的 dev）。
3. 从 `<状态目录>/instance.json` 取端口和 token 路径，用 `curl` 检查受影响接口：
   `TOKEN=$(cat ~/.hermit-ai-dev/token); curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8788/api/...`
   （worktree 里把 `~/.hermit-ai-dev` 换成 `instance.json` 里的 `stateDir`，端口按 `port` / `webPort`。）
   - `GET /api/health`：pid、buildId、活跃 run/task；
   - 会话：列表、`GET /api/sessions/:id`、`?after=` 增量与重连快照；
   - 权限/设置/设备：按改动面各取一条真实响应。
4. 涉及 run / 权限 / 终端时，分别用真实 Claude 与 Codex 会话走一遍：发消息、权限询问、中断、重连；确认事件顺序与最终状态。
5. 解析器改动：`pnpm -C server view:corpus`（本机真实语料，增量 == 全量），再跑 `pnpm test:server`。
6. 触及请求主线程、读模型回填、费用摘要或广播时：跑 `pnpm -C server exec tsx --test src/interactivity-boundary.test.ts`；需要本机复现性能回退时按 [PERF.md §3](PERF.md#3-分项账本与预算) 执行 `pnpm perf:interactivity --mode ci --check --trusted-base origin/main --out tmp/perf-interactivity-ci.json`（本地未提交改动加 `--allow-dirty`；提交后干净树去掉 `--allow-dirty` 并先跑 `pnpm -C server exec tsx ../scripts/check-interactivity-baseline.mjs --base origin/main` 确认守卫 allowlist 只收紧），并跑 `pnpm perf:workload --check --mode ci` 确认既有基线不回归；完整门禁由 nightly `perf-gate` 兜底，不再要求每次改 server 都跑。报告留 `tmp/`，不要用正式状态目录；沙箱 `tmp/perf-interactivity` 运行结束自动清理；`--check` 仅因负载敏感绝对阈值（35 项墙钟指标与 2 项车道占用计数）超限时进入同轮配对判定（base 与候选各 6 个 trial、ABBA 顺序、18 分钟硬超时；base 检出与两侧沙箱清理，报告 `pairing` 段记录聚合、绝对 SLO 诊断与统计决策——负载敏感指标最终以配对统计为准，非可延后指标/零容忍计数直接阻断；探针 WS 按服务端心跳协议回 ping 并发 keepalive，真实断连仍计入 `wsDisconnects`），不再保留 `*-attempt1.json`。

### 会话尾窗口与打开流程

1. `pnpm -C server typecheck`、`pnpm -C web exec tsc --noEmit`、`pnpm test:server`、`pnpm test:unit`；尾窗口/截断证据、缓存 schema 8/阅读锚点 schema 9 单测必须覆盖 `server/src/transcript/tail-window.test.ts`、`bounded-tail.test.ts`、`codex/rollout/rollout.test.ts`、`server/src/read-model/tail-fallback.test.ts`、`tail-logging.test.ts`、`server/src/ws/hub-tail-*.test.ts`、`tests/unit/sessionOpen.test.ts`、`olderPrefetch.test.ts`、`transcriptPage.test.ts`、`sessionCacheCore.test.ts`、`sessionCacheTail.test.ts`、`scrollFollow.test.ts`、`turnFold.test.ts`、`turnView.test.ts`、`tailInvariants.test.ts`。
2. 隔离 dev 下取 `instance.json` 的端口与 token，用 `curl` 检查 `GET /api/sessions/:id?tail=1&limit=80&maxBytes=131072` 与 `?tail=1&limit=400&maxBytes=393216`：返回切片 `items`/`turns`/`before`/`hasMoreBefore` 与通用 `?before=` 分页不混用；`?tail=1` 遇 oversized/认证失败/忙碌时回退通用详情且 `acceptDetail` 可接受。检查 `/api/diagnostics/perf` 的 `tail` 段含 `tailLaneWorkers:2`、`tailLaneQueue:64`、`watchActivePriority`/`boundedBusy`/`windowTrims` 等新字段及未变的预算值。
3. 浏览器走慢缓存/未确认缓存、失败、离线恢复与重试：打开历史会话先看到空容器（不出现「加载会话…」/欢迎页），确认后显示尾窗；未确认缓存不暴露未读也不清未读。短会话按位置自动补到可滚动，长会话近顶一次一页、prepend 保锚点、离开阈值自然停；顶部出现加载中/失败重试/已到开头轻量反馈，失败停在可重试态，点击重开且不占布局。满窗向上滑只裁最新端并保锚点，回到底部边界经 `around` 恢复。隔离端口跑 `scroll-position`、`turn-fold`、`conversation-follow-fold`、`history-restore`、`session-outline`、`session-open-degrade`、`session-open-recovery`、`session-open-cache`、`detail-refresh`、`transcript-virtual`；长会话上翻后收空 `sessions_changed` + `session_tail_skip` 断言行数/scrollTop 不变，切走切回保留旧页与位置，未读完成看到最后回复，手动折叠经运行/等待/磁盘合并不复位。切 en/zh-TW 看三语与 `aria-label`；桌面/手机窄屏、浅/深色各留截图，console error 为空。

### 连接生命周期与离线输入

1. `pnpm test:unit`（含 `connectionController.test.ts`、`wsTicket.test.ts`）、`pnpm -C server exec tsx --test src/ws/hub-timeout.test.ts src/ws/hub-tail-visibility.test.ts`；隔离端口跑 `tests/e2e/connection-resume.spec.ts`、`tests/e2e/message-delivery-state.spec.ts`、`tests/e2e/ws-resync.spec.ts`。
2. 隔离 dev（独立 `PORT`/`HERMIT_WEB_PORT`/`HERMIT_STATE_DIR`）打开会话后断开/拦截 `/ws`：聊天区 composer 上方出现状态条，输入框仍可编辑；发送、停止、队列、审批/权限/计划/模型控件点击有明确反馈且不产生本地乐观状态；断线后未确认发送回到原会话草稿、不覆盖新输入。
3. 恢复连接并收到新 `hello`：短暂恢复（5s 宽限内）全程不显示状态条、不弹断连提示，超时转 `reconnecting` 后才出现状态条与重试；状态条消失后已知运行态按快照/`run_resync` 收敛；未确认消息不自动重发。宽限内用户发送保留输入并提示「连接正在恢复」而不是「连接已断开」。服务端日志出现 `ws_timeout`（隐藏宽限清理带 `visible:false`/`limitMs`），客户端日志有 `ws_status`/`ws_reconnect`，不含正文或草稿。
4. 新会话乐观详情：隔离 dev 新建会话发送文字+图片（以及纯图片、`/goal <条件>`）后立即进入详情：用户气泡、图片、运行中/停止按钮与流式行可见，输入框清空，URL 仍为 `/`；收到 `session_started` 或带 `sessionId` 的 `turn_end`/`hello`/`run_snapshot`/`run_resync` 快照后只提升一次并进入 `/session/<id>`，重复帧不误回滚或停止；`hello` 快照为 idle 无 session、拒绝、无 session 的错误/中止、断连恢复或新服务端完整证据 0 命中时回到新会话并恢复原文字/图片，不覆盖期间新输入、不自动重发；无会话草稿发送 `/compact` 或 native goal 控制词被拒绝并保留图片/输入；`hello` 清掉本地 runs 后乐观气泡与图片仍由 `DraftOwner` 渲染，不闪空、输入框保持清空。`hello.runs` 缺草稿 run 时按 `fresh` 列表对账：新服务端唯一 `originRunId === runId` 命中即提升（改名/TTL 清理/重启/goal active 或 paused/追加他人用户行均不影响，正常路径不读详情；多命中未确认 `multiple_origins`）；partial 有 origin 命中可提升、无命中按有界退避重拉、耗尽未确认 `partial_timeout`；新服务端完整列表 0 origin 命中时，native goal 等无稳定用户行草稿未确认 `no_provable_item` 且不读详情，普通提示只在有界同项目候选（上限 5，超限未确认 `evidence_incomplete`）详情读取全部成功时按自己的 `itemId` 用户行判定（唯一命中提升、多命中 `multiple_items`、详情 409/503/超时未确认 `detail_failed`、全部成功无命中才回滚 `connection_lost`）；旧服务端（无 `session_origin_run`）缺 run 永不自动回滚，有 `itemId` 证据唯一命中可提升，否则 `legacy_no_evidence`。未确认态保持乐观详情与内联提示（不自动恢复输入/提升/回滚），「重新检查」记 `draft_recheck`，「放回输入框」恢复一次并记 `draft_rollback`/`user_restore`，点手机候选/侧栏/新建结束所有权记 `draft_abandoned` 且不记 `draft_promoted`、不恢复输入；输入新内容或迟到列表响应被丢弃、提示隐藏且不覆盖新输入；手机从乐观详情返回列表后收到提升不切回详情；客户端日志含 `draft_promoted`/`draft_rollback`/`draft_unconfirmed`/`draft_recheck`/`draft_abandoned` 且只有 `source`/`reason`/`code`/`result` 等标识，无正文或附件名。
5. 桌面壳：`pnpm -C desktop typecheck`；有/无生成时隐藏窗口后主进程仍按声明发 keepalive tick，窗口 show/restore/focus 与系统 resume/unlock 后立即探活；旧壳缺桥方法时静默降级。
6. 记录：zh-CN/en/zh-TW 与浅/深色、桌面/窄屏状态条截图，console error 为空；无桌面/移动真机环境时在报告写明未验证项。

### web / 交互 / 布局 / CSS

1. `pnpm -C web exec tsc --noEmit`；改 CSS 必须 `pnpm build`。
2. 优先跑相关 e2e：`pnpm test:e2e tests/e2e/<spec>.spec.ts`（沙箱自带 server + Vite）。
3. 需要看真实布局/动画/输入法时，复用已在跑的 dev，用浏览器打开 `instance.json` 里的 `webUrl`（`http://127.0.0.1:<webPort>/?token=$(cat <tokenFile>)`）；没跑就先 `HERMIT_NO_DESKTOP=1 pnpm dev --takeover`。
4. 至少走完一条完整用户流程（例如：打开会话 → 滚动/加载更早 → 发送 → 切分支/搜索/设置），断言可见结果，不只断言 DOM 存在。
5. 记录：截图、console error（除资源 404 外应为空）、窄窗口与浅/深色各一张（涉及布局时）。

### desktop / 窗口 / 托盘 / 更新

1. `pnpm -C desktop typecheck`。
2. 本地 UI 模式（窗口从 App/仓库 `web/dist` 加载）：开发壳用隔离状态跑 `pnpm perf:desktop-run --mode nightly --duration-ms 6000 --home <临时目录> --out <报告路径>`，确认 `desktop.log` 有 `window_loaded` 且无 `ui_bundle_missing`/`ui_bundle_invalid`/`ui_load_failed`；打包版用 `pnpm desktop:dist:arm64:fast` 后以隔离的 `HERMIT_DESKTOP_HOME`/`HERMIT_DESKTOP_PORT`/`HERMIT_DESKTOP_USER_DATA` 启动 `Hermit.app/Contents/MacOS/Hermit`，并可将 `HERMIT_DESKTOP_STAGE_DIR` 指向一份不含 `web/` 的 stage 副本，确认窗口仍能加载 `Resources/ui` 且 server 的 `web/dist` 缺失不影响桌面 UI。
3. Vite dev 模式：隔离端口/状态跑 `HERMIT_NO_DESKTOP=1 pnpm dev`（自定义 `PORT`/`HERMIT_WEB_PORT`/`HERMIT_STATE_DIR`），再用 `HERMIT_DESKTOP_URL=http://localhost:<webPort>` 起未打包开发壳，确认不注册本地 UI handler、窗口加载 Vite 页面、preload 无 `serverOrigin` 且请求仍走 Vite proxy，无 `ui_bundle_*` 日志。
4. 版本组合：新 App + 旧 server 时把 `HERMIT_DESKTOP_STAGE_DIR` 指向旧版 stage 的 `server/` 目录，确认窗口仍显示 `Resources/ui` 的新界面（与旧 server 自带 `web/dist` 的界面可区分）、`/api/meta.capabilities` 缺省按基线、会话/审批/WS/终端/上传/导出可用、无 `server_meta_invalid`；旧 App/旧 preload + 新 server 时窗口由新 server 自带 `web/dist` 提供（新界面），旧 preload 无 `serverOrigin` 走 `location.origin` 回退；浏览器直连新 server 显示 server 自带 UI，手机现有方式不变；旧 UI 资源 + 新 server 的契约由 `tests/unit/webShell.test.ts` 与 `server/src/http/meta.test.ts` 的旧 UI fixture/旧字段断言覆盖（也可把旧 `web/dist` 反向代理到新 server 手工复核）。
5. 实际操作窗口/托盘/通知/角标。关窗口应隐藏，Cmd+Q 应退出。
6. 更新流程：`pnpm desktop:dist:arm64:fast` 后运行打包产物；至少验证检查更新、下载进度、重启入口。
7. 分离的服务生命周期（隔离 `HERMIT_DESKTOP_HOME`/`HERMIT_DESKTOP_PORT`/`HERMIT_DESKTOP_USER_DATA` 与临时 `--app-path <dir>/Hermit.app`，不碰正式 `~/.hermit-ai` 与 `/Applications`）：
   - 自动验收：先 `pnpm desktop:dist:arm64:fast`，再跑 `pnpm desktop:verify-lifecycle --app desktop/dist/mac-arm64/Hermit.app --out tmp/desktop-lifecycle-acceptance.json --artifacts artifacts/desktop-lifecycle`（可加 `--scenarios A,B,C,D`、`--scenarios E,F,G,H`、`--scenarios I,J,K`、单场景如 `F1`/`H3`/`I`、`--keep`、`--verbose`；默认只跑 A–D，`ALL` 跑 A–K）。脚本在独立临时根目录复制 App，隔离 `HERMIT_DESKTOP_HOME`/端口/`userData`/`CLAUDE_CONFIG_DIR`/`CODEX_HOME`，用 `tests/fixtures/fake-claude-cli.mjs` 作为 `CLAUDE_BIN` 驱动长任务（不消耗模型额度）；清理只按自身记录的 pid、命令行与启动时间结束进程。场景：A 活任务下退壳/重开（server pid 不变、runtime 副本、终端宽限、`caffeinate`、附着后读写）；B 活任务下安装替换且无 `HERMIT_DESKTOP_STAGE_DIR`（runtime 副本保留、新 UI 资源、备份清理、坏包回滚、任务完成落结果）；C fast 构建/安装链与 `--dry-run`、隔离守卫、全新安装、开发壳更新 mock；D1 显式停止的多壳/单实例/鉴权拒绝/409 busy/确认排空/停止态不自启/重开拉起，D2 陈旧 `server.json`/`instance.lock`/停止标记不误杀无关进程，D3 占用端口拒绝不杀占用者，D4 token 不匹配拒绝且不改 token/不杀 server，D5 脚本自生成的旧版字段/无能力探针进程（无 `server_stop`/`bootId`/`activeTerminals`，非历史打包产物）可被新壳附着，D6 半死（SIGSTOP）server 在宽限后按身份回收，D7 安装 `--force` 强杀已停止旧壳后 `desktop_previous_exit` 仅 warn 且新壳附着原 server，D8 无标记 server 崩溃由监督中的壳恢复。
   - E（延迟升级登记与空闲切换、同版本重建）：K1 壳拉起 K1 server 并运行 fake 长任务后退出；K2 壳附着同一 server 仅登记 `pending`（保留 pid/`bootId`/命令与 `activeRuns=1`，不切换、不打断），K2 UI 与 `/api/projects` 写可用；任务完成后空闲自动切到 K2（新 pid 为 K2 命令、health `runtimeBuildKey=K2`、`upgrade.json` active=K2/pending=null、`server_upgrade_started/completed`、旧 pid 退出、仅新 server 存活、transcript/会话 API 保留、页面重连后 `client.jsonl` 记录新 bootId 的 `ws_status` recovering→online）；随后 K3 同版本不同 builtAt 壳再登记并切换一次。
   - F（自动失败回滚/退避/暂停）：F1 破坏 K2 runtime `index.ts` 启动即退出→只回收本次 K2 进程、旧 pid 退出、从 K1 重拉（health K1、新 pid）、pending `backoff/attempts=1/nextEligibleAt` 与 `lastAttempt{result:'rolled_back',rolledBack:true}`、`server_upgrade_failed`+`server_upgrade_rolled_back`，观察 26s（>2 个轮询周期）不重试且同一 K1 pid/bootId，会话与 transcript 可读；F2 同时破坏 K1/K2 entry→回滚失败 `paused`、保留 `fallback` K1、无 server 与残留进程、`server_upgrade_rollback_failed` error、错误 sheet 路径期间壳存活且 CDP 可响应（非阻塞），恢复 K1 entry 后重开按 fallback 拉起 K1 并保留 paused/attempts；F3 pending 后删除 K2 runtime entry→`server_upgrade_failed(phase:'prepare',reason:'runtime_incomplete')`、只进退避、旧 K1 server 保持同 pid/bootId/命令且无 `server_upgrade_started`/stop marker。
   - G（手动立即切换/重试/降级）：验收脚本用隔离 home/端口通过 `server/node_modules/tsx/dist/cli.mjs` 运行 `tests/unit/fixtures/serverUpgradeHarness.ts` 的 `manual-*` 六个场景（真实隔离 Hermit server + fake CLI + 两个 runtime + 假 UI 回调记录 `manualSwitchDialogSpec` 与动作）：忙碌取消（按钮/计数/`defaultId=cancelId=0`，pid/run/pending/lock/state/transcript 零改动，仅 `server_upgrade_deferred(reason:'cancelled')`）；忙碌确认（`confirm:true,intent:'switch'` 中断 run 并切到 K2，transcript/会话可读）；空闲直接切换（`confirm:false`）；回滚布局不可用仍弹确认；旧 server 无 `server_stop` 弹确认并走信号回退（health 缺字段、SIGTERM、`server_stop_result` signal）；显式降级（托盘 `downgrade`/`stop` 项、忙碌确认、切回 K1、`activeNewer` 变 false）。
   - H（多壳/重启/不降级）：H1 旧 K1 壳附着 K2 server 且已有 K3 pending→记录 `server_build_mismatch(relation:'newer')` 与 `server_upgrade_skipped(reason:'active_newer')`，壳/窗口可用，经过轮询不切换、不降级、不覆盖 K3 pending；H2 两个 K2 壳共享同一 K1 server→只发生一次切换，另一壳重附着新 server（`server_switch_detected` 或 `server_lost`→`server_recovered` 恢复路径）且不出现旧 pid `server_intentional_stop_detected`、两壳窗口可用；H3 写陈旧 `upgrade.lock`（ owner 已死）后重开 K2 壳→`server_upgrade_lock_recovered(result:'aborted')`，陈旧 owner 被清后继续完成切换；H4 重启时 `pending.status=backoff`（`nextEligibleAt` 在未来）或 `paused`（带 fallback）均保持旧 K1 server 同进程、不提前重试；H5 pending 时显式 stop→旧 server 退出、停止态 4s 内不自动起新服务、pending 保留，重开后按 preferred 拉起 K2（`server_attach mode:'spawned'`、`server_upgrade_cleared(reason:'active_matches_target')`、active=K2/pending=null）；H6 回滚安装旧 K1 壳附着较新 K2 active→`active_newer` 跳过且轮询后仍无自动降级。
   - I（portable runtime）：旧 Electron fixture 启动/附着仍是 Electron launcher；清理 runtime 状态后 fast App 首启 `server_runtime_prepared(launcher:'node', nodeVersion, buildId, durationMs, reused:false)`，`server_attach(runtimeLauncher:'node')`，server 命令行使用 `<home>/runtime/node/<nodeKey>/bin/node`（非 `.app` Electron），health/server.json/marker 与 `runtime/current`、`runtime/node/current` 一致、日志无路径/token；替换安装 App（改变 version/marker）后旧 node server 的 pid/身份保持，新壳 `server_attach(mode:'adopted', appVersion)` 继续使用 node launcher，停壳后旧 server 仍活。
   - J（跨类型回滚与 GC）：旧 Electron fixture active 状态下 GC dry/real 保护 `upgrade_active`/`current_link`/`process_reference`；新 K2 壳附着旧 Electron server 登记 pending，破坏 K2 entry 后启动失败回滚到旧 Electron（新 K2 壳的 Electron 二进制启动旧 Electron layout，health/状态回到旧 build，pending backoff `lastAttempt.result:'rolled_back'`，日志 `server_upgrade_failed(phase:'start')`/`server_upgrade_rolled_back`），期间 GC 保护 pending/backoff 与运行目录；合成 paused+fallback 状态 dry-run 保护 `upgrade_fallback`/`upgrade_pending_paused` 后恢复；恢复 K2 entry 并重置 pending 后新壳成功切到 portable node（health node/K2、state active K2/pending null、`runtime/current`/`node/current` 指向正确、完成/附着日志与 UI）；GC dry/real 只清理旧 Electron build，保留 K2 build/node/deps，服务/运行中进程不受影响，日志无 home/token。
   - K（服务托管与壳协同，fake launchd）：K1 壳 node shell-managed 启动，初始 `service status` not_installed；运行中直接第二实例（`HERMIT_SERVICE_MANAGED=1`）exit 0、stderr 一行 `server_service_skipped_busy` 与 `logs/service.log`、稳定 owner 文件字节不变、日志只追加且无 skipped 事件；运行中 `service install --json` 返回 `handoverDeferred:true`/`managedRunning:false`、零 owner 文件变化、plist 0600 含稳定入口/隔离环境/无 token、bootstrap 先于 enable、记 `service_handover_deferred`+`service_installed`；关闭壳后另开壳 `managedBy:'shell'` 且仍记 handover deferred；显式 CLI stop 后停止；无 server 时壳启动经 `startViaService`（`service_start_requested`→kickstart→health→`server_attach managedBy:'service'`），停壳后后台服务继续；K2 壳附着服务并通过 manager 切换到 K2（completed、kickstart、job、links、status、UI）；显式 CLI stop 写 `api` marker，壳检测 `server_intentional_stop_detected` 不重启且 watcher exit 0 不拉起；壳重启恢复 managed；忙碌确认框 `serviceDisableDialogSpec` 默认取消并列计数；开终端时 `service uninstall` 忙拒绝（exit 1 `busy`、plist 保留、无 `service_uninstalled`），关终端后 uninstall 成功先停（`cli_stop`）再删单元/plist/bootout、`status` 回 not_installed、正式 LaunchAgents 目录快照不变。
   - 双版本 fast App 构造：脚本读取当前 fast App 的 `Resources/stage/.hermit-stage.json`（buildKey/depsKey/builtAt）与 plist 版本，派生 K1（当前构建）、K2（patch+1、独立 buildKey/builtAt、UI marker `accept-k2`、stage 内容标记 `acceptance-variant.txt`）与 K3（与 K2 同版本、不同 buildKey/builtAt），在复制后的 App 中同步改 `Info.plist`、asar 内包版本/UI marker 与 stage manifest 后 ad-hoc 重签并 `codesign --verify --deep --strict`；变体缓存到系统临时目录、按场景 ditto 进隔离根，变体壳使用带场景名的独立 `HERMIT_DESKTOP_APP_NAME`/userData 以同 home/端口共存，壳与 runtime 进程纳入 `ctx.shellRecords`/`ownedPids`，清理只按记录身份结束并删除 `upgrade.json`/`upgrade.lock`、临时 App/变体与隔离根。
   - 证据落点：结果 JSON 写 `--out`（如 `tmp/desktop-lifecycle-acceptance.json`），`scenarios[].evidence` 含状态快照、脱敏日志路径、截图路径与升级日志事件；`--artifacts` 下 `logs/`（各场景脱敏 `desktop.log`/`server.jsonl`/`audit.log`/`client.jsonl`，G 为 `g-*.log`）、`state/`（`upgrade.json`/`upgrade.lock` 脱敏快照）与 CDP 截图（E/F/H 的 `*.png`）。
   - 未自动化 / 需人工或 nightly 归属项：托盘菜单真实点击（立即切换/重试/切换中禁用/降级）、原生忙碌确认框与回滚失败错误 sheet 的实际视觉与按钮点击、「启动服务」点击后的恢复动作、原生通知实际弹出与点击、deferred 登录项窗口补发通知、真实 Squirrel 更新安装链路、真实历史 slice-3 旧壳构建、Windows/Linux；自动验收只验证隔离壳中的对应状态/日志/回调与非阻塞响应（CDP 可响应、壳存活），不把这些手点项记为已验证。旧 server 兼容由 D5 合成探针、`tests/unit/desktopUpgradeIntegration.test.ts` 的 `legacy-switch-compat`/`manual-legacy-signal` 与 G 覆盖，真实 slice-3 壳未跑。
   - 隔离 `HERMIT_DESKTOP_HOME` 启动的壳（含安装脚本 spawn 的新/旧壳）使用内存 keychain（`use-mock-keychain`），不读写登录钥匙串。
   - 打包壳启动并附着/拉起 server 后，关闭窗口、Cmd+Q 退出壳、再启动新壳：`/api/health` 的 `pid` 不变，`desktop.log` 记录 `server_attach(mode:'adopted'|'spawned', serverPid, serverPort, appVersion)` 与 `desktop_stopped(reason:'quit')`，运行中的会话/任务/终端继续；`git status` 或 `ps` 核对旧壳已退出且没有第二个 server。
   - 有活跃任务/终端（至少一个长运行 run 或终端；可用夹具或真实任务）时运行 `desktop:install --app-path <dir>/Hermit.app`：旧壳退出、App 替换、新壳附着同一 `serverPid`/`serverPort`/`buildId`（`mode:'adopted'`），安装不因活跃工作拒绝；无 server 时新壳拉起（`mode:'spawned'`）。
   - `desktop:install --dry-run` 只报告计划且不含停止 server；用坏包（签名有效但启动失败或无法附着）验证自动回滚：退出码 1、旧 App 恢复并重启、server pid 全程不变；回滚失败场景退出码 2 并打印手工步骤。token 不匹配时直接失败且 `--force` 不能绕过。
   - 托盘「停止本地服务…」：有活跃工作时先弹确认并列出会话/任务/终端数量；确认后 server 排空退出、壳退出或展示停止态；发现 `server.stop.json` 或重启后再次打开时出现「启动服务」入口，点击后才再次拉起（单实例唤起不自动拉起）；取消/失败不改变运行中的 server。
   - 隔离模式安装并替换 App 时 `desktop/scripts/install.mjs` 直接 spawn 带隔离环境，不产生指向错误路径或环境的壳；结束后用本机 API 显式停止清理，确认无残留壳/server。
8. 记录：平台、构建方式、实际看到的窗口/托盘状态；不写正式 `~/.hermit-ai`。

### 便携运行时与启动器

1. 隔离状态构建（不碰正式状态）：用固定版本 Node 跑 `pnpm runtime:stage --arch=<arch> --skip-web-build` 生成 stage 并核对 `.hermit-stage.json`（version、launcher、nodeKey/nodeVersion、buildKey/depsKey）、`node/.hermit-node.json` 与二进制可执行；再跑 `pnpm runtime:dist --arch=<arch> --skip-stage` 生成归档，核对 `VERSION`、`SHA256SUMS` 全部通过、`hermit` 可执行位与 `hermit.cmd`。
2. 解压到含空格/中文的临时目录：归档根 `./hermit --help` 以 0 退出；缺失 `server/src/cli/index.ts` 的残缺目录/旧归档报缺少 CLI 入口并以 127 退出。`install`/`upgrade` 的目录/归档来源先校验根 `SHA256SUMS`（规则同 `desktop/scripts/runtime-archive.mjs`：排除自身、仅普通文件、符号链接跳过），缺失/非法/越界路径/符号链接逃逸/哈希不符/未列出普通文件返回稳定 `archive_integrity_failed` 与稳定 reason，且复制任何文件或改状态前拒绝；桌面壳 `Resources/stage` 不经此校验。用 `./hermit --home <含空格/中文隔离目录> --port <空闲端口> install <解压目录> --json` 冷安装，核对 `<home>/runtime/{current,node/current}`、`runtime/<safeBuildId>-<platform>-<arch>-<buildKey>/.hermit-runtime.json`、`runtime/node/<nodeKey>/.hermit-node.json`、Node 二进制版本、`runtime/bin/hermit|hermit.cmd`、`upgrade.json` 的 active/pending；删除解压目录后从其他 cwd、经 symlink 调用安装后包装仍能执行 `status --json`。
3. CLI 生命周期与升级（隔离 home/端口、隔离 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`）：`start` 后核对 server 进程命令为 `runtime/node/<nodeKey>/bin/node --import tsx <runtime>/<build>/server/src/index.ts`、`GET /` 200 Web UI、`/?token=` 交接、未带 Bearer 的 `/api` 401、Bearer `/api/health`/`/api/meta`/`/api/ws-ticket`、`status --json` 与 `server.json`/health 的 buildId/buildKey/launcher/platform/arch/nodeKey/nodeVersion 一致；用 fake Claude CLI 长 run + 终端验证非 TTY 忙碌停服退出 1 并带 runs/tasks/terminals 计数、`stop --force` 走 API 排空退出 0、`server.stop.json` `reason:'api'` 且模式 0600、`restart` 换新 pid、`logs`/`logs --json` 脱敏（令牌/Bearer/敏感 query/JSON）且 `open` 不回显令牌；`logs/desktop.log` 的 `cli_command` 仅含 `command`/`ok`/`reason`/`buildKey`/`pid`，无 home 路径、token、位置参数或正文。升级验证空闲切换链接/health/buildId、旧 build 保留、忙碌默认拒绝与 `--if-idle` 跳过（退出 0 且不复制目标）、降级拒绝/`--downgrade --force` 显式降级、坏包自动回滚恢复旧布局与运行中服务、退出码 0/1/2/64/65。`cleanup` 验证 `--dry-run --json` 列出将保留/删除项与保护原因且不改盘，真实 `--json` 只删过期无引用 build/deps/node/tmp/陈旧锁、多 build 共享 deps/node 引用计数与运行中/current 目标保留、锁忙返回 1 `cleanup_locked`、快照不可得非 0、deferred 项退出 0 并在 stderr 警告，`cli_command` 只记 command/ok/reason 与计数不含路径/token/参数。服务命令（隔离 home 与隔离 `HERMIT_SERVICE_LAUNCH_AGENTS_DIR` 或注入 controller）：`service status` 初始 `not_installed`；运行中 `service install --json` 返回 `installed_enabled`/`handoverDeferred:true`/`serverRunning:true` 且原 server pid/`server.json`/`token` 字节不变、记 `service_handover_deferred`；`service status --json` 如实给 `managedRunning:false`/`serviceManaged:false`/`handoverDeferred:true`；`service uninstall --json` 只删隔离单元（`serviceStopped:false`、`detachedServerRunning:true`、plist/单元文件已删）且不停止 detached server；托管中卸载先停再删；忙卸载非 TTY 返回 `busy`/退出 1，TTY 默认拒绝，`--force` 或确认后停止并卸载；平台无用户管理器 `service_unsupported`（如 `no_systemd`）退出 65 且稳定 JSON 字段无 home/token；`install --service` 干跑/成功/幂等重跑与失败保留已安装运行时；`electron-only` runtime 返回 `service_target_incompatible`（65）。
4. 自动验收：构建真实归档后运行 `pnpm runtime:verify --archive desktop/dist/Hermit-runtime-<version>-<platform>-<arch>.tar.gz --scenarios=1,2,3,4,5,6,7 --real-service --json`，核对输出整理 PASS 与主工作区 `artifacts/portable-runtime/<runId>/summary.json` + `scenario*.json` + `scenario*-logs.json`（不含 token；场景 4 的 K2/Kbad 为基于真实归档的 ad-hoc VERSION/buildKey/坏入口副本，重算匹配 `SHA256SUMS` 通过完整性校验，Kbad 仍因启动失败回滚，仅用于状态机验收）；脚本清理隔离临时目录与进程，不触碰正式 `~/.hermit-ai`、LaunchAgents 或已安装 App，未执行任何真实模型回合。场景 4/6 的系统服务改用隔离目录里的假 `launchctl` 与 `HERMIT_SERVICE_LAUNCH_AGENTS_DIR` 验证服务状态/安装 handover/卸载/第二实例忙退出 0 零文件副作用与 plist 0600，不调用真实 launchd；`--real-service` 才运行隔离真实 macOS LaunchAgent 步骤。场景 7（F2a Supervisor 入口）：F1+F2a 开启时经 `--role=supervisor` 启动归档，核对 legacy health 顶层字段与 `supervisor`/`api` 记录、Supervisor 与 `roles/api-main.ts` 角色进程、`logs/supervisor-<bootId>.jsonl`/`logs/api-<bootId>.jsonl` 与 `last-run.json`，停止后以 `HERMIT_SUPERVISOR=0` 重启并确认旧单进程布局不产生角色日志或 API 子进程。
5. 场景 5（GC）：构造 active/pending/backoff/paused/fallback/current/node current/运行中命令行/宽限/首次复制保护项与过期无引用 build/deps/node/tmp/陈旧锁，验证 `cleanup --dry-run` 不改盘、真实 `cleanup` 只删应删项、多 build 共享 deps/node 反向引用计数正确、运行中 node 的 nodeKey 保留、服务启用时当前 layout/node 保留、快照不可得/锁忙整轮跳过、模拟占用/权限失败记 deferred 且退出 0；另验证 `runtime/current` 稳定链接启动的旧进程经 `server.json` 的 `runtimeBuildKey` 保护其真实旧 build 与 node/deps（不受旧进程命令行只含 `runtime/current/server/src/index.ts` 影响）、坏 token 下 `install`/`upgrade` 以 `server_running`+`identity_unverified` 拒绝且不改状态、运行中旧进程保持存活、篡改文件或缺 `SHA256SUMS` 的归档以 `archive_integrity_failed`+`checksum_mismatch`/`sums_missing` 拒绝且不改 runtime；记录 idle 决策 `decisionMs`（目标 ≤200ms）与删除耗时。
6. 场景 6（服务）：默认用隔离 fake launchctl/launch-agents 目录验证服务启用时当前 layout/node 不被 GC 删除及隔离未触碰真实 `~/Library/LaunchAgents`；macOS 需在单独步骤运行 `pnpm runtime:verify-service --real-service`（或 `pnpm runtime:verify --real-service`）一次隔离真实 LaunchAgent：临时 ASCII home + `sha256(home)[:8]` label + 临时 `HERMIT_SERVICE_LAUNCH_AGENTS_DIR`，验证 install/bootstrap/enable/status/start/崩溃按 ThrottleInterval 重启/显式 stop 不重启/uninstall 先停后删且 plist 删除、`bootout` 清理、结束后无残留；不触碰正式 `dev.hermitai.server` 与 `~/Library/LaunchAgents`。
5. `pnpm desktop:dist:arm64:fast` 后核对包内 `Resources/stage/node/bin/node` 与 App 的 Developer ID/hardened runtime 签名、`claude` 保持原始签名、`codesign --verify --deep --strict` 通过；arch/平台脚本参数校验拒绝交叉构建与非法平台。
6. 打包 App 隔离启动（`HERMIT_DESKTOP_HOME`/`HERMIT_DESKTOP_PORT`/`HERMIT_DESKTOP_USER_DATA`/`CLAUDE_CONFIG_DIR`/`CODEX_HOME`，home 可用含空格/中文路径）：确认 server 进程由 `runtime/node/<nodeKey>/bin/node --import tsx <runtime>/<build>/server/src/index.ts` 启动（无 Electron+tsx 进程）、health/server.json/runtime marker 的 launcher 与 buildId/buildKey 一致、`runtime/current` 与 `runtime/node/current` 指向正确、`server_runtime_prepared`/`server_attach` 有 launcher/nodeKey/nodeVersion 且无路径/token、退出后无残留进程与端口。
7. 回退：用不含 `node/` 的旧 stage 经 `HERMIT_DESKTOP_STAGE_DIR` 启动打包 App，确认回退 Electron + `ELECTRON_RUN_AS_NODE=1` 启动、health 无 node launcher、日志 `runtimeLauncher:'electron'`。
8. 只按证据记录的 pid/命令行/启动时间清理，不按进程名批量杀；删临时 stage、归档解压目录与隔离 home（worktree 内 `desktop/stage`、`desktop/dist` 与缓存也一并清掉）。
9. 真实 macOS LaunchAgent（隔离、opt-in、默认不触碰正式 label）：`pnpm runtime:verify-service --real-service`（可加 `--keep-temp`/`--evidence-dir`；不带 `--real-service` 退出 64 拒绝）。脚本用临时 ASCII home 生成带 `sha256(home)[:8]` 后缀的隔离 label 和临时 `HERMIT_SERVICE_LAUNCH_AGENTS_DIR`，不读写正式 `dev.hermitai.server` 与 `~/Library/LaunchAgents`；依次验证 runtime install、shell start、运行中 `service install --json`（`handoverDeferred:true`、原 server pid/`server.json`/`token` 哈希不变、`service_handover_deferred` 日志、plist 0600/稳定路径/隔离 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`/无 token）、`service status` 如实、显式 `stop` 不重启、服务 `start` 由 launchctl 拉起且 pid/`launchctl print` 一致、`kill -9` 崩溃后按 `ThrottleInterval=10` 重启换新 pid、显式 stop 等待超过 10s 仍 stopped、再次 start 恢复、托管中 `service uninstall` 先停后删且 plist 删除/`launchctl print` 找不到；结束强制 `bootout`、删 plist、只清理自身记录 pid 并断言无残留，临时目录与证据（`artifacts/portable-runtime/real-launchagent-<runId>/report.json`，路径/token 脱敏）落盘。
10. 未验证平台（Linux/Windows 的服务宿主、stage/归档/签名/`hermit.cmd`/PowerShell 进程查询、macOS 公证与真实分发包）在报告写明；Windows 签名钩子与 Linux/Windows CLI/服务分支只做单元测试/参数化代码与 mock runner，不冒充真实宿主验证；`cleanup` 的宿主验证仅在 macOS arm64 真实归档与隔离单测执行，Linux/Windows 的 GC 路径/锁/删除分支与 CLI 输出由同一路径层单测与参数化代码覆盖，未在对应宿主实跑。Linux 手测命令：在带 user systemd 的宿主用隔离 `--home` 跑 `hermit service install --json`、`systemctl --user status <label>`、`journalctl --user -u <label>`、`hermit service uninstall --json`，在容器/无 systemd 断言退出 65 `no_systemd` 并保持 detached；Windows 手测：隔离 `--home`（可含空格/中文）跑 `hermit service install --json`，核对 `<home>\runtime\bin\hermit-service.ps1` 存在且仅当前用户可读写、首字节为 UTF-8 BOM `EF BB BF`（PowerShell 5.1 按 UTF-8 解码）、内容列出完整服务环境（含 `HERMIT_SERVICE_MANAGED`、`HERMIT_STATE_DIR`、`HERMIT_CONFIG_FILE`、`HERMIT_LOG_FILE`、`PORT`、`HOST`、`HERMIT_OWNER`、`HERMIT_KEEP_AWAKE`、`PATH`，无 token）、脚本为同步 `node --import tsx` 且透传退出码；检查任务 XML 文件为 UTF-16LE+BOM 且声明 `encoding="UTF-16"`、临时 XML 位于 `<home>\tmp` 而非默认 `~\.hermit-ai`、Action 指向 `powershell.exe ... -File "<script>"`；`schtasks /Query /TN "<label>" /XML` 确认可解析、`/Run` 拉起、显式 stop 后状态与退出码、异常退出由任务重启；`service uninstall --json` 后确认任务、脚本与临时 XML 删除，并验证失败（如 `access_denied`）不静默回退 PowerShell 且无残留。另用缺失/非法/篡改/多余文件的 `SHA256SUMS` 归档跑 `install`/`upgrade`，确认返回 `archive_integrity_failed` 与对应 reason 且不落盘。记录 `<Hidden>` 控制台窗口真实行为。`pnpm runtime:verify` summary 的 `unrunCommands` 列出 Linux/Windows runner 命令。

### P2a 监督模式（Supervisor / 写权 / 旧壳过渡）

只在改动触及 `supervisor/`、`ipc/`、`roles/`、`entry-plan.ts`、`feature-flags.ts`、鉴权/安全状态、日志/诊断或桌面/CLI 启动适配时执行；与既有 server 验证项叠加，不替代它们。

1. 单测与检查：`pnpm -C server typecheck && pnpm test:server`；至少跑 `supervisor/*`、`ipc/*`、`roles/*`、`security/state.test.ts`、`logging/index-inject.test.ts`、`config.token.test.ts`；涉及时序/并发/双进程的用例做多副本多轮（多个独立进程并行运行同一测试文件，多轮）确认不抖动；触及主线程同步调用时按 server 节第 6 条跑 `check-interactivity-baseline --base <base>`（只允许收紧）。
2. 入口与开关（隔离 `HERMIT_STATE_DIR`/`HERMIT_DATA_DIR`/端口）：`HERMIT_SUPERVISOR` 未设/空（auto 无 committed 迁移与有效 `runtime/supervisor.json`）走旧单进程；`1`/`true` 开、`0`/`false` 关；非法值按关并写 `feature_flag_invalid`（同值一次）；F2a 开而 F1 关以 `feature_flags_invalid` 拒绝启动；`--role=api`/`runner` 无 `HERMIT_SUPERVISED=1` 被拒（`role_requires_supervised`/`role_not_implemented`），未知 `--role` 拒绝；`--handoff-candidate` 只打印提示退出且不写状态/不监听/不拉子进程；`--role=supervisor` 在 F2a 关闭时回退 legacy。
3. 角色日志与审计：监督模式下确认 `logs/supervisor-<bootId>.jsonl` 与 `logs/api-<bootId>.jsonl` 的 bindings（`role`/`pid`/`supervisorBootId`/`seq`）、`server_started`/`server_stopped`/`boot_unclean` 由激活 API 写、`last-run.json` 仅 legacy 或激活 API 写、`audit.log` 仅 Supervisor 写（API 经 `audit.record`，trial/失权 API 被拒且本地丢弃）；诊断 `logs?source=server` 与导出能查到角色日志、预算按最新写入优先、超限截断 `truncated:true`；日志与导出均脱敏（含 IPC 密钥不出现）。
4. 鉴权、转发与计数：公共端口只由 Supervisor 监听；HTTP/WS 转发后的来源/Origin/Host/token 门与 legacy 一致，内部头被剥离后重注真实 peer/元数据；首次安全刷新前与失联时 fail-closed（公网视为开启、动态来源为空）；`GET /api/health` 返回 `supervisor`/`api`/`runners`/`switchState`/`countsKnown`/`protocolEpoch` 与保守计数回退；`POST /api/server/stop` 由 Supervisor 直答，非本机 owner header 403 `local_owner_required`、忙碌 409 `server_busy` 带计数、排空 503 `server_draining`。
5. 写权与恢复：真实双进程下验证 `writeLease` 的 `free → granted → held → releasing → free` 与 epoch 递增/fencing 拒绝码（`not_holder`/`not_activated`/`stale_epoch`）、`api.writeLease` 推送、HTTP/WS 写权门（含只读 WS 白名单与 `api_draining`/`api_not_writer` 时间线）；故障注入覆盖崩溃恢复表各分支（`keep_held`/`resume_releasing`/`resume_granted`/`regrant_active`/`start_new_api`）、S-e 失联分类与重连重发顺序（`security.state` → `api.writeLease` → 恢复动作）、API 接管/残留清理/终止确认（身份不匹配绝不发信号）、trial 只读（无写权、不写 API 域、不清扫 spool、不消费 outbox、不挂公共路由、审计走 `audit.record` 被拒）与 `runner.handoff.ack`/`runner.ensure|drain|shutdown` 的 P2a 占位边界。真实运行时用假 CLI/探针（不调用模型）。
6. 内部通道：Unix socket 路径（`run/ipc-*`/`run/api-*`/`run/runner-*`）与目录权限、HMAC 握手拒绝原因、帧上限与背压、陈旧 socket 清理；Windows 命名管道未实测，报告写明归属。
7. 旧壳与首次过渡（隔离 home/端口、真实 0.2.4 归档/旧壳，只读主工作区、不写正式状态）：按 G1 覆盖 ③a 已附着旧壳空闲（普通停止无 `intent`，旧壳记 `server_intentional_stop_detected` 进入停止态且不自拉，不出现 `upgrade.lock` 竞态）、③b 无旧壳在线（`intent:'switch'` 被接受，marker `reason:'switch'`，新 Supervisor 从目标锚点拉起）、⑦ 角色入口停止路径（`--role=supervisor` 经 `/api/server/stop` 停止、第二实例 exit 75、诱饵 CLI 按身份拒绝、时序为 `server_stop_requested` → API `server_stopped` → `api_exited` → `supervisor_stopped`）。G1 结论为 PASS（81/81 断言，真实模型回合 0）；已知差异：0.2.4 不识别 `roles/api-main.ts`（按 `unknown_runtime` 跳过升级），无 `buildId` 身份的目标跳过升级。旧壳在线时不得使用 `intent:'switch'`。真实 0.2.4 包日常不随改动重跑，沿用 G1/阶段证据。
8. 两锁并存与 dev-server：dev 编排锁 `STATE_DIR/supervisor.json` 与产品状态 `runtime/supervisor.json` 互不写入/接管/清理；`pnpm dev` 在 `HERMIT_SUPERVISOR` 开/auto 命中时经 `--role=supervisor` 拉起，关闭时保持旧单进程且接管/`--takeover` 语义不变。
9. 桌面附着与便携：打包壳经 `launchCommand --role=supervisor` 启动/附着 Supervisor（`server.json` pid 为 Supervisor），退出/更新只 detach、整栈继续运行，显式停止由 Supervisor 协调先停 API 再退自身；`pnpm runtime:verify --scenarios=7` 覆盖便携归档 Supervisor 入口与关闭回归。真实旧壳在线完整升级链路与自动更新切换流程归 P3，不记为已验证。
10. token 轮换：监督模式下经 API 轮换令牌后 Supervisor 直答 health/stop 与转发请求立即按新令牌校验、旧令牌失效且未用 owner ticket 清除；`HERMIT_TOKEN` 存在时轮换返回 `token_env_managed`。
11. F2a 关闭回归：每组 P2a 改动都要以 `HERMIT_SUPERVISOR=0`（或未设且隔离目录无迁移/状态）跑一次旧单进程启动、健康、会话读写、显式停止与桌面/CLI 附着，确认无角色日志、无 API 子进程、`server.json`/`instance.lock`/`last-run.json` 行为同旧版。
12. 默认值检查点：当前默认保持关。将来改为默认开前，需在报告与 PR 中附齐 G1 探针、`perf:gate`、桌面启动与内存检查点（完整 nightly，不以短跑代替）、`pnpm verify` 证据，并同步更新文档默认值说明；证据要求见 [DEVELOPMENT.md](DEVELOPMENT.md#p2a-角色入口与-f2a-开关)。
13. 真实回合登记：P2a 验证（入口、接管、写权、恢复、旧壳探针、便携场景 7、桌面附着）均不调用模型，真实模型回合上限为 0；如某次改动额外需要真实会话验证，按「真实模型回合」规则在任务书一次列全路径与次数。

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
