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
- **状态归属**：当前会话、面板开关、右栏与终端标签、滚动位置是窗口本地（`sessionStorage`）；草稿是应用级（`localStorage`），新窗口与重启都不继承面板布局。Dock 角标由服务端未读、待处理与外部等待集合派生。**未读/已读是服务端 `app-state`**，多窗口、手机与桌面共用一份：会话结束时若没有可见页面正在读它，服务端写 `unreadAt`；任一页面打开即清除。外部等待的提醒层同样由服务端记住：可见且聚焦的页面打开会话时按当前 episode 写 `waitingAck`，只压掉侧栏点、角标、标题计数与后续的等待通知，会话内的等待状态保留；CLI 状态变化后再次阻塞是新 episode，会重新提醒。外部 CLI / Claude Desktop 的一轮由 `external-turn-tracker` 根据 `~/.claude/sessions/<pid>.json` 与 transcript 的 `turn_duration` 判定：只有 registry 行仍存活、离开 busy、轮次有内容、未被中止，且轮次结束行的 entrypoint 可识别为交互 writer 时才写未读。真实终端 CLI 的结束行写 `sdk-ts`，完成提醒目前不覆盖它（已知缺口）。死 pid 留下的行按进程消失处理，不报完成。没有 `turn_duration` 的 writer（Claude Desktop）以 transcript 静默 1.5 秒后的 idle 行确认完成。registry 阻塞在输入或权限类提示（`input needed`、`permission prompt`、`sandbox request`、`worker request`、`goal proposal`）3 秒后广播需要用户，`dialog open` 只更新状态。真实 CLI 也写 `sdk-ts`，靠控制终端（tty）识别为交互式：异步 `ps -A -o pid=,tty=` 按 `pid:startedAt` 缓存，有 tty 的 SDK / 未知来源行按 `terminal` 处理；无终端的 SDK 行（含 Hermit 自身）不参与。死 pid 留下的行不套用 tty 结论，仍按进程消失处理。服务端无法知道用户是否已在终端里读过。`config.json` / `state.json` 的跨进程读改写走 `<file>.lock`，死进程的锁可回收，活进程的锁即使超过时限也不会被抢占；多个实例显式共用同一数据目录时不会互相覆盖。草稿按会话拆成单键，避免多窗口整表读-合并-写互相覆盖。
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
- **列表增量同步**：`GET /api/sessions?compact=1` 返回侧栏摘要（省略 `context`/`goal`/`lastTurnId`，`preview` 截到 80 字），不带 `compact` 仍返回完整摘要；响应头 `X-Hermit-Sessions-Revision` 与广播 revision 同源。`POST /api/sessions/changes` 接收 `{ ids }`（最多 500 个，去重），返回 `{ revision, sessions, removed, projects }`，其中 `removed` 是本次不在列表里的 id，`projects` 是同一修订的侧栏项目列表；响应 `Cache-Control: no-store` 并带 `X-Hermit-Index`。`GET /api/sessions/:id` 始终返回完整详情。列表、增量与详情摘要的 `activity` 在 live Hermit run 期间由服务端 `SessionActivity` 覆盖 transcript 推导值，暂停或等待唤醒的会话也能显示当前步骤。
- **未落盘的新会话**：CLI 在 init 报出 id，prompt 送达才写 jsonl；客户端切到会话后会立刻自动拉 subagent 列表。活动 run 或 Hermit 的会话起点记录仍拥有该 id 时，`GET /sessions/:id/subagents`（含单个 agent）按"还没有"回答，不报 `session_missing`——落盘前的空窗是正常状态，不是错误。run 被运行时命名 session id 时，Hermit 在 `state.json` 记下后端、目录、首个提示词的标题与开始时间；transcript 还没被读模型列出时，`GET /sessions` 补上这条记录，`GET /sessions/:id` 与置顶/未读等响应使用同一个判定并返回合成摘要加空条目，transcript 进入列表后以同 id 去重并取代记录。删除时以磁盘上是否有 runtime transcript 区分：有文件走运行时原生删除，没有文件才只清 Hermit 的记录与提示词绑定。无 transcript 的残留记录续聊时，支持预置 session id 的 harness 用同 id 开启新会话，其余 harness 清掉记录并拒绝。`/clear` 换 id 后清掉旧 id 的起点字段。

### WebSocket `/ws`

- 连接后先收到 `hello` 快照：revision、活跃 run、待处理审批/问题、模型、遥测等。
- 之后是带序号的增量事件。客户端用快照整体替换，再用 `sessions` / 详情对账。
- 广播覆盖：run 状态、文本/工具/思考、审批与问题、目标与上下文、`sessions_changed`、`subagents_changed`、`devices_changed`、后台任务快照（含终态历史）。
- **目标状态同步**：slash 目标命令（Claude）派发被接受后，服务端为会话建立 pending（`RunSnapshot.goalPending`、`hello.goalPending`、`RunSnapshot` 省略旧 `goal`），广播 `goal_state {pending:true, hasGoal:false}` 清掉旧目标；pending 期间只有与命令一致且 `goalRevision` 超过派发基线的新 transcript 行（或一致的 live `onGoal`）才确认，确认与所有非 pending 的权威变化都成对发送 `goal_state {pending:false, hasGoal:true, goal}` + 同值 `goal_update`。目标读取使用独立的轻量增量缓存（只消费完整行、保留半行尾缓冲、LRU/字节预算），不读写 detail/transcript 的增量状态；`undefined` 不覆盖已确认缓存，文件截断/改写/compact/分支改道回退一次全量流式解析；cache 代次变化时 pending 重锚到基线 0。viewing 切换时校对 summary/文件版本，pending 只发 pending 帧，非 pending 无当前权威值发 `hasGoal:false`（不泄漏旧缓存），native（Codex）不发缓存帧。客户端等待权威刷新时 selector 不显示旧 goal；fresh detail 携带请求时的连接代次与 `goalEpoch`，被更新的目标帧作废；提交时按会话自身运行时能力（能力列表未加载时不把非基线运行时当 slash，不使用草稿回退）决定是否写入，原生 detail 永不写目标、也不作废 `goal-restore`（`goal-restore` 只受期间 live 目标帧/确认作废）；启动校对首次发现权威目标也成对广播 `goal_state` + 同值 `goal_update`。空 `/goal` 在 UI 与服务端所有派发路径均以 `goal_condition_missing`/提示拒绝。运行中清除目标固定发 `/goal clear`，不消耗草稿、不硬停；活跃非 paused slash 目标循环中的用户输入由服务端提升为 `now` steer，确认 active 后按序释放此前排队项。
- **按会话订阅（opt-in）**：`client_state` 可带 `viewingOnly: true`。服务端只把当前查看会话的 run / 会话帧发给该连接（文本与工具增量、目标、上下文、后台任务、子代理事件等），审批与问题卡片仍作为全局决策帧广播；本连接发起的 run 在切换会话后仍继续推送（尚未落盘的 draft 靠预分配的 run id 在首帧前归属本连接，`run_removed` 时清理；interject 只认领服务端实际返回的 run，不认领请求里的 `runId`）。全局帧（`sessions_changed`、`devices_changed` 等）继续广播。切换到有活动 run 的会话时补发一次 `run_snapshot`（只含该会话的 live run；客户端与已有状态按 item id 合并 items 并保留前置 items 与本地标记，快照未携带 `tasks`/`permissions`/`questions`/`approvals`/`aborted`/`context` 时保留已有状态，避免有界事件日志重放把状态清空）；重复上报同一会话不重发。服务端快照始终带起始提示词 `seedItems`，并携带事件日志之外维护的当前 `tasks`、待处理卡片、成本、`aborted` 与最近一次 `context_update`，即使有界事件日志已裁掉最早的事件。不带 `viewingOnly` 的旧客户端收到全部帧，旧服务端忽略该字段。帧范围在 `server/src/ws/session-scope.ts` 按 `ServerMsg['type']` 穷举分类，新增帧类型必须同时决定其范围。
- **会话活动摘要**：`RunManager` 从 live run 事件流派生轻量 `SessionActivity`（工具、思考、回复，以及 `waiting` 的 `user` / `model` / `background` / `resume`），不推送全量 item/token 流。`Hub` 以全局 `session_activity` 帧广播变化：普通步骤按会话约 1.2 秒节流合并，相同签名去重；进入等待、清空或结束时立即发送，连接关闭时清理定时器。`SessionSummary.activity` 供列表、增量与详情追赶；客户端只对本连接发起的 run 用本地派生活动覆盖（快照或重连带来的其他窗口 run 不算），其余用服务端活动。活动帧不推进列表 revision：客户端按请求开始时的活动时钟记录请求期间到达的帧值，全量/增量合并后用它覆盖响应里的旧活动（包括清空）。
- 客户端心跳 ping/pong；断线后重连并重新取快照。`hello.revision` 是列表权威：客户端记录已应用的 revision，丢弃过期响应并重试；revision 回退时重置已应用 revision 与本地 overlay。
- **会话 id 校验**：`run` / `interject` / `side_question` 的 `sessionId` 先查 transcript；查不到但活动 run 仍拥有这个 id（CLI 在 init 报 id、prompt 送达才落盘）或 Hermit 的会话起点记录存在时，用该会话的启动目录继续。都没有才回 `session_missing`，并留一行带消息类型、id 与设备的服务端日志——被拒消息不进 transcript，这行日志是唯一线索。

### WebSocket `/ws/term`

- 独立通道，消息是终端创建/attach/输入/resize/detach/terminate 与输出/退出。
- shell 的 locale 始终是 UTF-8：沿用启动环境里已有的 UTF-8 locale（`LC_ALL` > `LC_CTYPE` > `LANG`），缺失或不是 UTF-8（如从 Finder 启动时 launchd 不给 `LANG`）时回退 `en_US.UTF-8`，避免分页器等程序在 C locale 下把中文按字节拆开或转义成乱码。
- **终端归创建它的窗口所有**：owner 是 `(deviceId, viewId)`，`viewId` 由页面放在 `sessionStorage` 并随 `/ws/term?view=` 传入。`hello`、`terminal_list`、`terminal_created` / `terminal_removed` / `terminal_exit` 只发给同 owner 的连接，其他窗口既看不到也 attach 不了。
- 关闭 tab 即 `terminal_terminate`，shell 立即回收；每个面板（底部 / 右侧工作台）独立，关掉某面板最后一个 tab 只收起该面板，再次打开按用户的开面板动作新建一个终端。手机没有底部终端，只在工作台里开终端。socket 断开时该 view 有短暂重连宽限（`HERMIT_TERMINAL_OWNER_GRACE_MS`，默认 30s），刷新可在宽限内 attach 回原 PTY，宽限到期回收该 view 的全部终端。
- **tab 按会话、按面板保存**：每个会话有自己的终端 tab（标题、cwd、顺序、所属面板），底部与右侧各自记录当前 tab。列表只存在本窗口的 `sessionStorage`：刷新保留；新窗口、应用重启不恢复面板开关与 tab，和面板本身一样。`?focus=1` 的新窗口清掉克隆的 `sessionStorage`，只显示对话，并生成新的 viewId，因此不会和源窗口共享终端 owner。应用重启后 PTY 随 server 退出，不靠本地记录重建。切换会话不杀 shell：原会话的 PTY 继续在后台运行，切回时重新 attach 并回放环形缓冲。工具列表的终端卡和 `⌃\`` 在工作台打开 tab，`⌘J` 和终端行「…」菜单始终是底部面板。
- 终端是窗口本地的便利工具，不参与多端同步；多端实时只覆盖会话与运行状态。

## 5. 运行模型

- **多运行时**：会话创建时绑定一个后端（`app-state` 的 `sessions[].backend`，缺省 Claude Code），终生不变。`RunManager` 只持有 `StartRun`，经 `agent/registry.ts` 按后端分派；它、hub 与 HTTP 都不 import 后端模块。每个后端自己决定进程形态、事件翻译、审批回话与中断方式。取舍见 [decisions/2026-11-30-session-runtime-binding.md](decisions/2026-11-30-session-runtime-binding.md)；harness 的声明形状（开放运行时 id、技能与输入画像、读模型、通用扩展容器、连接生命周期）见 [decisions/2026-12-01-harness-contract.md](decisions/2026-12-01-harness-contract.md)。本节其余内容描述 Claude Code 这一实现。
- **注册契约**：`registerHarness({ backend, features, builtinPrompts, availability, startRun, transcript, scan, rootReadable, hasSession, transcriptFile })` 是必需项；`builtinPrompts` 按展示顺序列出该运行时的内置系统提示词 id 与解析方式，第一项是新会话默认，服务端白名单、默认值与会话摘要都从注册表派生。`availability()` 也是必需项，返回 `{ available, reason? }`：`/api/backends`、输入降级与预热读同一份事实，同步廉价（只做 PATH / 文件存在性检查），`reason` 只给服务端诊断、不进 wire 也不直接展示。`subagents`（读侧子代理）、`warmCapabilities`（无回合预热模型/命令列表）、`effortLevels`（该运行时固定接受的推理档词汇，缺省由模型目录决定）、`permissionModes`（该运行时能跑的权限模式）与 `goalControl`（`slash` 表示目标只是对话内命令，`native` 表示运行时自己开续跑回合）可选；读侧由 `readModel.forkCut` 声明消息级分叉的切点（`chainUuid` 或 `turnId`，缺省 `chainUuid`）。扩展是另一张注册表：每个后端在 `server/src/extensions/` 注册一个 `ExtensionProvider`，路由按 `backend` 取 provider；provider 用 `modules` 与 `actions` 声明自己真正有的页面与写操作，未实现的入口不显示、显式调用被拒绝，不维护第二份后端清单。provider 同时产出 `moduleViews`：每个模块带 `id/label/kind/items/actions/source/generatedAt/stale/error` 与可选 groups，item 是按 `kind` 判别的联合，未知 kind 落到有形状的 `GenericExtensionItem`；声明了但行要按需读取的模块带 `lazy: true`，Web 切到该 tab 才经 `GET /api/extensions/module` 取行，运行时没有该方法时模块被移除而不是画空壳。写侧由 provider 的 `toggle` 与 `configWrite` 声明：Codex 技能启停走 `skills/config/write`，插件启停走 `config/batchWrite`（`plugins.<id>.enabled` + `upsert`，与设置页共用串行写队列和用户层版本校验），设置页的顶层标量走一次 `config/batchWrite`（锁内重读版本、`expectedVersion` 冲突不覆盖、写后失效清单与扩展缓存并广播）；未实现的写入口不显示、显式调用被拒绝。插件详情（`plugin/read`）与技能 `SKILL.md` 都按需读取，列表不预取。`modules` 与 `claude`/`codex` 旧 payload 保留到兼容窗口结束。Web 只按模块 kind 选页面，不出现 backend 分支，模块缺失时不画空壳。
- **能力位**：`BACKEND_FEATURES` 只登记有入口开关的能力。每个能力位在 `server/src/agent/feature-contract.ts` 登记消费点与各后端的实现入口；契约测试核对源码里仍有这些标记，声明了却没有实现的后端会让测试失败。读侧形状、能力列表驱动的选择器与按事件渲染的卡片不占能力位。
- **会话操作**：改名、删除与分叉走各运行时自己的原生操作（Claude 的 SDK 调用、Codex 的 `thread/name/set` / `thread/delete` / `thread/fork`），入口由能力位收窄，服务端在 `claude/session-actions.ts` 按会话后端分派。归档是 Hermit 的 `app-state`，不移动运行时的文件。计划批准只把已批准的计划转成下一回合输入，不伪造运行时的审批卡。
- **Codex 执行连接**：每个 Codex 会话一条常驻 `app-server` 执行连接，跨回合复用，不跨会话共享；清单、设置、扩展与模型预热共用另一条常驻操作连接（spawn 在用户主目录，项目层由每个 thread 的 cwd 决定）。运行时的 writer lock 只属于加载该 thread 的进程，所以改名、删除、分叉与 `thread/resume` 都走持有该 thread 的那条连接；`thread/fork` 之后的新 thread 也登记为源连接的别名，标题写入与首回合复用源进程。会话正在运行时拒绝并发操作。没有进行中的回合与后台终端、且空闲满 60 秒才关闭会话连接并释放 writer lock，之后外部 `codex exec resume` 才能接管同一 thread；连续回合间隔小于 60 秒不会重建。连接崩溃或服务端重启不接管进行中的回合：立即以 `turn_end` 结算，下一条消息用新进程 `thread/resume`；二进制或版本指纹变化只在空闲时重建，`config.toml` 被外部改写只清缓存。回合结束后后台任务仍在跑时，`RunManager` 用独立的 `taskOwners` 映射让该 run 的任务源仍可按会话列出与停止，直到任务结算并清理。原生目标循环期间，run 跨运行时自动开的回合存活，间隙也保留连接与 thread 槽位；后续回合不经过 Hermit 的 `turn/start`，所以运行中改模型、推理档或权限要通过 `thread/settings/update` 写到 thread。取舍见 [决策](decisions/2026-12-02-codex-resident-connection.md)。
- **Codex 原生目标**：`/goal <条件>`、`/goal resume`、`/goal clear` 转成 `thread/goal/{set,clear}`，不发给模型。设置条件时 run 照常回显这条提示词，live 视图立即把它显示为用户气泡（与 Claude 的 `/goal` 行一致；run 快照会重放，目标停止后没有 transcript 行随 run 消失）；`resume`/`clear` 是运行时的控制动作，不进会话。运行时自动续跑的回合不结束 run，只有目标完成、暂停、清除或失败才 `turn_end`；循环中插话直接下发，间隙则用该消息自己的 `clientUserMessageId` 开新回合，不走队列。暂停或中断先把目标在本地与运行时都置为 paused，再结算 run。`status: "blocked"` 映射为 `paused: true, blocked: true`（保留 `reason`），其它非 active 保持 paused，不伪造 failed/usageLimited/budgetLimited。打开会话时 `GET /api/sessions/:id/goal` 走共享操作连接读回（不加载 thread、不占 writer lock），live `goal_update` 优先；rollout 的 `readGoal` 返回 `undefined`，避免把运行时已清除的目标读回来，完成快照只用于「目标已达成」notice：rollout 顶层 `response_item` 无条件记录调用 `call_id -> {name, namespace}`，只有关联到 `namespace:"goals"` + `name:"update_goal"`（或旧名 `tools.update_goal`）的输出才解析，支持 `function_call_output` 字符串 JSON 与旧 `custom_tool_call_output` 数组，状态校验后每个 payload 只处理一次。目标会话没有用户消息也算有内容，标题回退到 rollout 里的目标条件。结束循环前用 `thread/read` 向运行时确认没有在途回合；有回合就等 `turn/completed`，不靠「没收到通知」判断。
- **一个 run 一个 Query**：同一会话只允许一个 run；不同会话可以并行。
- **流式输入**：`prompt` 是 `AsyncIterable`，输入流保持 pending，才能在运行中 `setPermissionMode` / `setModel` / `setEffort` / `interrupt` / `getContextUsage`。
- **系统提示词**：默认与 Claude Code CLI 完全一致——`claude_code` preset 由 CLI 按模型渲染，Hermit 不维护副本；`none` 表示不传 `systemPrompt`；用户提示词以 `{ type: 'custom', prompt }` 替换。Codex 没有同名 preset，内置项是「内置默认」，由驱动不传 `baseInstructions` / `developerInstructions`，custom 与 append 分别走这两条通道。内置项由各 harness 声明，`/api/backends` 的 `builtinPromptIds` 把列表交给客户端，Web 按 id 显示、按三语查标签，未知 id 回退显示 id，不判断 backend 名。解析只发生在 `RunManager.start()` 调用 `startRun` 之前，之后按会话固化。细节见下文「系统提示词 binding」。
- **模型与推理等级**：会话里的选择只写 Hermit 自己的状态，不写 Claude Code 的 `settings.json`。每个会话在 `app-state` 记 `preferredModel` / `preferredEffort`（用户意图）与最近观察到的 `effort`（实际值）；账号级 `config.json` 的 `lastBackend` / `lastSelection` 按运行时记住「上次创建会话时的选择」，会话内切换模型或档位不更新，只有新建会话拿到 id 后才写一次，`lastModel` / `lastEffort` 仅保留给旧客户端并同步 Claude Code 那一条。新草稿读 `lastBackend`（按本机可用运行时校验），再读 `lastSelection[backend]`（模型按列表、档位按该模型声明的 `efforts` 校验；未显式选择模型时按运行时默认模型行声明的档位校验，失效时回退默认模型 / `defaultEffort` / `null`）。设置页才直接编辑 Claude 配置。新 run 把 `effort` 作为 `query({ options })` 传入；运行中 `set_effort` 走 `applyFlagSettings({ effortLevel })`，并在切换时保留已有的 Ultracode。实际档位以 `getSettings().applied.effort` 为准，变化时广播 `effort_update`；重连靠 `RunSnapshot.effort`，非运行态靠 `SessionSummary.effort` / `preferredEffort`。`null` 表示 Hermit 不覆盖，交给 CLI 解析。档位名由模型自己声明：`ModelInfo.efforts` 是首选字段（有序、可带 harness 自己的名字），`supportedEffortLevels` / `supportsEffort` 只留给旧客户端；`efforts: []` 表示明确不支持，缺省表示未报告。Hermit 不做档位映射，字符串按运行时的 token 规则原样交给运行时；Claude Code 只接受自己声明的五档，未声明词汇的运行时接受目录里的任意合法 token，映射、忽略或拒绝由 CLI 报告。
- **模型列表刷新**：能力列表按项目、按后端缓存，共享实现在 `server/src/agent/capabilities.ts`，不 import 任何 harness SDK。缓存文件带 `schema` 版本；读到旧格式时把只有目录的旧键归到 Claude Code，并把旧模型的 `supportedEffortLevels` / `supportsEffort` 补成 `efforts`，随后回写一次，无法识别的条目单独丢弃而不清空整个缓存。harness 可以声明无回合预热：Claude Code 读 SDK init，Codex 在常驻操作连接上读 `model/list`。服务端启动后经注册表对每个项目预热所有可用的运行时，一个运行时失败不会影响其他运行时或项目。Hermit 监听用户级 `~/.claude/settings.json`；外部编辑器改写后标记缓存过期并广播 `claude_settings_changed`，客户端对当前项目强制 warm，再经 `models_update` 更新界面。没有手动刷新入口，只有列表为空时保留「重新获取」；通过环境变量改的模型仍需重启服务端。
- **输入归一**：`server/src/agent/input.ts` 是草稿变成运行时输入的唯一入口；`RunManager` 在直接发送、插话、队列释放与「立即发送」前都只调这一处，不按 backend 名分支。共享语法全局固定：`/` 是命令与技能面板，`@` 是文件与会话；未知 token 原样留在文本里，从不报错。各运行时的差异由 `Harness.input`（`InputProfile`）声明：命令是否只在行首、技能符号与一次能识别几个、技能以文本 token 还是原生 item 送达、`@` 是否内联内容、会话语义走 `UserPromptSubmit` hook 还是用户文本里的上下文块、额外的原生别名（如 `$`）。`/` 面板与扩展页读同一份 `SkillRef` 清单，服务端把 Hermit 自己的动作（`/compact`、`/goal`）按能力位并入命令列表，未声明能力位时不出现、发送也被同一道检查拦下。Codex 的技能以 `{ type: 'skill', name, path }` 结构化下发并从句子里移除对应符号，Claude 保持原文交给 CLI 解析；`$` 只在声明了原生别名的运行时生效，`$HOME` 这类不在清单里的名字保持文本；`#`、`!`、`:` 没有全局语义。
- **技能 / 命令清单**：`server/src/agent/inventory.ts` 是技能与命令清单的唯一读取点。每个后端注册一个 `InventorySource`；只有 Codex 的 source 调 `skills/list` 与 `mcpServerStatus/list`，前者按 `cwds` 一次查询整机项目集，两者共用常驻操作连接。扩展页读整机 scope（backend + 项目目录集合），`/` 命令面板与 `/api/capabilities` 读 backend + cwd 的项目 scope；两者共用同一清单服务与 `SkillRef`，不各自缓存，切会话也不会改到扩展页的快照。Claude 的运行时技能名来自 SDK init 消息并写入能力缓存，扩展页仍走文件扫描展示管理信息，两者共用 `SkillRef`（名字 + 路径）但语义分开。快照按二进制/版本/主目录指纹持久化到 `STATE_DIR/inventory.json`；冷启动先返回上次投影，再在后台刷新；运行时推送（`skills/changed`、MCP 启动状态）、技能目录 watcher 与写操作结果触发失效，刷新失败保留旧列表并标 `stale`，只有第一次读取等待运行时。MCP 状态是独立的 live section，技能先返回，MCP 后台读取后合并；手动刷新（`refresh=1`）会等两段都完成后再返回。MCP 失败只填 `mcpError`，不把技能标成 `stale`；技能刷新失败时保留刷新期间已合并的新 MCP 行。扩展页的手动刷新按模块（`refresh=1&module=…`）：Codex 只重读被刷新的一段，不重启另一段；`stale` 与 `error` 也按模块独立。Codex 的技能启停通过运行时的 `skills/config/write` 写入用户配置，成功后失效技能清单。插件清单不在清单 store 里：它是扩展容器的懒加载模块，切到 tab 才读 `plugin/installed`（旧运行时回退带 `marketplaceKinds` 的 `plugin/list`），按 marketplace 分组展示，详情按需读 `plugin/read`，开关写用户配置的 `plugins.<id>.enabled`；读写都带 60 秒缓存，启停后显式失效；超时或失败保留上次结果并标 `stale`/`error`。Claude 的整机扩展容器另持久化到 `STATE_DIR/extensions.json`（带 config root/home 指纹），冷启动先画出上次容器，再在后台重扫；设置页的 Codex 配置走同一个 provider 与常驻连接，不触发整页重扫，写入只改配置并按需失效清单。Codex 的 MCP 管理只针对用户层已有条目：列表时用一次 `config/read`（`cwd: null`）取基础用户层，把运行状态里没有的自建条目补成行，行上只放名称、启用与传输，配置不写进清单或持久化投影；开关、编辑与卸载按需读回条目，凭据在响应里统一显示为 `[redacted]`，写回时未改动的占位值从原配置还原，整对象 `replace` 保留未知键。读取、写入与版本校验都在 `enqueueConfigWrite` 队列内完成，带用户层 `filePath` 与 `expectedVersion`；写入后尽力 `config/mcpServer/reload`，有执行中的回合或后台任务时跳过，失败不回滚已保存的配置。
- **选择器结构**：表头左侧是草稿的运行时 logo 分段控件，按 `/api/backends` 的可用列表渲染，不按 backend 名分支：可用运行时不超过 4 个时全部平铺；超过 4 个时只显示 `pinnedBackends` 的两个，未固定或固定项已不可用时取前两个可用项。当前运行时不在 tab 里时临时追加，不写回固定列表。固定的第二级页列出全部运行时，可切换并固定；`pinnedBackends` 上限 2，再固定第三个会替换最早的一个，写入账号偏好。已创建会话不显示 tab，只显示运行时身份。表头其余空间是系统提示词入口，只显示当前值和箭头；已创建会话只读并显示锁。切换草稿运行时丢弃内置提示词，保留用户提示词库里的选择。模型列表一级固定高度滚动；能力列表读取中模型区显示骨架、推理区只显示「默认」。选中模型不关闭面板，新模型不声明当前档位时改用它自己的 `defaultEffort`，再退回 `null`。推理区固定在底部，按当前模型声明的 `efforts` 渲染：0 个隐藏，1 个与 2 个都是分段（单档模型也能选中该档），3–6 个滑杆，7 个以上下拉；未报告时只显示当前值或「默认」，不出控件。当前档位不在模型声明里时仍如实显示，并追加为可选项，保证显示与发送一致。最左的「默认」始终代表 `null`，即不覆盖运行时。档位名保持运行时声明原文。模型离列表后保留上次显示名并标「已失效」；已创建但没有提示词绑定的会话显示「未固定」。扩展页的运行时切换按同一份可用列表校验；它还在本机记住上次手动选择的运行时与每个运行时各自的模块 tab，重载或重启后恢复，会话运行时变化时以会话为准。
- **已知缺口（选择器与档位）**：
  - `supportedEffortLevels` / `supportsEffort` / `lastModel` / `lastEffort` 及其读取回退只保留到旧页面兼容窗口结束（至少一个发布周期），之后与固定枚举的残余引用一起删除；新代码不要再依赖它们。
  - 模型声明 `efforts: []`（明确不支持）时，已创建会话里残留的 `preferredEffort` 仍原样发送，界面只显示该值、没有控件可清除。当前取舍是「显示=发送」，不静默改用户选择；是否在切到这种模型时清空尚未决定。
  - Claude Code 的选择器展示 SDK 报告的档位原文，运行边界只接受 Claude 声明的五档；SDK 若将来报出新档位，会出现「可选但发送被拒」。
  - 「默认」不是运行时声明的档位，表示 Hermit 不发送覆盖、由运行时或账号配置决定；新接入的 harness 不需要提供同名档位。
  - 端到端验收仍缺：真实 Codex 会话一轮、旧 Web 构建在新服务端下的浏览器实测。
- **结束信号**：`result` 是唯一正常结束信号；随后发 `turn_end`，快照保留一段时间供重连。`--resume` 启动时 CLI 会先为上个进程遗留的后台通知补发一个 `result`（`origin: task-notification`、`num_turns: 0`、无 API 用时），那不是本轮结果：跳过它，等真正的 `result`。结果绑定了本轮、零模型往返、且不是本地命令回合时，才算请求被截断（`turn_no_reply`）；带 `local_command` 的是 CLI 自己执行的命令（`/compact`、`/cost`、`/goal clear`），零往返是正常完成。`/compact` 的成败看 `system/status` 的 `compact_result`，失败时 `turn_end` 带 `compact_failed` 和 CLI 的 `compact_error`。
- **后台任务**：后台代理、shell、监视在回合结束后仍持有进程，因此 run 不随 `result` 关闭。协议用 `background_tasks`（level 信号，含运行中与终态历史）与 `turn_pause` 表达；暂停中的会话按 CLI 的空闲语义处理，消息以 steer 进入同一进程。所有 `turn_end` 出口先落任务终态再广播。任务自然结束（`completed` / `failed` / `error`）会欠下 CLI 一次唤醒回合：通知在 CLI 内排队，而唤醒回合可能先做实际工作（大会话自动压缩实测 43s–205s）再出第一个帧，所以 run 的关闭条件是「唤醒义务已清偿」——真实回合开始（`message_start`、assistant 帧含 `<synthetic>`）或进程消失，不是一段静默时间。后台命令到时限被 CLI 终止同样会开唤醒回合：CLI 先在 `task_updated.patch.status` 标 `killed`，随后结算的 `task_notification` 仍是 `stopped`（该字段只有 `completed` / `failed` / `stopped`），所以按 patch 记住 taskId，在对应 `stopped` 结算时消费它登记唤醒；面板逐项停止（`stoppedTasks`）、模型自己的 `TaskStop` 调用（回执可能晚于结算帧，按调用参数记录）与 `--resume` 重放的 `worker_restart` 都排除，普通 `stopped`（含中断结算）也不唤醒，中断只切当时那一轮、不影响之后 CLI 对后台命令的终止。Monitor 到期是 `stopped` 的另一例外：CLI 把它结算成 `system/task_notification(status=stopped)`，随后仍会开一个回合报告到期，因此要按通知的 `tool_use_id` 找回工具名，只为 `Monitor` 的 `stopped` 建立义务；`tool_use_id` 缺失时回退到 tracker 记下的任务类型（`monitor`）。面板停止、模型 `TaskStop` 与 `worker_restart` 同样排除，中断只切那一轮，不影响之后 Monitor 的到期回合。其余 `stopped` 不产生唤醒回合，最后一个任务这样结束时走 3 秒短收尾关闭。计时器只是泄漏兜底：欠唤醒后 15 分钟没有任何进展才释放，且每收到一个非任务记账的帧就重新计时；释放时若暂停段没有留下失败，`turn_end` 以 `wake_timeout` 说明唤醒回合没有来。进入暂停的回合若以失败 `result` 收尾，错误会保留到 run 关闭时随 `turn_end` 报告（守卫释放、进程消失或短收尾）；真实回合开始或新的 `result` 会取代它，用户中断不上报。压缩失败例外：它属于用户主动命令，会跨过唤醒回合保留到 run 关闭，后续压缩成功才清除。服务端与右栏只通过 `RunHandle` 的 `stopTask` / `taskOutput` / `backgroundTaskCount` 操作任务；后台任务是事件与句柄能力，不按能力位开关。
- **任务来源合并**：Hermit 自己的 run 用 SDK 的 `task_started` / `task_updated` / `task_progress` / `task_notification` 与 `background_tasks_changed`；外部会话由 transcript 的工具结果与 `<task-notification>` 重建（回合中完成时通知以 queued command 形式出现，同样结算）。Codex 的任务不在 transcript 里：驱动侧轮询 `thread/backgroundTerminals/list` 并映射为 `local_bash`，服务端把每个会话最近一次清册写到应用状态目录，重启后 `GET /api/sessions/:id/tasks` 用它补全；没有活 run 时 running 记录标为 `unknown`，详情带 `tasksStale`。run 存活时，最新 `background_tasks` 里运行中的 `local_agent` 是子代理状态的权威：`/api/sessions/:id/subagents` 及详情直接采用该集合，transcript 重建只负责历史与外部会话。没有 live 记录、也没有父会话终态证据时，子代理 transcript 里的 `[Request interrupted by user]` 行本身是结束证据：即使当前 run 仍拥有该会话（暂停中），也按「已中断 · 结果未知」呈现，只有之后的 resume 才重新算运行中。父会话已有终态时以父记录为准——CLI 把被中断的后台任务结算成 `stopped`（内部 `killed`），此时显示「已停止」，marker 只解释那一轮被切断的原因。web 按 `taskId` 合并两份任务列表，带 `runId` 的 live running 记录压过没有 `runId` 的 transcript 终态；两者都有 `runId` 时按 run 先后，时间只作最后兜底。理由见 [decisions/2026-11-18-live-agent-status-authority.md](decisions/2026-11-18-live-agent-status-authority.md)。
- **侧边提问**：`/btw` 是独立的临时 SDK 会话（`persistSession: false`、无工具、单轮），不占主会话运行槽；主对话运行时拒绝侧问。右栏没有新建入口，只有历史遗留的 `sidechat` tab 还能继续使用。
- **会话引用**：用户消息可以带 `@[label](hermit-session:<id>)` 引用其他会话。Claude Code 在 `UserPromptSubmit` hook 里把被引用会话的有界快照作为 `additionalContext` 交给模型，不改写用户文本；Codex 没有这个 hook，服务端把同一份快照以 `## Referenced sessions` 开头的上下文块并入用户文本（`SESSION_REFERENCE_CONTEXT_HEADER`），读回气泡时按这个头过滤，不把它当成用户的话。一条消息最多 3 个不同会话、每个最多 64 KiB，快照只含用户与助手正文，不含工具调用。语法与上限在 `@hermit/protocol/session-reference`，组装在 `server/src/agent/session-reference.ts`；输入与气泡渲染见 [USAGE.md §3](USAGE.md#3-对话)。回复正文只认带会话 id 的两种地址（`hermit-session:`、loopback 上的 `/session/<id>`），其余本地锚点按文字渲染，不交给系统浏览器；会话标题、列表预览、搜索和导出把引用还原成 `@标题`。
- **日志**：run 的开始、结束、能力拒绝、权限与提问回答都由运行侧写结构化 JSON，行上带 `runId` / `sessionId` / `backend` / `turnId`；HTTP 路由的 5xx 与带稳定错误码的 4xx 带 `requestId`。落盘、轮转与回查接口见 §7。

### 系统提示词 binding

会话创建时把解析结果固化为 binding：`prompt-bindings/<sessionId>.json`，custom/append 的正文按 SHA-256 存 `prompt-blobs/<hash>.txt`。后续每轮、队列释放、`/clear`、fork、侧边提问都复用同一份文本，因此编辑或删除库条目不会改变已创建会话的字节，也不会让缓存前缀失效。取舍见 [decisions/2026-11-18-system-prompt-binding.md](decisions/2026-11-18-system-prompt-binding.md)。

- 已有会话只走「调用方 binding → 会话 binding → absent」，**永不回落到新会话默认**；只有 draft 使用 `config.json` 的 `defaultSystemPromptIds[backend]`，缺省值是该后端声明的第一个内置项（Claude 为 `claude_code`，Codex 为 `runtime_default`）。
- binding 记录解析时的真实后端。早期写入的 `backend: 'claude-code'` 绑定仍可安全读取：Codex 上的 preset 等价于运行时默认，custom/append 文本与后端无关；会话摘要按会话后端归类内置项。
- 没有 binding 文件的旧会话按 absent 处理，运行时保持 CLI 最小提示；binding 目录本身不可读时按损坏处理，不把所有会话静默当成 absent。
- fork 前先校验源 binding 的正文仍可解析（blob 存在且 SHA-256 匹配），否则在创建分叉前失败，避免生成一个首轮必然失败的会话。
- adoption 同步原子写 binding，写失败终止本次 run，但 binding 会留在内存里供下一次读取重试；在写入恢复前，该会话的读取报写失败而不是静默退回 absent。
- 删除会话会同时删除 binding，并在没有其他 binding 引用时回收 blob；内存中等待重试的 binding、binding 目录未能完整读取、或某个 binding 读取失败时都跳过回收，宁可留下无引用文件也不误删其他会话的提示词。
- 损坏或不可读的 binding 可通过 `DELETE /api/sessions/:id/system-prompt-binding` 清除，之后的发送不再因 binding 报错；但 SDK 默认把首轮系统提示词记录进 transcript 并在 `resume` 时原样复用，所以清除 Hermit 的 binding 不会改写已经记录过提示词的会话。
- 库与 binding 的读取、写入、校验都归 `PromptStore`，组合根创建唯一实例并注入 `RunManager`、hub、fork 与 HTTP API，不存在模块级单例。

## 6. 会话读取

- **按后端读取**：读模型通过 `agent/registry.ts` 枚举每个后端的 transcript 文件，索引任务带上 `backend` 交给 worker 里对应的解析器；投影记录每条会话属于哪个后端。会话 id 是 UUID，跨后端不会相同；后端解析顺序是「Hermit 记录的 → 投影里的 → 按 id 探测文件」。侧边栏、搜索、未读与项目分组因此与后端无关。本节其余内容描述 Claude Code 的 jsonl 读取。
- **回合身份**：读侧给回合的 id 是 Hermit 发起时铸的 `turnUuid`，与 live 广播一致；运行时自己铸的回合 id 只放在 `TurnInfo.nativeId`，供 `thread/revert` / `thread/fork` 这类按回合切分的操作使用，不参与分组与计时。Codex 用 rollout 用户条目的 `client_id` 归一（只取该回合第一条），没有该字段的旧数据回退原生 id；用户条目自身的 id 也用该 `client_id`，使 live 种子与读侧行保持同一个 item。Claude 的用户行 uuid 本来就是客户端 id。接入新 harness 时由 `server/src/agent/turn-identity.test.ts` 的 fixture 表强制补齐。
- **子代理读取**：`Harness.subagents?: SubagentProvider`（`agent/subagents.ts`）是读侧唯一入口，`GET /sessions/:id/subagents`、详情与 `subagents_changed` 的路由都按会话后端取 provider，不 import 后端模块；没有 provider 的后端返回空列表。子代理不占能力位，由 provider 是否存在决定。Claude 的 provider 是原有的 `subagents/agent-*.jsonl` 重建，行为不变。Codex 从父 rollout 的 `SubAgentActivity` / `CollabAgentToolCall` 取父子 thread id 与结束信号，从子线程 rollout 的 `session_meta.parent_thread_id`、`agent_*`、`token_count` 取身份、时间与 token；子线程的纯文本或压缩 rollout 直接解析成详情；文件缺失或读取失败（损坏，或超过详情读取的同步解压上限）时只保留父 rollout 的启动记录并标 `transcriptMissing`。子线程 rollout 被读模型识别为 `subagent`，不进入会话投影；watcher 把子线程写入沿 `parent_thread_id` 追到顶层会话，只广播该会话的 `subagents_changed`。运行中的 `ownerStartedAt` 仍是 running 与 unknown 的分界。
- **Codex 编辑重写**：`thread/revert` 把截断后的分支写成替换 rollout `rollout-…-<threadId>_<fileId>.jsonl`，原文件保留被删的回合；打包后文件名不变、追加 `.zst`。文件名里的 thread id 是会话身份，`<fileId>` 是该文件身份；扫描按 thread id 归并同一会话并取最新文件，watcher 也从替换文件名取 thread id。`history_base.thread_id` 写入的是文件身份（原始文件与 thread id 相同，替换文件是自己的 fileId），读侧先按 fileId、再按未加后缀的原文件解析，连续 revert 的链因此能沿引用读全保留的前缀。编辑回合结束后读模型按变更重解析到新文件，其他窗口经 `sessions_changed` 重新读取；截断结果不靠 `thread/preview` 或 `updatedAt` 判断（revert 后 preview 不重算）。
- **读模型**：会话元数据、项目集合与搜索文本由 `read-model/` 在后台生成，HTTP 请求只查内存投影。冷启动先加载 `STATE_DIR/read-model.json`（元数据全部、搜索文本只含可见项目），再跑 Pass 1 补摘要、Pass 2 补正文；重启后列表立即可用。
- **内存有界解析**：超过 4MB 的 transcript 用同一 fd 两遍流式读取；第一遍只构建紧凑视图图，第二遍按文件顺序消费，`collectText` 通过 unit 收集器直接生成文本 unit，不累计完整 items；详情读取与增量追加超过 4MB 也回退流式。搜索文本按会话限制 1M 字符与 10k 个 unit，超限保留开头一半与滚动尾部一半（整 unit、保序、替换旧 recap 不补位），并持久化 `unitsTruncated`/`unitsDropped`；整个投影共享 32M 字符与 200k unit 的全局预算，按插入顺序裁剪、不驱逐旧会话，持久化与加载同样有界，隐藏项目时连同标记一起移除。截断会进入 `IndexStatus.degraded` 并打日志，搜索结果按会话带 `searchTruncated`；状态从当前投影派生，不做进程级单次标记。单行超过 16MB 即丢弃、记日志并累加共享降级计数（索引与详情流式路径都计入）。详情、`resolveForkPoint`、改动与子代理扫描都走流式读取：活跃追加允许继续读取，同尺寸改写（含恢复 mtime）与截断拒绝，陈旧错误回退或重试一次。Codex `history_base` 前缀按 8MB head+切点前 tail 有界窗口读取，压缩文件流式解压到切点，超界标 `truncated`。
- **缓存版本**：`READ_MODEL_VERSION` 只表示 `read-model.json` 的持久化结构与校验规则（当前 11）；每个后端在 `agent/registry.ts` 声明自己的解析语义版本 `PARSER_VERSION`（当前 Claude Code=2、Codex=3，新增 harness 必须声明）。条目新鲜要求 `mtime:size` 与 parserVersion 都匹配；解析输出变化只 bump 对应后端，持久化形状变化才 bump READ_MODEL_VERSION。旧 v7/v9/v10 投影以陈旧条目加载、列表先可用（v7/v9 的 parserVersion=0；v10 保留单位截断字段未定义状态），首次 Pass 1 用有界解析全量重算且不复用旧 units；其他未知版本或损坏投影重建。解析后判定不属于会话的 transcript（子线程、仅命令、无会话头的旧 rollout）把否定结论存进投影的 `ignored`，同样带 `mtime:size`、后端与 parserVersion；文件或版本变化、文件删除/移动时清理并重算，未变化时热启动不再重新解析。
- **启动与基准**：server 先启动读模型，首次摘要与正文 pass 完成后回收空闲解析 worker，再拉起费用索引器 warm start，避免两套解析池叠加峰值。`pnpm -C server read-model:bench --tier smoke|synthetic|dense|real [--runtime electron]` 在隔离 state 中显式设置 `projectVisibility: "all"`，输出机器/Node/Electron/语料、单文件两档、冷重建、热启动（`warmIndexJobs` 未变化字节时必须为 0）、持久化文件大小、unit 统计与 worker 统计的 JSON；`dense` 档生成高文本密度多会话语料；real 档 Node 硬上限 1.5GB、Electron 2GB（目标分别为 1GB/1.5GB），同机墙钟对比基线 1.5x 目标、2x 硬上限。预算常量在 `server/src/read-model/bench/budget.ts`。
- **标题**：显式标题（`custom-title` / `ai-title`）优先，两者都没有时才回退到第一条用户消息。回退在整份文件扫描结束后决定，不在读到首条用户消息时就写死——Claude Code 会在后面追加 `ai-title`，过早回退会把它挡掉。斜杠命令也算用户消息，且同一行有两种标签顺序（`<command-name>` 开头是终端处理的命令，`<command-message>` 开头是发给模型的技能命令），两种都要识别，否则技能开头的会话会落回「未命名」占位。技能开头的**新**会话，CLI 自己的首轮标题解析会把该行当作注入上下文而不发请求；Hermit 在 init 后按 init 的 `skills` 匹配技能名，用客户端原文拼出纯文本 seed 调 CLI 的 `generate_session_title`（`persist: true`），由 CLI 写入 `ai-title`，再经 `onSessionTitle` 重读该会话。只覆盖技能；非技能的 message-first 命令和技能别名不在范围。
- **可见性**：`listProjects()` 每次从当前 `loadConfig()` 重算 claimed/hidden/visibility，持久化的 `discoveredPaths` 只是候选，加载时重新过滤；symlink 拼写按 canonical 路径合并，hidden 不会以另一种拼写复活。持久化文件不保存 visibility/签名，只存 discoveredPaths；外部编辑 `HERMIT_CONFIG_FILE` 由 watcher 触发重算、广播与重写投影。
- **worktree 归并**：`SessionSummary.projectPath` 始终是真实 cwd，但项目分组先把 linked worktree 归到主仓库根，再应用手动合并。识别不跑 git：现存目录读 `.git` 文件里的 `gitdir:`（`<repo>/.git/worktrees/<name>`，worktree 内的 submodule 不归并），已删除目录按 `<repo>/.claude/worktrees/` 默认布局反推；普通仓库子目录和 submodule 不归并。`ProjectInfo.paths` 因此包含 worktree 拼写，`knownProjectPaths()` 继续授权真实 cwd；`mergedSources` 只列手动合并源，已删 worktree 进入 `missingPaths`，供新会话回退到主根。端点为 worktree 的旧 `projectMerges` 条目在读取和校验时忽略，否则会把整个主仓库并走。hidden 的 worktree 路径被忽略（删除 worktree 不升级为隐藏主仓库）；删除 worktree claim 只删 claim，不动主仓库的合并与未读；添加或恢复 worktree 会清主根 tombstone 并解除主根合并。手动合并的 `from` 不允许是 worktree（API 拒绝），`to` 会归一为主仓库。取舍见 [decisions/2026-11-23-worktree-project-identity.md](decisions/2026-11-23-worktree-project-identity.md)。
- **手动合并**：`config.projectMerges` 是单向、单层、多对一的项目归属覆盖（源 → 目标）。源不再作为项目出现，其会话、费用、搜索文本和归档归到目标；目标即使没有自己的会话或是未 claim 的 discovered 路径，也作为隐式根保留，hidden 目标则整组隐藏。`ProjectInfo.paths` 列出目标与所有源的已知拼写，sidebar/搜索按成员路径匹配；`ProjectInfo.mergedSources` 只列真正的合并源（含该源的所有已知拼写；`paths` 多于一条也可能只是 symlink/移动拼写，不能用来判断合并）。`SessionSummary.projectPath` 与执行 cwd 始终是真实路径，`knownProjectPaths()` 因此同时包含源，发送、resume、文件、git、扩展仍能工作。`ProjectInfo.missingPaths` 标出已不在磁盘上的源拼写：从源会话新建会话时优先沿用真实 cwd，原目录已删才回退到目标并明确提示。写入走 `POST /api/projects/merge|unmerge`，在配置锁内做 canonical 校验并拒绝链/环（tombstone 目标不可作为合并目标）；添加源为项目时清除其合并，删除或重命名合并源返回 `project_merged`，删除合并目标则在同一次锁内解除指向它的合并，让源恢复为独立项目而不是随目标一起隐藏。取舍见 [decisions/2026-11-18-project-merge.md](decisions/2026-11-18-project-merge.md)。
- **增量与对账**：transcript 变化走 `notifySessionsChanged(ids, { reparse })`；同一 id 多目录取 mtime 最新；60s 对账补齐丢失的 watcher 事件，删除文件立即移除条目。只改运行时标题索引或应用状态、不改 transcript 字节的变化走 `{ reparse: false }`，广播仍带受影响的 id（空 ids 表示全部刷新）；终端的临时索引没有可重解析的字节，不能靠 `reparse: true` 触发通知。projects 根或单个项目目录不可读时跳过对应清理，不把临时故障当成删除；同一份字节连续失败到上限后不再重试，文件变化才恢复。watcher 对每次写入只读新增字节，按 `ReadModelProfile` 判断是否命中标题行（Claude 的 `custom-title` / `ai-title`）；命中或位置不可信时才整文件重解析并广播。压缩的 transcript 不能按字节续读，每次观察都整读重解析。运行中的会话由 run manager 在 adopt 与 `turn_end` 刷新，普通回合内容不因每次写入重解析；Codex 的回合结束依赖 transcript 时间戳，时间戳早于进程启动（复制语料、时钟偏差）时外部 turn tracker 会跳过，因此内容写入也触发定点重解析，本机运行的会话仍由 run manager 负责；投影里还没有的会话首次落盘仍会解析，否则侧边栏要等到回合结束（或手动刷新）才出现。外部会话的回合结束一律触发定点重解析，与未读是否翻转、是否有可见 viewer 解耦；无交互入口的一次性写入只刷新投影、不产生 attention。标题不依赖 `onSessionTitle` 兜底。
- **worker**：摘要与正文解析共享一个 worker 池；费用索引器在独立线程里另有解析池，避免与读模型争用同一个队列。每个解析线程（含费用索引器）都带 V8 堆 `resourceLimits`（旧生代默认 384MB、young 8MB，`HERMIT_PARSE_WORKER_OLD_GEN_MB` / `HERMIT_PARSE_WORKER_YOUNG_GEN_MB` 可调）；内容超限只拒该 job 并按文件退避：费用索引器在进程内按 `source+path+mtime/ctime/size/ino/schemaVersion` 记住跳过，未变化前不计入 pending、计入 `unreadableFiles` 并以 `costs_source_content_limit` 报告，签名变化后重试；读模型按会话字节 key 放弃。两者都不累计基础设施故障、不禁用池、不回主线程，worker 自动替换。读模型任务失败只 reject 并退避，不回到主线程解析语料；首个 pass 后回收空闲 worker。
- 会话文件是追加式 DAG：每行有 `uuid` / `parentUuid`，`last-prompt` 记录叶子检查点，`compact_boundary` 切开压缩纪元，rewind/fork 留下被放弃的行。
- `parser.ts` 按 `last-prompt.leafUuid` 和父链重建当前活动分支；压缩边界会让之前的 checkpoint 失效。`store.ts` 只保留详情、fork 点与 goal 等读取。
- **增量解析**：文件只增长、上次停在行边界、尾部指纹一致时，从上次偏移续读，只消费新增行。出现压缩边界、rewind、切分支、截断/重写时回退全量。
- **缓存**：summary/detail 两级，按解析后对象的实际重量计费，有总预算；`invalidateSession` 清条目。`parseForIndex` 不读写这两级缓存，worker 内存不随语料放大。
- **分页**：`GET /api/sessions/:id?limit=` 返回末尾一页（默认 160，上限 400，可带 `maxBytes` 字节预算），起点对齐到回合；`before` 是下一页游标，游标失效返回 `reset: true`。客户端距顶约一屏半时预取，并按「视口上方至少一屏」连续补页（桌面 400 条 / 1 MB，手机 80 条 / 128 KB）。`?after=` 只追加新行，用于客户端增量校验。
- **每轮改动（只读 review）**：解析 `tool_result` 时读取同行 `toolUseResult.structuredPatch`，按回合折叠成 `TurnInfo.changes`；同一文件多次编辑合并为一行并累计增删行数。transcript 是唯一事实源——工作区可能已被后续回合或用户改过。Bash / MCP 没有结构化 patch，回合只标 `partial: opaque-tool`。子代理改动按启动它的 `tool_use_id` 归到父回合：读该 agent 的整份 transcript、按路径合并，后台完成或恢复后的后续编辑都算这次启动的工作，`TurnChangeSubagent.files` 直接带文件列表，详情请求不再解析子代理回合。主转录里的 `isSidechain` 行不计入主代理。`GET /api/sessions/:id/turn-diff?turnId&path[&agentId]` 主代理按该回合时间窗、子代理按整份 agent transcript 回读 hunk（`promptId` 会因回合中被注入的消息而变，不能当回合键；结果的归属走结果行 `promptId` → 回合，缺失时才落到当前回合）；它只匹配 transcript 记录过的文件，不读任意磁盘路径。卡片与侧栏共用这份 `TurnChanges`，暂存状态仍只来自 `git status`。侧栏对最新一个记有改动的回合再做一次差集：该回指标了 `opaque-tool`、且其已记录文件仍有未提交改动时，提示 `git status` 中不在本轮记录里的文件数，并可切到工作区；更早的回合或已提交的回合不比较，避免把后续改动算到它头上。

## 7. 状态目录

`~/.hermit-ai/`（`HERMIT_STATE_DIR` 可覆盖）的完整文件清单见 [OPERATIONS.md](OPERATIONS.md#2-数据位置)。`HERMIT_DATA_DIR` 可以单独把「用户数据」（项目、偏好、会话状态、附件）指到别处（如隔离测试）；实例身份与运行状态仍留在 `STATE_DIR`。

服务端日志分两层：控制台（桌面壳落到 `logs/server.log`）保持人类可读，`logs/server.jsonl` 是结构化 JSON lines，由 `server/src/logging/` 写入并在 10 MiB 处轮转。run 生命周期、两个 runner、权限/提问回答、HTTP 5xx 与带错误码的 4xx、费用索引器和终端进程的启停都写结构化日志，行上带 `runId` / `sessionId` / `backend` / `turnId`（HTTP 为 `requestId`），诊断接口 `GET /api/diagnostics/logs` 按这些字段回查。凭据在落盘前脱敏；日志失败只告警一次，不改变请求结果。日志不是安全审计：后者仍是 `audit.log`。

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
- 偏好：账号级（项目顺序、置顶顺序、项目会话排序方式与手动顺序、分区分组与顶层块顺序、按运行时记住的上次选择、权限模式回退值、快捷键）存服务端并广播；已有会话的权限模式由 `app-state` 按会话保存，见 [CLI-PARITY.md](CLI-PARITY.md#2-执行权限与提示词)；设备级（语言、外观、详细程度、通知、数字键目标）存各端 `localStorage`，服务端只作新设备首次 seed。侧栏布局只经 `POST /api/preferences/sidebar` 的单容器命令写入，PATCH 拒绝 `pinnedOrder`、排序方式、项目会话顺序与分区字段；跨容器拖拽由客户端先提交 move、再提交目标容器的 reorder（置顶先走 pin），每条命令仍只改一个容器；顶层块拖动写 `reorder-blocks`，同一条命令原子更新块顺序与分区的相对顺序；快照带 `preferencesRevision` 和进程级 `preferencesEpoch`，客户端丢弃旧 revision，并在命令在途时推迟外部快照。完整作用域见 [CSS-ARCHITECTURE.md §4](CSS-ARCHITECTURE.md#4-偏好存储)。
- 通知：macOS 走 Electron 原生通知，浏览器走 Web Notification；能力按 `native` / `web` / `unsupported` 三态检测（`web/src/notify.ts`），手机 App v0.1 没有系统通知通道，设置页隐藏该项、测试只响提示音。

专题索引见 [docs/README.md](README.md)。
