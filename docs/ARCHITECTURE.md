# 架构说明

本文说明 Hermit 的进程模型、模块划分、请求路径和关键数据流。更细的专题见文末。

## 1. 不变量

长期不变量与优先级以根目录 [AGENTS.md](../AGENTS.md) 为准。架构层面额外两条：

- **不做轮询**：运行状态、设备列表、会话变更都通过 WebSocket 广播。
- **状态外置**：置顶、归档、模型、上下文、排队等放 `~/.hermit-ai`，不改 jsonl。
- **请求不解析语料**：列表、项目与搜索只读读模型投影；与历史字节数成正比的工作只发生在后台 worker 与对账。

## 2. 进程模型

```
mobile shell (iOS / Android)
  ├─ 原生连接页：扫码 / 地址 / 健康检查
  └─ WKWebView / WebView 加载远程 server 的 web 构建产物
desktop shell (Electron)
  ├─ 窗口加载 web 构建产物（打包版内置 web/dist）
  ├─ 托盘 / 原生通知 / Dock 角标
  └─ 管理本地 server：adopt 已运行实例，或 spawn 一个
server (Node)
  ├─ Express REST /api
  ├─ WebSocket /ws（事件）与 /ws/term（PTY）
  ├─ RunManager（Claude SDK 会话）
  └─ 进程登记、清扫、排空
```

- 一个 `STATE_DIR` 只允许一个 server：启动时读 `server.json` 确认没有活着的实例，清扫上次遗留的子进程，再 `listen`。
- 桌面壳关闭窗口只是隐藏到托盘；退出应用时才让 server 排空（停止接新请求、给 run 收尾、回收进程组）。
- **多窗口是同一 Web 应用的多个视口**，服务端仍是单点：会话、运行、权限与提问经 `/ws` 广播到所有窗口；主进程只负责窗口生命周期、菜单命令投递和通知裁决，窗口之间不直接通信。
- **状态归属**：当前会话、面板开关、右栏与终端标签、滚动位置是窗口本地（`sessionStorage`）；草稿是应用级（`localStorage`），新窗口与重启都不继承面板布局。Dock 角标由服务端未读、待处理与外部等待集合派生。**未读/已读是服务端 `app-state`**，多窗口、手机与桌面共用一份：会话结束时若没有可见页面正在读它，服务端写 `unreadAt`；任一页面打开即清除。外部等待的提醒层同样由服务端记住：可见且聚焦的页面打开会话时按当前 episode 写 `waitingAck`，只压掉侧栏点、角标、标题计数与后续的等待通知，会话内的等待状态保留；CLI 状态变化后再次阻塞是新 episode，会重新提醒。外部 CLI / Claude Desktop 的一轮由 `external-turn-tracker` 根据 `~/.claude/sessions/<pid>.json` 与 transcript 的 `turn_duration` 判定：只有 registry 行仍存活、离开 busy、轮次有内容、未被中止，且轮次结束行的 entrypoint 可识别为交互 writer 时才写未读。真实终端 CLI 的结束行写 `sdk-ts`，完成提醒目前不覆盖它（已知缺口）。死 pid 留下的行按进程消失处理，不报完成。没有 `turn_duration` 的 writer（Claude Desktop）以 transcript 静默 1.5 秒后的 idle 行确认完成。registry 阻塞在输入或权限类提示（`input needed`、`permission prompt`、`sandbox request`、`worker request`、`goal proposal`）3 秒后广播需要用户，`dialog open` 只更新状态。真实 CLI 也写 `sdk-ts`，靠控制终端（tty）识别为交互式：异步 `ps -A -o pid=,tty=` 按 `pid:startedAt` 缓存，有 tty 的 SDK / 未知来源行按 `terminal` 处理；无终端的 SDK 行（含 Hermit 自身）不参与。死 pid 留下的行不套用 tty 结论，仍按进程消失处理。服务端无法知道用户是否已在终端里读过。`config.json` / `state.json` 的跨进程读改写走 `<file>.lock`，死进程的锁可回收，活进程的锁即使超过时限也不会被抢占；dev 与正式版共享数据时不会互相覆盖。草稿按会话拆成单键，避免多窗口整表读-合并-写互相覆盖。
- `pnpm dev` 使用独立状态目录 `~/.hermit-ai-dev` 和端口 8788，避免与正式实例互相干扰。
- 打包后的桌面壳内置 `web/dist`；iOS/Android 壳不打包 Web UI，配对后从远程 server 加载，所以 Web 更新随 server 生效，原生壳只在原生能力变化时重装。

## 3. 仓库结构

```
packages/protocol   前后端共享的消息类型与协议
server
  agent/     RunManager、Claude runner、事件映射、上下文、后台任务
  claude/    jsonl 解析与缓存、会话操作、能力、扩展、Claude 设置、计划文件
  costs/     费用索引器（SQLite 账本）、定价、聚合与查询（来源适配器与事件模型见 [COSTS.md](COSTS.md)）
  http/      项目/会话/附件/文件/Git API、鉴权、分页、静态资源
  process/   进程登记、进程组回收、宿主环境
  read-model/ 会话投影、持久化、后台 Pass 1/2 与对账
  remote/    Tailscale 地址与 HTTPS 探针
  search/    搜索查询（文本来自读模型）
  state/     应用状态、附件、设备、配对、审计、连接、遥测
  terminal/  node-pty 池与 /ws/term 网关
  usage/     订阅额度探测、归一化与短 TTL 缓存
  ws/        /ws 广播、快照、心跳
web
  components/  布局（标题栏、rail、面板骨架）、聊天、Composer、侧栏、右栏、设置、终端、预览、费用、扩展、远程
  state/       runs reducer、会话与缓存、布局、视图状态、草稿
  styles/      分层 CSS 与主题 token
  theme/       外观偏好、终端主题
  shortcuts/   快捷键注册表
  search/      页内查找与搜索 UI
  export/      Markdown / HTML 导出
desktop
  electron/    主进程、本地 server 生命周期、托盘、通知
  scripts/     stage、build-main、dist、install
app
  android/     WebView 壳、扫码、Keystore、返回、系统栏
  ios/         WKWebView 壳、扫码、Keychain、返回、系统栏
```

## 4. 请求与事件

### REST

- 所有 `/api` 请求都要 token，本机也不例外。
- 主要资源：项目、会话、会话分页、附件、文件、Git、能力、偏好、设备、配对、Claude 设置、扩展、费用、订阅用量、远程入口。
- `/api/health` 在排空期间仍可读，并带 `X-Hermit-Shutting-Down: 1`。
- `/api/projects` 与 `/api/sessions` 带 `X-Hermit-Index: epoch=<n>;building=<0|1>;phase=<summary|text|idle>;ready=<0|1>`；`/api/index/status` 给进度页。请求只查投影，不解析 transcript。端到端测试在 Playwright `globalSetup` 里用 sandbox token 轮询 `/api/index/status`，不靠 webServer 的无鉴权探测。
- **未落盘的新会话**：CLI 在 init 报出 id，prompt 送达才写 jsonl；客户端切到会话后会立刻自动拉 subagent 列表。活动 run 仍拥有该 id 时，`GET /sessions/:id/subagents`（含单个 agent）按"还没有"回答，不报 `session_missing`——落盘前的空窗是正常状态，不是错误。

### WebSocket `/ws`

- 连接后先收到 `hello` 快照：revision、活跃 run、待处理审批/问题、模型、遥测等。
- 之后是带序号的增量事件。客户端用快照整体替换，再用 `sessions` / 详情对账。
- 广播覆盖：run 状态、文本/工具/思考、审批与问题、目标与上下文、`sessions_changed`、`subagents_changed`、`devices_changed`、后台任务快照（含终态历史）。
- 客户端心跳 ping/pong；断线后重连并重新取快照。
- **会话 id 校验**：`run` / `interject` / `side_question` 的 `sessionId` 先查 transcript；查不到但活动 run 仍拥有这个 id 时（CLI 在 init 报 id、prompt 送达才落盘），用该 run 的启动目录继续。两者都没有才回 `session_missing`，并留一行带消息类型、id 与设备的服务端日志——被拒消息不进 transcript，这行日志是唯一线索。

### WebSocket `/ws/term`

- 独立通道，消息是终端创建/attach/输入/resize/detach/terminate 与输出/退出。
- **终端归创建它的窗口所有**：owner 是 `(deviceId, viewId)`，`viewId` 由页面放在 `sessionStorage` 并随 `/ws/term?view=` 传入。`hello`、`terminal_list`、`terminal_created` / `terminal_removed` / `terminal_exit` 只发给同 owner 的连接，其他窗口既看不到也 attach 不了。
- 关闭 tab 即 `terminal_terminate`，shell 立即回收；每个面板（底部 / 右侧工作台）独立，关掉某面板最后一个 tab 只收起该面板，再次打开按用户的开面板动作新建一个终端。手机没有底部终端，只在工作台里开终端。socket 断开时该 view 有短暂重连宽限（`HERMIT_TERMINAL_OWNER_GRACE_MS`，默认 30s），刷新可在宽限内 attach 回原 PTY，宽限到期回收该 view 的全部终端。
- **tab 按会话、按面板保存**：每个会话有自己的终端 tab（标题、cwd、顺序、所属面板），底部与右侧各自记录当前 tab。列表只存在本窗口的 `sessionStorage`：刷新保留；新窗口、应用重启不恢复面板开关与 tab，和面板本身一样。`?focus=1` 的新窗口清掉克隆的 `sessionStorage`，只显示对话，并生成新的 viewId，因此不会和源窗口共享终端 owner。应用重启后 PTY 随 server 退出，不靠本地记录重建。切换会话不杀 shell：原会话的 PTY 继续在后台运行，切回时重新 attach 并回放环形缓冲。工具列表的终端卡和 `⌃\`` 在工作台打开 tab，`⌘J` 和终端行「…」菜单始终是底部面板。
- 终端是窗口本地的便利工具，不参与多端同步；多端实时只覆盖会话与运行状态。

## 5. 运行模型

- **一个 run 一个 Query**：同一会话只允许一个 run；不同会话可以并行。
- **流式输入**：`prompt` 是 `AsyncIterable`，输入流保持 pending，才能在运行中 `setPermissionMode` / `setModel` / `setEffort` / `interrupt` / `getContextUsage`。
- **系统提示词**：默认与 Claude Code CLI 完全一致——`claude_code` preset 由 CLI 按模型渲染，Hermit 不维护副本；`none` 表示不传 `systemPrompt`；用户提示词以 `{ type: 'custom', prompt }` 替换。解析只发生在 `RunManager.start()` 调用 `startRun` 之前，之后按会话固化。细节见下文「系统提示词 binding」。
- **模型与推理等级**：会话里的选择只写 Hermit 自己的状态，不写 Claude Code 的 `settings.json`。每个会话在 `app-state` 记 `preferredModel` / `preferredEffort`（用户意图）与最近观察到的 `effort`（实际值），账号级 `config.json` 记 `lastModel` / `lastEffort` 供新会话沿用；设置页才直接编辑 Claude 配置。新 run 把 `effort` 作为 `query({ options })` 传入；运行中 `set_effort` 走 `applyFlagSettings({ effortLevel })`，并在切换时保留已有的 Ultracode。实际档位以 `getSettings().applied.effort` 为准，变化时广播 `effort_update`；重连靠 `RunSnapshot.effort`，非运行态靠 `SessionSummary.effort` / `preferredEffort`。`null` 表示 Hermit 不覆盖，交给 CLI 解析；`max` 只作为会话值发送，不落 Claude 配置。能力来自 init 的 `supportedEffortLevels`，发送路径不做 Hermit 侧收敛，第三方网关的映射、忽略或拒绝由 CLI 报告。
- **模型列表刷新**：能力列表按项目缓存，来源是 CLI init。Hermit 监听用户级 `~/.claude/settings.json`；外部编辑器改写后标记缓存过期并广播 `claude_settings_changed`，客户端对当前项目强制 warm，再经 `models_update` 更新界面。没有手动刷新入口，只有列表为空时保留「重新获取」；通过环境变量改的模型仍需重启服务端。
- **结束信号**：`result` 是唯一正常结束信号；随后发 `turn_end`，快照保留一段时间供重连。`--resume` 启动时 CLI 会先为上个进程遗留的后台通知补发一个 `result`（`origin: task-notification`、`num_turns: 0`、无 API 用时），那不是本轮结果：跳过它，等真正的 `result`。结果绑定了本轮、零模型往返、且不是本地命令回合时，才算请求被截断（`turn_no_reply`）；带 `local_command` 的是 CLI 自己执行的命令（`/compact`、`/cost`、`/goal clear`），零往返是正常完成。`/compact` 的成败看 `system/status` 的 `compact_result`，失败时 `turn_end` 带 `compact_failed` 和 CLI 的 `compact_error`。
- **后台任务**：后台代理、shell、监视在回合结束后仍持有进程，因此 run 不随 `result` 关闭。协议用 `background_tasks`（level 信号，含运行中与终态历史）与 `turn_pause` 表达；暂停中的会话按 CLI 的空闲语义处理，消息以 steer 进入同一进程。所有 `turn_end` 出口先落任务终态再广播。任务自然结束（`completed` / `failed`）会欠下 CLI 一次唤醒回合：通知在 CLI 内排队，而唤醒回合可能先做实际工作（大会话自动压缩实测 43s–205s）再出第一个帧，所以 run 的关闭条件是「唤醒义务已清偿」——真实回合开始（`message_start`、assistant 帧含 `<synthetic>`）或进程消失，不是一段静默时间。`stopped` 由 CLI 自己结算、不会产生唤醒回合，因此不欠唤醒，最后一个任务这样结束时走 3 秒短收尾关闭。计时器只是泄漏兜底：欠唤醒后 15 分钟没有任何进展才释放，且每收到一个非任务记账的帧就重新计时。进入暂停的回合若以失败 `result` 收尾，错误会保留到 run 关闭时随 `turn_end` 报告（守卫释放、进程消失或短收尾）；真实回合开始或新的 `result` 会取代它，用户中断不上报。压缩失败例外：它属于用户主动命令，会跨过唤醒回合保留到 run 关闭，后续压缩成功才清除。
- **任务来源合并**：Hermit 自己的 run 用 SDK 的 `task_started` / `task_updated` / `task_progress` / `task_notification` 与 `background_tasks_changed`；外部会话由 transcript 的工具结果与 `<task-notification>` 重建（回合中完成时通知以 queued command 形式出现，同样结算）。run 存活时，最新 `background_tasks` 里运行中的 `local_agent` 是子代理状态的权威：`/api/sessions/:id/subagents` 及详情直接采用该集合，transcript 重建只负责历史与外部会话。没有 live 记录、也没有父会话终态证据时，子代理 transcript 里的 `[Request interrupted by user]` 行本身是结束证据：即使当前 run 仍拥有该会话（暂停中），也按「已中断 · 结果未知」呈现，只有之后的 resume 才重新算运行中。父会话已有终态时以父记录为准——CLI 把被中断的后台任务结算成 `stopped`（内部 `killed`），此时显示「已停止」，marker 只解释那一轮被切断的原因。web 按 `taskId` 合并两份任务列表，带 `runId` 的 live running 记录压过没有 `runId` 的 transcript 终态；两者都有 `runId` 时按 run 先后，时间只作最后兜底。理由见 [decisions/2026-11-18-live-agent-status-authority.md](decisions/2026-11-18-live-agent-status-authority.md)。
- **侧边提问**：`/btw` 是独立的临时 SDK 会话（`persistSession: false`、无工具、单轮），不占主会话运行槽；主对话运行时拒绝侧问。右栏没有新建入口，只有历史遗留的 `sidechat` tab 还能继续使用。
- **会话引用**：用户消息可以带 `@[label](hermit-session:<id>)` 引用其他会话。run 在 `UserPromptSubmit` hook 里把被引用会话的有界快照作为 `additionalContext` 交给模型，不改写用户文本；一条消息最多 3 个不同会话、每个最多 64 KiB，快照只含用户与助手正文，不含工具调用。语法与上限在 `@hermit/protocol/session-reference`，组装在 `server/src/agent/session-reference.ts`；输入与气泡渲染见 [USAGE.md §3](USAGE.md#3-对话)。回复正文只认带会话 id 的两种地址（`hermit-session:`、loopback 上的 `/session/<id>`），其余本地锚点按文字渲染，不交给系统浏览器；会话标题、列表预览、搜索和导出把引用还原成 `@标题`。

### 系统提示词 binding

会话创建时把解析结果固化为 binding：`prompt-bindings/<sessionId>.json`，custom/append 的正文按 SHA-256 存 `prompt-blobs/<hash>.txt`。后续每轮、队列释放、`/clear`、fork、侧边提问都复用同一份文本，因此编辑或删除库条目不会改变已创建会话的字节，也不会让缓存前缀失效。取舍见 [decisions/2026-11-18-system-prompt-binding.md](decisions/2026-11-18-system-prompt-binding.md)。

- 已有会话只走「调用方 binding → 会话 binding → absent」，**永不回落到新会话默认**；只有 draft 使用 `config.json` 的 `defaultSystemPromptIds['claude-code']`。
- 没有 binding 文件的旧会话按 absent 处理，运行时保持 CLI 最小提示；binding 目录本身不可读时按损坏处理，不把所有会话静默当成 absent。
- fork 前先校验源 binding 的正文仍可解析（blob 存在且 SHA-256 匹配），否则在创建分叉前失败，避免生成一个首轮必然失败的会话。
- adoption 同步原子写 binding，写失败终止本次 run，但 binding 会留在内存里供下一次读取重试；在写入恢复前，该会话的读取报写失败而不是静默退回 absent。
- 删除会话会同时删除 binding，并在没有其他 binding 引用时回收 blob；内存中等待重试的 binding、binding 目录未能完整读取、或某个 binding 读取失败时都跳过回收，宁可留下无引用文件也不误删其他会话的提示词。
- 损坏或不可读的 binding 可通过 `DELETE /api/sessions/:id/system-prompt-binding` 清除，之后的发送不再因 binding 报错；但 SDK 默认把首轮系统提示词记录进 transcript 并在 `resume` 时原样复用，所以清除 Hermit 的 binding 不会改写已经记录过提示词的会话。
- 库与 binding 的读取、写入、校验都归 `PromptStore`，组合根创建唯一实例并注入 `RunManager`、hub、fork 与 HTTP API，不存在模块级单例。

## 6. 会话读取

- **读模型**：会话元数据、项目集合与搜索文本由 `read-model/` 在后台生成，HTTP 请求只查内存投影。冷启动先加载 `STATE_DIR/read-model.json`（元数据全部、搜索文本只含可见项目），再跑 Pass 1 补摘要、Pass 2 补正文；重启后列表立即可用。
- **标题**：显式标题（`custom-title` / `ai-title`）优先，两者都没有时才回退到第一条用户消息。回退在整份文件扫描结束后决定，不在读到首条用户消息时就写死——Claude Code 会在后面追加 `ai-title`，过早回退会把它挡掉。斜杠命令也算用户消息，且同一行有两种标签顺序（`<command-name>` 开头是终端处理的命令，`<command-message>` 开头是发给模型的技能命令），两种都要识别，否则技能开头的会话会落回「未命名」占位。技能开头的**新**会话，CLI 自己的首轮标题解析会把该行当作注入上下文而不发请求；Hermit 在 init 后按 init 的 `skills` 匹配技能名，用客户端原文拼出纯文本 seed 调 CLI 的 `generate_session_title`（`persist: true`），由 CLI 写入 `ai-title`，再经 `onSessionTitle` 重读该会话。只覆盖技能；非技能的 message-first 命令和技能别名不在范围。
- **可见性**：`listProjects()` 每次从当前 `loadConfig()` 重算 claimed/hidden/visibility，持久化的 `discoveredPaths` 只是候选，加载时重新过滤；symlink 拼写按 canonical 路径合并，hidden 不会以另一种拼写复活。持久化文件不保存 visibility/签名，只存 discoveredPaths；外部编辑 `HERMIT_CONFIG_FILE` 由 watcher 触发重算、广播与重写投影。
- **worktree 归并**：`SessionSummary.projectPath` 始终是真实 cwd，但项目分组先把 linked worktree 归到主仓库根，再应用手动合并。识别不跑 git：现存目录读 `.git` 文件里的 `gitdir:`（`<repo>/.git/worktrees/<name>`，worktree 内的 submodule 不归并），已删除目录按 `<repo>/.claude/worktrees/` 默认布局反推；普通仓库子目录和 submodule 不归并。`ProjectInfo.paths` 因此包含 worktree 拼写，`knownProjectPaths()` 继续授权真实 cwd；`mergedSources` 只列手动合并源，已删 worktree 进入 `missingPaths`，供新会话回退到主根。端点为 worktree 的旧 `projectMerges` 条目在读取和校验时忽略，否则会把整个主仓库并走。hidden 的 worktree 路径被忽略（删除 worktree 不升级为隐藏主仓库）；删除 worktree claim 只删 claim，不动主仓库的合并与未读；添加或恢复 worktree 会清主根 tombstone 并解除主根合并。手动合并的 `from` 不允许是 worktree（API 拒绝），`to` 会归一为主仓库。取舍见 [decisions/2026-11-23-worktree-project-identity.md](decisions/2026-11-23-worktree-project-identity.md)。
- **手动合并**：`config.projectMerges` 是单向、单层、多对一的项目归属覆盖（源 → 目标）。源不再作为项目出现，其会话、费用、搜索文本和归档归到目标；目标即使没有自己的会话或是未 claim 的 discovered 路径，也作为隐式根保留，hidden 目标则整组隐藏。`ProjectInfo.paths` 列出目标与所有源的已知拼写，sidebar/搜索按成员路径匹配；`ProjectInfo.mergedSources` 只列真正的合并源（含该源的所有已知拼写；`paths` 多于一条也可能只是 symlink/移动拼写，不能用来判断合并）。`SessionSummary.projectPath` 与执行 cwd 始终是真实路径，`knownProjectPaths()` 因此同时包含源，发送、resume、文件、git、扩展仍能工作。`ProjectInfo.missingPaths` 标出已不在磁盘上的源拼写：从源会话新建会话时优先沿用真实 cwd，原目录已删才回退到目标并明确提示。写入走 `POST /api/projects/merge|unmerge`，在配置锁内做 canonical 校验并拒绝链/环（tombstone 目标不可作为合并目标）；添加源为项目时清除其合并，删除或重命名合并源返回 `project_merged`，删除合并目标则在同一次锁内解除指向它的合并，让源恢复为独立项目而不是随目标一起隐藏。取舍见 [decisions/2026-11-18-project-merge.md](decisions/2026-11-18-project-merge.md)。
- **增量与对账**：transcript 变化走 `notifySessionsChanged(ids, { reparse })`；同一 id 多目录取 mtime 最新；60s 对账补齐丢失的 watcher 事件，删除文件立即移除条目。projects 根或单个项目目录不可读时跳过对应清理，不把临时故障当成删除；同一份字节连续失败到上限后不再重试，文件变化才恢复。正在运行的会话由 run manager 在 adopt 与 `turn_end` 刷新，watcher 默认不为它的每次写入重解析；唯一例外是投影里还没有这条会话——首条实质内容落盘时必须放行，否则侧边栏要等到回合结束（或手动刷新）才出现。
- **worker**：摘要与正文解析共享一个 worker 池；费用索引器在独立线程里另有解析池，避免与读模型争用同一个队列。读模型任务失败只 reject 并退避，不回主线程解析语料。
- 会话文件是追加式 DAG：每行有 `uuid` / `parentUuid`，`last-prompt` 记录叶子检查点，`compact_boundary` 切开压缩纪元，rewind/fork 留下被放弃的行。
- `parser.ts` 按 `last-prompt.leafUuid` 和父链重建当前活动分支；压缩边界会让之前的 checkpoint 失效。`store.ts` 只保留详情、fork 点与 goal 等读取。
- **增量解析**：文件只增长、上次停在行边界、尾部指纹一致时，从上次偏移续读，只消费新增行。出现压缩边界、rewind、切分支、截断/重写时回退全量。
- **缓存**：summary/detail 两级，按解析后对象的实际重量计费，有总预算；`invalidateSession` 清条目。`parseForIndex` 不读写这两级缓存，worker 内存不随语料放大。
- **分页**：`GET /api/sessions/:id?limit=` 返回末尾一页（默认 160，上限 400，可带 `maxBytes` 字节预算），起点对齐到回合；`before` 是下一页游标，游标失效返回 `reset: true`。客户端距顶约一屏半时预取，并按「视口上方至少一屏」连续补页（桌面 400 条 / 1 MB，手机 80 条 / 128 KB）。`?after=` 只追加新行，用于客户端增量校验。
- **每轮改动（只读 review）**：解析 `tool_result` 时读取同行 `toolUseResult.structuredPatch`，按回合折叠成 `TurnInfo.changes`；同一文件多次编辑合并为一行并累计增删行数。transcript 是唯一事实源——工作区可能已被后续回合或用户改过。Bash / MCP 没有结构化 patch，回合只标 `partial: opaque-tool`。子代理改动按启动它的 `tool_use_id` 归到父回合：读该 agent 的整份 transcript、按路径合并，后台完成或恢复后的后续编辑都算这次启动的工作，`TurnChangeSubagent.files` 直接带文件列表，详情请求不再解析子代理回合。主转录里的 `isSidechain` 行不计入主代理。`GET /api/sessions/:id/turn-diff?turnId&path[&agentId]` 主代理按该回合时间窗、子代理按整份 agent transcript 回读 hunk（`promptId` 会因回合中被注入的消息而变，不能当回合键；结果的归属走结果行 `promptId` → 回合，缺失时才落到当前回合）；它只匹配 transcript 记录过的文件，不读任意磁盘路径。卡片与侧栏共用这份 `TurnChanges`，暂存状态仍只来自 `git status`。侧栏对最新一个记有改动的回合再做一次差集：该回指标了 `opaque-tool`、且其已记录文件仍有未提交改动时，提示 `git status` 中不在本轮记录里的文件数，并可切到工作区；更早的回合或已提交的回合不比较，避免把后续改动算到它头上。

## 7. 状态目录

`~/.hermit-ai/`（`HERMIT_STATE_DIR` 可覆盖）的完整文件清单见 [OPERATIONS.md](OPERATIONS.md#2-数据位置)。`HERMIT_DATA_DIR` 可以单独把「用户数据」（项目、偏好、会话状态、附件）指到别处，用于 dev 共用正式数据；实例身份与运行状态仍留在 `STATE_DIR`。

## 8. 客户端

- React + Vite；`App.tsx` 只做编排，`state/` 持有 runs reducer、会话数据、布局、视图状态。
- **改动卡片与变更面板**：每个有文件改动的助手回合在末尾渲染一张卡片，标题打开右栏「变更」面板，hover 标题时统计行换成「在侧边栏查看 ↗」，右侧保留「查看变更」按钮；单文件回合只有标题行，标题直接显示文件名并 hover 预览该文件。卡片内只有列表底部的「再显示 / 收起」折叠。面板两档：本轮（轮次选择器 + 主代理/子代理 + 该回合 diff）与工作区（默认按轮次分组、未归因单列，也可切合并 diff）；阶段与暂存只作为文件行 badge。两档都是只读，不提供 stage / commit / 撤销。
- 窗口骨架是三层：44px 的 `.app-titlebar` 横跨整宽，左边 52px 的 rail（`.app-rail`）放主菜单，其余是一张右下各留 4px、四周投影的圆角卡片（`.app-card`）。会话侧栏、聊天、右栏、终端都在卡片内，靠背景色区分；rail 与标题栏共用 shell 底色。会话标题、侧栏开关、新建会话、面板开关都在标题栏里；标题栏用两条短竖线在视觉上切成三段，分别落在主侧栏右边缘和辅助侧栏左边缘（`.titlebar-edge` 与 `.app-titlebar-panel::before`），宽度跟着面板拖动走。会话标题与对话区左边缘对齐，只有收起主侧栏时才往左靠。右栏的 tab bar 用 `createPortal` 挂进标题栏预留的 `.app-titlebar-panel`，所以它和会话标题同一行，不再自画 header。
- 最大化不是「占满工作区」而是「占满窗口」：右栏和终端最大化时都 `position: fixed; inset: 0`，盖住 rail 和标题栏，自己的 tab bar 变成窗口 chrome——高度 44px，左边留 macOS 红绿灯的 `--traffic-light-inset`、右边留 Windows 标题按钮的 `--titlebar-controls-width`，中间用 `.panel-bar-divider` 短竖线把窗口控件和面板自己的按钮分开，整条 bar 是拖拽区。最大化期间右上角只留一个还原按钮，标题栏、rail、侧栏和被盖住的面板用 `visibility: hidden` 退出焦点与无障碍树（`display` 会丢布局，还原时要落回原位）。桌面壳的右栏靠 `z-index` 抬出卡片的层叠上下文才盖得住标题栏。
- 手机（≤860px 且 `pointer: coarse`）渲染独立的 `.mobile-shell`，不复用桌面 rail/标题栏：底部四个目的地是会话、扩展、用量、设置；会话列表是根页，对话、设置分区和远程连接是推入页（推入页隐藏底栏）；右栏仍复用原组件，作为全屏面板；终端只在这个面板里开，没有底部终端。四个主界面可左右滑动切换相邻界面（顺序取自 `TABS`，首尾只回弹），四个界面是同一条滑轨上的列，拖动时相邻页面（含它自己的加载状态）从第一帧起就跟着手指移动；切换只替换当前历史项，主界面上的系统返回停在当前 tab，不跳回会话。弹窗、动作面板、图片/文件预览与下拉菜单共用一层浮层历史守卫（`utils/overlayBack.ts`），返回只关闭最上层；进入新页面时先收起浮层，守卫不会被压在新页面下面。手机上「远程连接」只从设置进入，并以只读的手机视图展示；设备管理留在电脑，唯独「退出这台设备」（撤销自己的配对）由 App 发起。
- 会话缓存跑在 Web Worker 里的 IndexedDB：先画缓存，再用 `?after=` 增量校验；只缓存末尾一页，剥离运行态。
- **地址栏是当前视图的序列化**：`/session/:id` 是会话，`/settings`、`/costs`、`/extensions`、`/remote` 是并列的整页视图。进入和离开都同时改 `view` 与 URL，刷新落回同一页；离开设置页（含 Esc）会写回会话路径。
- 本窗口内，主侧栏的宽度与开合、辅助侧栏的宽度属于窗口：切换会话不改动框架。辅助侧栏的开合 / 最大化与底部终端的开合 / 高度按会话记，切回会话恢复它自己的状态，从未调整过的会话沿用最近一次尺寸。滚动位置只存在内存。
- 桌面壳通过 `contextBridge` 暴露 `hermitDesktop`（通知、角标、打开会话、菜单命令）；浏览器自动缺席并回退到 Web Notification。打包版不提供开发者工具：View 菜单不列该入口，`webContents` 也关闭 `devTools`；未打包的 dev 壳两者都保留。页面没有自己处理右键时，有选区只弹原生 Copy 一项；页面 `preventDefault` 的自定义菜单不受影响。
- **应用更新由主进程独占**：main 检查 feed、下载、校验并调用 Squirrel.Mac；renderer 只通过 `hermitDesktop.update` 取状态和发起动作，不能指定 URL 或版本。提前停止 server 的退出交接复用桌面壳的 `before-quit` 流程；状态机、feed 与发版见 [DESKTOP-UPDATE.md](DESKTOP-UPDATE.md)。
- iOS/Android 壳通过 `window.hermitMobile` 暴露扫码、令牌、打开连接页、主题、回前台等能力；Web 用 `web/src/mobile.ts` 做能力检测，没有桥时全部 no-op。平台差异只放在桥方法或原生实现里，不在 Web 里按 UA / iOS / Android 分叉。
- 布局分支只有 `MOBILE_QUERY`（≤860px 且 `pointer: coarse`）；手机浏览器与两端原生 App 共用 `MobileShell`。iPad 横屏 1194px 仍走桌面布局，改响应式时要单独看这个场景。

## 9. 平台分层

| 层 | 位置 | 负责 | 改动影响 |
| --- | --- | --- | --- |
| 共用执行与协议 | `server/`、`packages/protocol` | 会话执行、权限、广播、REST/WS | 所有客户端 |
| 共用 Web UI | `web/src/` | 业务界面、状态、样式；桌面 `AppShell`、手机 `MobileShell` | 浏览器、macOS App、iOS/Android App |
| 手机 Web 布局 | `MobileShell`、`styles/mobile-shell.css`、`isMobile` 分支 | 手机根页、推入页、底栏、滑轨、触控目标 | 手机浏览器与两端原生 App |
| macOS 壳 | `desktop/` | 窗口、托盘、原生通知、Dock 角标；打包版内置 `web/dist` | 只影响 macOS App |
| iOS/Android 壳 | `app/ios/`、`app/android/` | 扫码、令牌、返回、回前台、文件选择、系统栏、主题、启动图 | 只影响对应原生 App |

判断一次改动：

1. 执行、会话、权限语义 → `server/` + `packages/protocol`。
2. 界面、布局、状态 → `web/`；桌面布局 `AppShell`，手机布局 `MobileShell`，不另起前端。
3. 浏览器做不到的能力 → 桥契约 + `app/ios` / `app/android`；桥变更同时改两端与 [MOBILE-APP.md](MOBILE-APP.md)。
4. 只有 macOS 窗口、托盘、通知、角标 → `desktop/`。
5. 平台判断：布局用 `MOBILE_QUERY`，原生能力用 `hermitMobile`，桌面能力用 `hermitDesktop`；不按 UA 分叉。

发布与验证：

- Web 由 server 下发，手机 App 重新加载即可；macOS App 内置 `web/dist`，要重新打包；原生壳改动才重装 App。
- Web 改动至少验证桌面、窄窗、手机浏览器、iOS/Android；原生能力改动要真机或模拟器。
- 安全区只消费 `--safe-*` / `--hermit-inset-*`；`position: fixed` 在 `.mobile-swipe-track` 内必须 portal 到 `body`。
- 偏好：账号级（项目顺序、置顶顺序、项目会话排序方式与手动顺序、分区分组与顶层块顺序、模型、推理等级、权限模式回退值、快捷键）存服务端并广播；已有会话的权限模式由 `app-state` 按会话保存，见 [CLI-PARITY.md](CLI-PARITY.md#2-执行权限与提示词)；设备级（语言、外观、详细程度、通知、数字键目标）存各端 `localStorage`，服务端只作新设备首次 seed。侧栏布局只经 `POST /api/preferences/sidebar` 的单容器命令写入，PATCH 拒绝 `pinnedOrder`、排序方式、项目会话顺序与分区字段；跨容器拖拽由客户端先提交 move、再提交目标容器的 reorder（置顶先走 pin），每条命令仍只改一个容器；顶层块拖动写 `reorder-blocks`，同一条命令原子更新块顺序与分区的相对顺序；快照带 `preferencesRevision` 和进程级 `preferencesEpoch`，客户端丢弃旧 revision，并在命令在途时推迟外部快照。完整作用域见 [CSS-ARCHITECTURE.md §4](CSS-ARCHITECTURE.md#4-偏好存储)。
- 通知：macOS 走 Electron 原生通知，浏览器走 Web Notification；能力按 `native` / `web` / `unsupported` 三态检测（`web/src/notify.ts`），手机 App v0.1 没有系统通知通道，设置页隐藏该项、测试只响提示音。

专题索引见 [docs/README.md](README.md)。
