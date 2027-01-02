# 配置与运维

## 1. 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1`（`HERMIT_REMOTE=1` 时为 `::`） | 监听地址 |
| `HERMIT_REMOTE` | 未设置（`pnpm dev` 固定为 `1`） | 设为 `1` 时双栈监听 `[::]`，开启远程访问 |
| `HERMIT_ALLOWED_SOURCES` | 空 | 额外允许的来源网段（逗号分隔，如 `192.168.1.0/24`） |
| `HERMIT_TOKEN` | 自动生成 | 访问令牌；所有接口都必需 |
| `HERMIT_ALLOWED_ORIGINS` | 空 | 额外允许的 Origin（逗号分隔，反向代理时需要） |
| `HERMIT_HTTPS_ORIGIN` | 自动探测 | 手动指定 HTTPS 入口（serve 名称与 MagicDNS 不一致时） |
| `HERMIT_PUBLIC_ORIGINS` | 空 | 额外声明公网 HTTPS 入口（逗号分隔，只接受 https origin）；声明后配对强制扫码 |
| `HERMIT_TAILSCALE_BIN` | 自动查找 | 指定 `tailscale` 可执行文件路径（桌面壳/launchd 找不到 PATH 时） |
| `HERMIT_STATE_DIR` | `~/.hermit-ai` | 实例状态目录（token、进程、运行状态、日志） |
| `HERMIT_DATA_DIR` | `$STATE_DIR` | 用户数据目录（项目、偏好、会话状态、附件）；测试时可显式改指 |
| `HERMIT_CONFIG_FILE` | `$DATA_DIR/config.json` | 项目与偏好文件；可单独指向共享配置 |
| `HERMIT_OWNER` | 未设置 | 实例归属：`desktop` / `dev` / 未设置（cli） |
| `HERMIT_SUPERVISOR` | 未设置（自动） | 监督模式（Supervisor 与 API 双进程）三态开关：`1`/`true` 开、`0`/`false` 关、未设置或空为自动——`state-migration.json` 的 `state` 为 `committed` 或存在有效的 `runtime/supervisor.json` 时启用 Supervisor，否则走旧单进程。非法值按关处理并记 `feature_flag_invalid`（`flag:'HERMIT_SUPERVISOR'`，值截断 64 字符）。显式开要求 `HERMIT_RUNNER_STORAGE` 同时为开，否则以 `feature_flags_invalid`（`supervisor_requires_runner_storage`）拒绝启动。当前默认关（未设置且无迁移/状态文件时走旧单进程） |
| `HERMIT_RUNNER_STORAGE` | 未设置 | runner 存储域开关（F1）：`1`/`true` 开，`0`/`false`/未设置关，其他值非法按关；与 `HERMIT_SUPERVISOR=on` 组合校验见上 |
| `HERMIT_ROLE_LAYOUT` | 未设置（关闭） | 角色布局开关（F4a），不是用户设置项：`1`/`true`（忽略首尾空白与大小写）开启，缺省/`0`/`false`/空关闭；非法值按关闭处理；server 入口启动时写一次 `feature_flag_invalid`（`flag:'HERMIT_ROLE_LAYOUT'`，截断到 64 字符的 `value`，同一原始值每进程只记一次）；CLI 的 `install`/`upgrade`/`cleanup` 只做纯解析、不记该事件（与 F1/F2a 一致）。显式开要求 `HERMIT_SUPERVISOR` 解析为 Supervisor（显式开或 auto 命中），否则以 `feature_flags_invalid`（`role_layout_requires_supervisor`，`flags` 为 `HERMIT_ROLE_LAYOUT,HERMIT_SUPERVISOR`）拒绝启动。F4a 开时 stage/package/install/upgrade 产出并校验 `.hermit-release.json`、角色目录与 `runtime/roles/{deps,node}`（见下文 `runtime/` 布局），归档缺少 `roleKeys` 或发布清单无效时安装/升级拒绝；运行期 Supervisor 读锚点 `.hermit-release.json` 得到 `activeRelease` 的角色目录与构建键并按角色目录入口拉起 API（缺清单、旧锚点或 F4a 未开时回退锚点旧布局；见「监督模式」）。关闭时运行期仍按锚点旧布局解析入口，目录布局、归档与 `upgrade.json` 与旧版一致。当前默认保持关；将来改为默认开的前置证据清单见 [DEVELOPMENT.md](DEVELOPMENT.md#p2b-角色布局开关f4a) |
| `HERMIT_RUNNER_PROCESS` | 未设置（关闭） | Runner 独立进程开关（F2b），不是用户设置项：`1`/`true` 开启，缺省/`0`/`false`/空关闭，非法值按关处理（server 入口按原始值每进程记一次 `feature_flag_invalid`，CLI 纯解析不记）；解析规则同 F1。显式开要求 F2a 解析为 Supervisor、F4a 开且 F1 开，任一不满足以 `feature_flags_invalid` 拒绝启动且不写状态：`runner_process_requires_supervisor`（`flags:'HERMIT_RUNNER_PROCESS,HERMIT_SUPERVISOR'`）、`runner_process_requires_role_layout`（`HERMIT_RUNNER_PROCESS,HERMIT_ROLE_LAYOUT`）、`runner_process_requires_runner_storage`（`HERMIT_RUNNER_PROCESS,HERMIT_RUNNER_STORAGE`）；上游 F2a/F4a 组合错误优先按原原因报告，拒绝行形如 `[hermit] feature_flags_invalid: HERMIT_RUNNER_PROCESS,HERMIT_ROLE_LAYOUT（runner_process_requires_role_layout）`。当前默认关；Supervisor 尚未拉起 Runner，`--role=runner` 仅具备入口校验与启动顺序骨架（见「监督模式」）。 |
| `HERMIT_SERVICE_MANAGED` | 未设置 | 服务管理器拉起的 server 设为 `1`：状态目录已被另一个存活 Hermit 占用时零文件副作用、只向 stderr 输出一行 `server_service_skipped_busy` JSON（并追加独立 `logs/service.log`），以 0 退出；未设置时仍以 75 退出 |
| `HERMIT_SERVICE_LAUNCH_AGENTS_DIR` | 未设置 | 仅用于隔离验收/测试覆盖 macOS LaunchAgent 目录（控制器读取调用方环境，默认 `~/Library/LaunchAgents`）；覆盖目录不写入服务 plist |
| `HERMIT_RUNTIME_GC_GRACE_MS` | 未设置（默认 7 天） | 运行时回收最近使用宽限毫秒数（测试/验收覆盖用，不传给子进程；`0` 只跳过宽限保护，其余保护集照常生效） |
| `HERMIT_NODE_BINARY` | 未设置 | 私有变量，不传给子进程。构建期本地调试/离线验收可用它覆盖 Node 二进制，但必须同时显式传 `--allow-unverified-node`（否则 stage 拒绝跳过版本与 SHA-256 校验）并打印未校验警告 |
| `HERMIT_BUILD_ID` | 空 | 构建标识，桌面壳用来判断实例版本 |
| `HERMIT_LOG_FILE` | 空 | server 进程的 stdout/stderr 落盘路径（桌面壳写入 `~/.hermit-ai/logs/server.log`） |
| `HERMIT_LOG_LEVEL` | `info` | 结构化日志级别。逗号分隔、大小写不敏感：裸级别设默认级别，`模块=级别` 只改该模块（如 `info,ws=debug`）；非法模块/级别忽略并告警。非空时作为启动基线并完全忽略 `$STATE_DIR/logs/config.json` |
| `HERMIT_KEEP_AWAKE` | 未设置 | 设为 `1` 时在 macOS 上阻止空闲睡眠 |
| `HERMIT_TERMINAL_DISABLED` | 未设置 | 设为 `1` 关闭终端 |
| `HERMIT_TERMINAL_OWNER_GRACE_MS` | `30000` | 窗口断线后保留其终端的宽限毫秒数 |
| `HERMIT_API_PORT` | `8787` | Vite 开发代理指向的 server 端口（仅 Web 开发/测试） |
| `HERMIT_WEB_PORT` | `5173` | Vite 监听端口（dev 脚本使用） |
| `HERMIT_TIME_ZONE` | 系统时区 | 费用分组、日期边界的 IANA 时区 |
| `HERMIT_COST_WORKERS` | 未设置 | 解析 worker 池大小（上限 8）。未设置时读模型 Pass1/Pass2/增量默认按可用并行度的一半（上限 4）并发，费用索引器按同样规则（上限 4）另建池；显式设置时池大小与读模型并发都按该值（上限 8），两个池都遵守 |
| `HERMIT_INDEX_WORKERS` | 未设置（同解析池大小，上限 8） | 后台 `index` 车道的 worker 数；按 `sessionId` 稳定路由到固定 slot，独立于 `cost` 车道与交互池 |
| `HERMIT_COST_LANE_WORKERS` | 未设置（`min(2, 解析池大小)`，上限 8） | 后台 `cost` 车道的 worker 数；池不可用时回退主线程 |
| `HERMIT_WORKER_QUEUE_LIMIT` | `256` | 后台 worker 车道级总排队上限（整条车道的等待任务计数上限，不按 slot 分摊）；队列满返回 `ERR_WORKER_QUEUE_FULL` |
| `HERMIT_INDEX_QUEUE_LIMIT` | 未设置（同 `HERMIT_WORKER_QUEUE_LIMIT`） | 仅覆盖 `index` 车道的排队上限 |
| `HERMIT_COST_QUEUE_LIMIT` | 未设置（`min(64, HERMIT_WORKER_QUEUE_LIMIT)`） | 仅覆盖 `cost` 车道的排队上限 |
| `HERMIT_COST_SCAN_CONCURRENCY` | 未设置（可用并行度一半，上限 4） | 费用索引器每轮扫描并发上限（1–4）；默认公式不变，测试用来在低核环境触发队列满 |
| `HERMIT_TERM_QUEUE_HIGH_BYTES` | `1048576`（1 MiB） | `/ws/term` 每连接 outbound 队列高水位；达到时暂停该连接相关 PTY 读取 |
| `HERMIT_TERM_QUEUE_LOW_BYTES` | `262144`（256 KiB） | 队列回落到低水位时恢复 PTY 读取 |
| `HERMIT_TERM_QUEUE_HARD_BYTES` | `4194304`（4 MiB） | outbound 队列硬上限；超过时以 1013 断开慢连接，不静默丢弃字节 |
| `HERMIT_COMMAND_CONCURRENCY` | `2`（1–8） | `git` 与文件搜索异步子进程并发上限；超出排队，不阻塞主线程 |
| `HERMIT_COMMAND_QUEUE_LIMIT` | `32` | 每个命令队列（git、文件搜索）的排队上限；满时返回 503 忙错误 |
| `HERMIT_INTERACTIVE_WORKERS` | 未设置（`2`） | 交互详情 transcript worker 数量（1–4），与读模型/费用池隔离；按会话 id 稳定路由以保持缓存亲和 |
| `HERMIT_INTERACTIVE_IDLE_MS` | `30000` | 交互 worker 空闲回收第一阶段毫秒数：到时清空解析/导出缓存与 goal 视图（保留 goal generation），全局按最近使用保留最多 `HERMIT_INTERACTIVE_KEEP_WARM` 个热空闲 worker；其余或到 `RETIRE_MS` 后终止，下次请求按需重建 |
| `HERMIT_INTERACTIVE_RETIRE_MS` | `600000` | 空闲回收第二阶段：空闲 worker 最迟在 `max(IDLE_MS, RETIRE_MS)` 后终止并释放线程 |
| `HERMIT_INTERACTIVE_KEEP_WARM` | `1` | 第一阶段清缓存后保留的热空闲 worker 数量（全局 LRU；`0` 表示到 `IDLE_MS` 即全部终止） |
| `HERMIT_INTERACTIVE_POOL_DISABLED` | 未设置 | 设为 `1` 禁用交互详情 worker 池：详情/行/子代理/动作等池模式路由返回可重试 503（`transcript_pool_unavailable`），不会回主线程解析转录 |
| `HERMIT_INTERACTIVE_STREAMS` | `2` | 旧式无 `limit` 全量 GET 的流式序列化并发上限；超出排队，断开连接取消对应 worker job |
| `HERMIT_EXPORT_CACHE_BYTES` | `67108864`（64 MiB） | 交互 worker 导出 chunk 缓存预算（最多 4 条）；预算同时计入已驻留缓存与全部在途 capture，接受分块时按预算提前驱逐旧 LRU 条目并如实统计 `exportCacheResidentPeak`，当前捕获超限只放弃该捕获但仍继续流式发送，取消/失败释放捕获（`0` 关闭缓存） |
| `DETAIL_CACHE_BYTES` | `134217728`（128 MiB） | 交互 worker 解析缓存全局总预算：先预留 `min(64 MiB, floor(total/2))` 给 worker 0 的单条 oversized compact 例外，余下按配置 worker 数均分正常份额，份额之和加预留不超过总预算；每个 worker 的完整 `ParsedSession` 与紧凑索引共用正常份额（按 items/graph/rows/增量状态/checkpoint 统一权重计费，超份额只存紧凑索引，其余 LRU 驱逐；未获额度或超限而不入缓存的紧凑索引不计入 `oversizedCompact`，该统计只计当前保留的 oversized compact 条目，worker 空闲回收销毁后清零）；主线程解析缓存默认为 0，不再保留第二份额度 |
| `HERMIT_INTERACTIVE_CACHE_SHARE_BYTES` | 未设置（由池派生） | 仅由交互池启动 worker 时写入的内部覆盖：该 worker 的解析缓存正常份额（默认由 `DETAIL_CACHE_BYTES` 与 worker 数按上述公式派生） |
| `HERMIT_INTERACTIVE_CACHE_OVERSIZED_BYTES` | 未设置（池派生） | 仅由交互池启动 worker 时写入的内部覆盖：该 worker 的 oversized compact 预留额度（仅 worker 0 得 `min(64 MiB, floor(total/2))`，其余 0） |
| `HERMIT_SUBAGENT_CHANGE_CACHE_BYTES` | `2097152`（2 MiB） | 子代理回合改动的小结果缓存预算（按子转录文件快照作 key，最多 64 条；独立于父解析缓存，`0` 关闭） |
| `HERMIT_READ_MODEL_STORE` | 未设置（SQLite） | 设为 `json` 时强制使用旧版 `read-model.json`，不创建 SQLite 存储；用于 SQLite 存储（`node:sqlite`）不可用时的应急回退，恢复默认后下次启动会导入较新的 JSON |
| `HERMIT_READ_MODEL_LOAD_BATCH` | 未设置（64） | 读模型冷启动从 SQLite 分块加载时每块的会话数，仅用于测试或诊断调参 |
| `HERMIT_PROTOCOL_V2` | 未设置（关闭） | 协议 v2 测试开关，不是用户设置项：`1`/`true`（忽略首尾空白与大小写）开启，缺省/`0`/`false`/空关闭；非法值按关闭处理并写一次 `feature_flag_invalid`（`flag`/截断到 64 字符的 `value`，同一原始值每进程只记一次）；只用于测试与受控验证，语义见 [ARCHITECTURE.md](ARCHITECTURE.md#4-请求与事件) 与 [DEVELOPMENT.md](DEVELOPMENT.md#协议-v2-测试开关) |
| `HERMIT_RUNNER_STORAGE` | 未设置（关闭） | Runner 存储边界开关（F1），不是用户设置项，解析规则同 `HERMIT_PROTOCOL_V2`：`1`/`true`（忽略首尾空白与大小写）开启，缺省/`0`/`false`/空关闭；非法值按关闭处理并写一次 `feature_flag_invalid`（`flag`/截断到 64 字符的 `value`，同一原始值每进程只记一次）。关闭时沿用旧单存储路径与直接写回；开启时的路径、迁移与写回见 [Runner 存储布局与迁移](#runner-存储布局与迁移f1)，开关细节见 [DEVELOPMENT.md](DEVELOPMENT.md#runner-存储开关f1) |
| `HERMIT_RUNNER_GENERATION` | `1` | F1 开启时的 Runner 代际号（正整数，忽略首尾空白；非正整数、畸形或超出安全整数回退 `1`，不记日志）；决定 `STATE_DIR/runner/<gen>/` 目录名，`hermit export-legacy` 也按它定位要导出的当前代际。`--role=runner` 入口要求显式正整数，缺失/非法以 `runner_generation_required` 拒绝，不回退 `1` |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code 配置目录 |
| `CODEX_HOME` | `~/.codex` | Codex 会话与配置根目录 |
| `CLAUDE_BIN` | SDK 自带 | 指定 `claude` 可执行文件：绝对路径或 PATH 中的命令名；相对路径不接受 |
| `CODEX_BIN` | PATH 中的 `codex` | 指定 codex 可执行文件：绝对路径或 PATH 中的命令名；相对路径不接受 |

`PORT` 与 `HOST` 只用于 server 自身监听，不会传给任务、终端、agent 子进程和辅助命令，避免子进程误把 Hermit 的端口当成自己的服务端口。`HERMIT_SERVICE_MANAGED`、`HERMIT_RUNTIME_GC_GRACE_MS`、`HERMIT_SERVICE_LAUNCH_AGENTS_DIR`、`HERMIT_NODE_BINARY` 同为不传给子进程的私有变量；`HERMIT_NODE_BINARY` 在构建脚本里只有显式带 `--allow-unverified-node` 时才生效，生产 stage 始终校验固定版本与 SHA-256。

监督模式的内部变量：Supervisor 启动 API 子进程时注入 `HERMIT_SUPERVISED=1`（`--role=api` 的必要条件）、`HERMIT_STATE_DIR`、`HERMIT_DATA_DIR`、`PORT`、`HOST`、`HERMIT_IPC_SOCKET`、`HERMIT_SUPERVISOR_BOOT_ID`，试运行实例另设 `HERMIT_API_MODE=trial`；F4a 开且角色布局生效时另设 `HERMIT_ROLE_LAYOUT=1` 与 `HERMIT_SUPERVISOR_BUILD_KEY`/`HERMIT_API_BUILD_KEY`/`HERMIT_WEB_BUILD_KEY`/`HERMIT_RUNNER_BUILD_KEY`/`HERMIT_RELEASE_BUILD_KEY`（只传键身份、子进程不重算；F4a 关或旧布局时清除这些变量）；API 侧还读 `HERMIT_TOKEN`：环境变量存在时恒优先于 token 文件（经接口轮换会返回 `token_env_managed`）。时序与重试调优变量（毫秒，非法或缺失取默认）：Supervisor 侧 `HERMIT_API_READY_TIMEOUT_MS`（60000）、`HERMIT_API_HEARTBEAT_CHECK_MS`（500）、`HERMIT_API_HEARTBEAT_TIMEOUT_MS`（15000）、`HERMIT_API_RECOVERY_TIMEOUT_MS`（15000）、`HERMIT_API_TRIAL_READY_TIMEOUT_MS`（30000）、`HERMIT_API_TERM_TIMEOUT_MS`（2000）、`HERMIT_API_MAX_RESTARTS`（5）、`HERMIT_WRITE_LEASE_ACTIVATE_TIMEOUT_MS`/`HERMIT_WRITE_LEASE_RELEASE_TIMEOUT_MS`（各 15000）、`HERMIT_GC_LOCK_RETRY_MS`（2000，`gc.lock` 忙时后台重试间隔）；API 侧 `HERMIT_SE_RETRY_MS`（200，最小 10–20）、`HERMIT_SE_RETRY_ATTEMPTS`（3，最小 1）、`HERMIT_SE_WAIT_MS`（60000，最小 10）。

Runner 角色进程的环境规格（`server/src/supervisor/runner-spawn.ts`；当前 Supervisor 尚未拉起 Runner）：注入 `HERMIT_SUPERVISED=1`、`HERMIT_STATE_DIR`、`HERMIT_DATA_DIR`、`HERMIT_IPC_SOCKET`、`HERMIT_SUPERVISOR_BOOT_ID`、`HERMIT_RUNNER_GENERATION`、`HERMIT_RUNNER_PROCESS=1`、`HERMIT_RUNNER_STORAGE=1`，F4a 角色布局另注入 `HERMIT_ROLE_LAYOUT=1` 与 `HERMIT_SUPERVISOR_BUILD_KEY`/`HERMIT_API_BUILD_KEY`/`HERMIT_WEB_BUILD_KEY`/`HERMIT_RUNNER_BUILD_KEY`/`HERMIT_RELEASE_BUILD_KEY`（未启用时清除）；不传 `PORT`/`HOST` 并删除继承值。Runner 心跳窗口调优（毫秒，须为正安全整数；缺失或非法回退默认值并记一次 `feature_flag_invalid`，不阻止启动）：`HERMIT_RUNNER_UNRESPONSIVE_MS`（3000）、`HERMIT_RUNNER_KILL_MS`（10000）。Runner 绑定 runner socket 失败时写 `runner_start_failed`（`reason:'runner_socket_failed'`）并以退出码 71 退出；Supervisor 对未登记子进程退出/握手超时统一记 `runner_start_failed`（退出码 71，或握手前退出且 pid/命令行核验为自身子进程 → `runner_socket_failed`，否则 `runner_handshake_failed`）。

桌面壳相关变量（`HERMIT_DESKTOP_*`、`HERMIT_NO_DESKTOP`）见 [DESKTOP-REMOTE.md](DESKTOP-REMOTE.md)；e2e 专用变量（`HERMIT_E2E_*`、`HERMIT_URL`、`HERMIT_E2E_TOKEN`）见 [DEVELOPMENT.md](DEVELOPMENT.md#3-测试)。

## 2. 数据位置

- 会话记录：`~/.claude/projects/<项目编码>/<session-id>.jsonl`，与 Claude Code CLI 共用。
- 应用状态：`~/.hermit-ai/`

| 路径 | 内容 |
| --- | --- |
| `config.json` | 手动添加的项目、默认/最近模型、偏好 |
| `config.json.intent.json` / `config.json.revision-floor.json` | 配置提交意图与已发行 revision 下限（防单次提交中断或恢复后修订号回退） |
| `config-backups/` | 配置基准 `last-good.json`，以及外部修改/损坏原文件备份（`external-*`、`external-raw-*`、`orphan-*`） |
| `system-prompts.json` | 自定义系统提示词库（0600） |
| `prompt-bindings/` | 每个会话创建时固定的提示词元数据（0600） |
| `prompt-blobs/` | 提示词正文，按 SHA-256 内容寻址（0600） |
| `state.json` | 置顶、归档、会话模型、上下文快照、已确认的外部等待 episode、会话起点记录（后端、目录、标题种子、开始时间、创建该会话的不可变 `originRunId`；改名/goal/重启/TTL 不改，随 `clearSessionOrigin` 删除） |
| `attachments/` | 按 sha256 去重的图片 |
| `models.json` | 按 cwd 缓存的能力 |
| `inventory.json` | 按运行时与目录缓存的技能/命令清单投影（可丢弃，冷启动先用它再后台刷新） |
| `queue.json` / `runs.json` | 排队消息与活跃 run 的恢复记录；`HERMIT_RUNNER_STORAGE=1` 时位于 `STATE_DIR/runner/<gen>/` |
| `task-inventory/` | 每个会话最近一次后台任务清册（`DATA_DIR/task-inventory/<sessionId>.json`；`HERMIT_RUNNER_STORAGE=1` 时为 `STATE_DIR/runner/<gen>/task-inventory/<sessionId>.json`；内容 `{tasks, updatedAt}`，不进 transcript）：只接受安全会话 id（字母数字开头、仅含字母数字 `._-`、最长 128）；`RunManager` 收到任务快照时节流 500ms 原子写入（运行中全保留，已结束按 `endedAt` 取最近 100 条；写失败只清内存缓存不抛出），启动时预加载进内存缓存，请求路径只读缓存。没有活 run 且运行时问不到任务时，清册里 `running` 记录标为 `unknown`（`terminalReason:'unknown'`），会话详情带 `tasksStale`（`GET /api/sessions/:id/tasks` 返回 `stale`）；新 run 开始时上一份 `running` 记录结算为 `stopped` 并写 `endedAt`；删除会话时删除对应文件。是记忆不是证据，可丢弃，非用户数据源 |
| `run-spool/` | 活跃 run 超过内存上限后的 append-only 溢写（目录 0700、文件 0600）；`HERMIT_RUNNER_STORAGE=1` 时位于 `STATE_DIR/runner/<gen>/run-spool/`，启动清理与 8/32/128 MiB 配额按代际目录独立；run 结束/取消/会话删除/关闭时删除（worker 故障时由主线程兜底并随恢复扫描清理），启动时清理孤立或不完整尾部文件；非用户数据，停服后可安全删除 |
| `server.json` | 当前实例的 pid、端口、归属、构建标识、`bootId` 与进程启动标识（`processStart` 为平台启动身份 token：macOS 为 `ps -o lstart=` 归一化值、Linux 为 `linux:<btime>:<starttime>`、Windows 为 `win32:<CreationDate 毫秒>`，取不到时省略；旧文件可能没有 `bootId`/`processStart` 或记录旧式 lstart）；server 读得到 runtime marker 时另含可选 `runtimeBuildKey`/`runtimeBuiltAt` 与 `runtimePlatform`/`runtimeArch`/`runtimeLauncher`。监督模式下由 Supervisor 从 `runtime/supervisor.json` 派生重写（顶层 `pid`/`bootId` 为 Supervisor，release 字段随 `activeRelease`，另含可选 `supervisor`/`api` 记录）；旧单进程由 server 自己写 |
| `server.stop.json` | 显式停止意图标记（0600，原子写）：`{version:1, pid, bootId?, processStart?, startedAt?, requestedAt, reason}`，`reason` 为 `api`/`switch`/`SIGTERM`/`SIGINT`；监督模式下由 Supervisor 写（顶层 `pid` 为 Supervisor，`reason` 默认 `api`，仅在明确 `intent:'switch'` 时写 `switch`），旧单进程由 server 写；旧 server 信号回退由桌面壳写并在未能停止时删除；server 提交新 boot 后删除旧标记，桌面壳启动前只清理身份陈旧/不匹配的标记 |
| `runtime/supervisor.json` | 监督模式状态（0600，原子写，schema v1，目录 0700）：`{version:1, owner:{pid,bootId,startedAt,processStart?}, supervisorBuildKey, activeRelease:{releaseAnchor,releaseBuildKey,buildId,version,apiDir,webDir,runtimeBuildKey?,runtimeBuiltAt?,runtimePlatform?,runtimeArch?,runtimeLauncher?}, api:{apiBootId,pid,processStart?,buildKey,state:'starting'|'ready'|'draining'|'stopped',socketPath?,startedAt?,rollbackTarget:null|{releaseAnchor,releaseBuildKey,buildId,apiDir,webDir}}|null, runners:[{generation,buildKey,pid,processStart?,socketPath,startedAt,state:'trial'|'active'|'draining'|'unresponsive'|'retired'|'dead',unresponsiveFrom?:'trial'|'active'|'draining',lastEventSeq?,lastHeartbeatAt?,retiredAt?,deadAt?,deathReason?,outboxDrained?:{observedThroughSeq,appliedCriticalSeq,drainedAt,apiBootId}}], nextGeneration, writeLease:{epoch,state:'free'|'granted'|'held'|'releasing',holder:{apiBootId,pid,buildKey}|null}, attempt, trial, handoff:{state:'stable'|'prepared'|'committed'|'failed',…}, lastRollback, ipcSocketPath, apiSocketPath, outboxPendingReplay:number[], activeExports:(string|number)[], activeExportsVersion:number, activeExportsUnknown:boolean}`（旧 P2a/P2b 文件缺少后四个字段时按 `[]`/`0`/`false` 读入；`runners[]` 逐项严格校验，非法记录使状态视为无效；`unresponsive` 记录用 `unresponsiveFrom` 记住原 live 状态 `trial`/`active`/`draining`，心跳恢复时还原并清除，缺省时旧记录按 `active` 恢复）；心跳响应/控制回执在落盘活动导出集合后返回 `{activeExports,activeExportsVersion,persisted:true}`；只由 Supervisor 写，`server.json` 是其派生镜像（先写本文件再 reconcile `server.json`，崩溃落后于下次启动重写）。`rollbackTarget` 五字段均为状态目录相对路径（`releaseAnchor`=`runtime/<anchorDirName>`、`apiDir`=`runtime/api/<apiDirName>` 或旧布局 `runtime/<anchorDirName>`、`webDir`=`runtime/web/<webBuildKey>` 或旧布局 `runtime/<anchorDirName>/web/dist`），P2b 只校验并沿用预写值，产品写入/清空/切流归 P3 |
| `runtime/ipc/<supervisorBootId>.key` | 内部 IPC 的 HMAC 密钥（64 位十六进制即 32 字节随机值，0600，目录 `runtime/ipc` 为 0700）；Supervisor 启动时创建、退出时删除；不写入 `supervisor.json` 或日志 |
| `run/ipc-<hash>.sock` / `run/api-<apiBootId>.sock` / `run/runner-<gen>-<hash>.sock` | 内部 Unix socket（POSIX，bind 后 0600）：Supervisor 控制面、当前 API 端点和 Runner 端点（`run/runner-<gen>-<sha256(supervisorBootId:runner:<gen>)[:8]>.sock`，Runner 入口按先 bind 后握手绑定并在 hello 中报实际绑定路径；bind 失败不握手，写 `runner_start_failed` 并以 71 退出）；首选 `STATE_DIR/run/`（目录 0700，校验属主且非 symlink），路径超过 `sun_path` 保守上限（103 字节）时回退到 `os.tmpdir()/hermit-ipc-<uid>/run/` 或 macOS `/private/tmp/hermit-ipc-<uid>/run/`、Linux `/tmp/hermit-ipc-<uid>/run/`；陈旧 socket 只在 `lstat` 为 socket、非 symlink、uid 匹配且连接被拒（`ECONNREFUSED`/`ENOENT`）时清理，删前重验。Windows 使用命名管道 `\\.\pipe\hermit-<hash16>`（未实测） |
| `runtime/upgrade.json` | 延迟升级状态（0600，原子写，schema v1）：`{version:1, active?, pending?}`，记录活动/待切换 runtime 的 buildKey/buildId/相对 runtimeDir/pid/bootId、`pending.status`（`pending`/`backoff`/`paused`）、退避/尝试记录、回滚 `fallback` 与 `notified`（只在待切换通知实际展示后置 true）；不含 token、正文或绝对路径；损坏或未知版本按无状态并记 `server_upgrade_state_invalid`。`runtimeDir` 始终是单段发布锚点 `runtime/<safeBuildId>-<platform>-<arch>-<buildKey>`，字段集合不增（F4a 开时 `buildKey=releaseBuildKey`，与锚点 `.hermit-release.json` 的 release 身份一致） |
| `runtime/upgrade.lock` | 切换/短临界区互斥锁（0600，`wx` 创建）：`{version:1, owner, acquiredAt, target, previous, manual}`；`previous` 记录被切换的旧 server，离线 CLI 升级没有旧 server 时 `previous.pid` 为 `0`（合法，不匹配任何真实 pid）；陈旧按 owner 进程身份判断并可回收，切换结束释放 |
| `runtime/.locks/gc.lock` | GC 全局锁（0600，`wx` 创建，`{pid,startedAt,nonce}`）；按 owner 进程身份与 30 分钟不可核验判陈旧（活/新鲜不可核验锁不抢，只按 `waitMs` 轮询；进程快照缺少该 pid 时回查宿主进程身份，不误判为陈旧）。陈旧锁回收用唯一候选文件确定性选举：回收者为同一陈旧锁实例创建 `.<name>.reclaim.<陈旧实例标识>.<slot>.<pid>.<startedAtMs>.<nonce>.lock`（slot 以 max+1 原子 `wx` 分配，创建顺序即序号；文件名自带 owner，崩溃也可解析），列出同实例候选，忽略并清理死/pid 复用/30 分钟不可核验候选，仅存活候选中最小 slot 当选；当选者复验固定路径仍是判定的陈旧实例（内容一致，损坏锁同时核 mtime）才 `unlink`，其余进程只按 `waitMs` 等待/轮询；当选者重新 `openExclusive` 与普通获取者按原子创建决出唯一持有者。候选文件不占固定路径，自身退出/完成即删，崩溃残留由下次回收的候选扫描清理；GC 1h 规则只清理能解析出 owner 的陈旧残留，不阻塞固定路径。非 `EEXIST` 的创建/读写/stat/unlink 错误按 `waitMs` 轮询到期返回（`waitMs=0` 及时返回 `null`），不误判为锁存在/消失、不空转；`ENOENT` 快速重试有上限且不绕过 deadline；已有 `upgrade.lock` 时不抢，GC 结束释放。F4a 开且持有有效 `api.rollbackTarget` 时由 Supervisor 启动即长期持有（锁忙不阻塞启动、按 `HERMIT_GC_LOCK_RETRY_MS` 后台重试并告警一次；正常退出或启动失败按 nonce 释放，异常退出/SIGKILL 不删，由下次启动回收）；F4a 关或无有效 target 时不创建 |
| `runtime/.locks/ops.lock` | 启动/切换短锁（0600，`wx` 创建）：布局选择到 spawn 窗口持有（启动最多等 5s）；GC 见其占用则跳过本轮（`ops_busy`），不阻塞启动 |
| `instance.lock` | 服务端对状态目录的独占所有权锁（0600，原子创建）：`{pid,bootId,startedAt,processStart?}`（`processStart` 为取得锁时的平台启动身份 token，取不到时省略）；提交启动前取得到退出，正常/异常退出释放；陈旧判据是进程身份而非仅 pid 存活：pid 已退出，或存活进程的启动标识不匹配（pid 被复用）／旧格式锁的命令行不是 Hermit server 时由下次启动回收。监督模式下由 Supervisor 持有并写（记录 Supervisor 自身 pid/bootId），API 子进程不持锁 |
| `processes.json` | server 启动的 run 与终端进程面包屑；`HERMIT_RUNNER_STORAGE=1` 时位于 `STATE_DIR/runner/<gen>/` |
| `runner/<gen>/` | 仅 `HERMIT_RUNNER_STORAGE=1` 时使用（默认关闭，不创建、仍用旧路径）：`STATE_DIR/runner/<HERMIT_RUNNER_GENERATION>/` 下的 `queue.json`、`runs.json`、`processes.json`、`task-inventory/`、`run-spool/`、`session-runtime.json`、`outbox.jsonl`、`outbox.meta.json`（目录 0700、文件 0600）；旧路径不读写，首次开启由启动迁移搬入，见 [Runner 存储布局与迁移](#runner-存储布局与迁移f1) |
| `runner/<gen>/session-runtime.json` | F1 开启时的会话运行态快照（0600，原子写）：`{v:1, generation, sessions:{<sessionId>:{version, mode, context, appliedEffort, appliedFastMode, appliedUltracode, updatedAt}}}`，`mode` 为 `{permissionMode, planBaseMode, bypassAvailable}` 或 `null`，`appliedFastMode` / `appliedUltracode` 为布尔或 `null`；每次变更先写快照再发 `session.runtimeState.changed`（偏好与实际值变化另发 `session.options.changed`），`version` 单调递增；缺失时从同代 `state.json` 的运行态版本种子（不写盘），文件损坏/形状非法时改名为同目录 `session-runtime.json.corrupt-<timestamp>-<rand>` 后按空快照继续并从 `state.json` 种子，记 `runner_session_runtime_corrupt` |
| `runner/<gen>/outbox.jsonl` / `outbox.meta.json` | F1 开启时 Runner→API 写回事件的 append-only JSONL（每行 `{v:1, eventId, generation, seq, type, runId?, sessionId?, critical, payload, createdAt}`，`eventId=<generation>-<seq>`）与元数据 `{v:1, generation, lastSeq, compactedThroughSeq, updatedAt}`（0600）。`seq` 只在成功追加后分配；关键事件同步落盘不丢，非关键事件（`session.transcriptChanged`/`session.activity`/`session.stateChanged`）可合并、待处理超 512 条丢最旧且不占 `seq`；单代际上限 8 MiB / 10000 事件，超限暂停新 run 派发（`server_busy`）并记 `runner_outbox_backpressure`，压缩释放容量后恢复派发；压缩先原子写 meta 再原子替换 outbox；启动扫描截断尾部半行，下次追加前修复；读端基线为 `max(appliedSeq, compactedThroughSeq)` |
| `runner-outbox-ack.json` | F1 开启时 API 侧 outbox 应用游标（0600，原子写）：`{v:1, generations:{<gen>:{appliedSeq, appliedCriticalSeq, recentEventIds, skipped?, closed?, updatedAt}}}`；按 `seq` 串行应用，先完成业务写再写 ack；`recentEventIds` 保留最近 1024 个用于去重；缺失或损坏按未应用重放，业务侧幂等键吸收重复 |
| `state-migration.json` | Runner 存储迁移状态（0600，原子写）：`{version:1, stamp, state:'prepared'|'committed'|'rolled_back', backupDir:'backups/state-migration-<stamp>', checksums, entries}`；`entries` 只列准备时实际存在的旧条目（`queue.json`/`runs.json`/`processes.json` 文件与 `task-inventory/`、`run-spool/` 非空目录）；`backupDir` 必须与 `stamp` 对应 |
| `backups/state-migration-<stamp>/` | 迁移前旧条目的校验备份（目录 0700、文件 0600，保留最近 2 份含当前）；导出回退保留备份不删除 |
| `migrated-legacy/<stamp>/` | 迁移 `committed` 后从旧路径逐项移入的旧条目（同卷 rename，跨卷复制校验后删源；`task-inventory/` 从 `DATA_DIR` 移入，目标始终在状态目录）；不留占位，支持按 `entries` 幂等续移 |
| `runtime/` | 打包版从 App 内 `stage` 复制出的运行时：`runtime/deps/<depsKey>/node_modules` 按依赖内容共享；`runtime/node/<nodeKey>/` 按 Node 版本共享（`nodeKey = node-<version>-<platform>-<arch>`，含 `bin/node` 或 `node.exe`、`LICENSE` 与 `.hermit-node.json`）；`runtime/<safeBuildId>-<platform>-<arch>-<buildKey>/` 是某次构建的代码与 web 副本（`.hermit-runtime.json` 标记就绪，含 `format`/`buildKey`/`depsKey`/`buildId`/`platform`/`arch` 与可选 `builtAt`/`launcher`/`nodeKey`/`nodeVersion`，旧 marker 缺 `launcher` 按 `electron` 处理），复制时排除 `node/`、`.hermit-stage.json` 与归档根 `hermit`/`hermit.cmd`/`VERSION`/`SHA256SUMS`；`runtime/current` 与 `runtime/node/current` 是稳定链接（POSIX symlink/Windows junction），在启动/附着/切换/回滚时对齐，失败保留旧链接并记 `runtime_link_update_failed`。server 进程从副本启动，替换 App 不会删除旧目录；这里的 `web` 副本只服务浏览器与手机，桌面窗口加载 App 自带的 `Resources/ui`。`HERMIT_DESKTOP_STAGE_DIR` 覆盖时原地运行 stage，不复制。旧 build/deps/node、超 1h 的 `.tmp-*` 与陈旧 `.locks/*.lock` 由 GC 按下方规则回收，`runtime/` 自身及 `current`/`node/current`/`upgrade.json`/`upgrade.lock` 永不删除。F4a 开（`HERMIT_ROLE_LAYOUT=1`）时，安装/升级额外写出并校验角色布局：发布锚点 `runtime/<safeBuildId>-<platform>-<arch>-<releaseBuildKey>/` 保持完整旧布局与旧 `.hermit-runtime.json` 字段（不含 role 字段），旁边 0600 `.hermit-release.json` 单次写入 release 键、身份与 `dirs.{api,web,runner}` 映射；`runtime/api/<safeBuildId>-<platform>-<arch>-<apiBuildKey>-<releaseBuildKey>/` 只含 `server/`，`server/node_modules` 链到 `runtime/roles/deps/<depsKey>/node_modules`；`runtime/web/<webBuildKey>/` 为静态文件根（含 `index.html`，按 webBuildKey 跨发布、跨平台/架构共享；marker 的 release 字段与 `platform/arch` 为首次发布 provenance，不参与读取校验，返回身份取请求方 release）；存在 `server/src/roles/runner-main.ts` 时 `runtime/runner/<safeBuildId>-<platform>-<arch>-<runnerBuildKey>/`；`runtime/roles/deps/<depsKey>/`（`.hermit-deps.json`）与 `runtime/roles/node/<nodeKey>/`（`.hermit-node.json`）独立于旧顶层 `runtime/deps`/`runtime/node`，稳定链接仍只使用 `runtime/current` 与 `runtime/node/current`。角色目录与 `runtime/roles` 下已发布目录不就地改写：重复安装复用已有目录，同名目标 marker 不兼容时以 `runtime_dir_conflict` 拒绝且不覆盖；F4a 关时旧 GC 将顶层 `runtime/api|web|runner|roles` 归入未知目录跳过，F4a 开时按下方「旧运行时回收（GC）」的角色布局规则校验、保护与回收 |
| `update-state.json` | 上次展示过更新内容的版本基线 |
| `telemetry.json` | 费用/耗时/用量汇总 |
| `turn-durations.json` | Hermit 驱动的 Claude 回合最终 workedMs（按会话与回合；每会话最近 200 回合、全局 500 会话、180 天过期；可丢弃，丢失后退化到 transcript 原生时长或跨度） |
| `pricing.json` | 用户覆盖的模型价格 |
| `costs/ledger.sqlite` | 费用事实与 rollup（可丢弃重建；WAL 模式，`-wal` / `-shm` 同目录） |
| `read-model.sqlite`（含 `-wal` / `-shm`） | 读模型会话列表与搜索投影（0600，目录 0700；WAL 模式，可丢弃重建）；损坏或结构版本不兼容时隔离为 `read-model.sqlite.bak-<stamp>*` 并重建，只保留最近 3 组备份 |
| `read-model.json` | 旧版 v11 JSON 投影：首次以 SQLite 启动时由存储 worker 无损导入（保留每个会话的 `parserVersion` 与条目，不重新解析转录）后删除；仅在 `HERMIT_READ_MODEL_STORE=json` 或运行时回退时写入 |
| `settings-backups/` | Claude 设置写入前备份 |
| `logs/server.log` | 桌面壳启动的 server 进程输出（人类可读） |
| `logs/server.jsonl` | 旧单进程服务端结构化日志（JSON lines，0600）；轮转见「日志」 |
| `logs/supervisor-<bootId>.jsonl` / `logs/api-<bootId>.jsonl` / `logs/runner-<gen>.jsonl` | 监督模式角色日志（JSON lines，0600，`bootId` 由各角色进程启动时随机生成）：Supervisor、每个 API 子进程与 Runner 代际各写自己的文件（Runner 角色在绑定/握手阶段的失败也落 `runner-<gen>.jsonl`）；轮转与 `server.jsonl` 同规则；诊断导出按 `api-*`/`supervisor-*`/`runner-*`（含轮转段）发现并并入 `server` 来源 |
| `logs/service.log` | 仅 `HERMIT_SERVICE_MANAGED=1` 时追加的托管服务跳过记录（JSON lines，0600；每条 `{event:'server_service_skipped_busy', reason, ts, pid}`）；不轮转，不被 `/api/diagnostics/logs` 与导出读取 |
| `logs/service.out.log` / `logs/service.err.log` | macOS LaunchAgent 的 stdout/stderr（`StandardOutPath`/`StandardErrorPath`，目录随状态目录）；Linux systemd 输出进用户 journal（`journalctl --user -u <label>`）；Windows 任务计划程序不保证收集控制台输出 |
| `logs/client.jsonl` | 客户端上报的渲染层事件（JSON lines，0600；服务端接收时间、`bootId` 与 `deviceId` 由服务端补齐，客户端时间放 `data.clientTs`）；轮转同 `server.jsonl`，见「日志」 |
| `logs/config.json` | 日志级别持久基线（手改、重启生效）：`{"version":1,"default":"info","modules":{"ws":"debug"}}`；文件缺失时回退默认且不告警；文件损坏或 JSON/字段非法时整份回退默认并写 `log_config_invalid` |
| `logs/desktop.log` | 桌面壳结构化日志（JSON lines，0600）：启动里程碑、崩溃/无响应、渲染进程内存采样、本地 UI 缺失/加载与代理失败、本地 server 附着/恢复/显式停止（`server_attach`、`server_stop_requested`、`server_stop_result`、`server_detached` 等，不记 token/正文）等（`bindings.module:'desktop'`、`bindings.windowId`；URL 去掉 token；轮转同 `server.jsonl`）；升级后首次启动若首行不是 JSON，旧纯文本日志改名为 `logs/desktop.log.legacy` 保留且不参与门禁 |
| `logs/last-run.json` | 服务端本轮启动标记（0600，原子写）：`bootId`/`pid`/`startedAt`/`owner`/`port`/`buildId`，`uncaughtException` 后带 `exitReason:'uncaught'`；正常退出写 `server_stopped` 后删除，崩溃或强杀后留在原地下次启动报 `boot_unclean`；仅旧单进程启动或获得写权的 supervised API（激活时提交 boot）写，Supervisor 与 trial API 不写；可随时手动删除，只会丢失一次上次运行线索 |
| `logs/desktop-run.json` | 桌面壳本轮启动标记（0600，原子写）：`bootId`/`pid`/`startedAt`/`version`，`uncaughtException` 后带 `exitReason:'uncaught'`；正常退出写 `desktop_stopped` 后删除，异常退出后留原地下次启动报 `desktop_previous_exit`；可随时手动删除 |
| `token` | 本机令牌（0600） |
| `devices.json` | 已配对设备（0600，只存令牌的 sha256、名称与最后在线时间）；鉴权按 mtime/size 缓存异步读取，瞬态不可读时 fail closed（HTTP 503 / WS 握手关闭） |
| `audit.log` / `audit.log.1` | 安全事件流水（0600）；监督模式下唯一写者是 Supervisor，API 经控制面 `audit.record` 转交，desktop 壳的显式停止审计也由 Supervisor 直接写 |

系统服务定义不在状态目录：macOS `~/Library/LaunchAgents/dev.hermitai.server.plist`（非默认 home 为 `dev.hermitai.server.<sha256(home)[:8]>.plist`；隔离验收可用 `HERMIT_SERVICE_LAUNCH_AGENTS_DIR` 改指临时目录），Linux `$XDG_CONFIG_HOME/systemd/user/hermit.service` 或 `~/.config/systemd/user/hermit.service`（非默认 home `hermit.<hash8>.service`），Windows 任务计划程序 `Hermit Server`（非默认 home 加 `.<hash8>`；安装写 `<home>/runtime/bin/hermit-service.ps1`（0600，UTF-8 带 BOM `EF BB BF` 落盘以便 Windows PowerShell 5.1 与 7 均按 UTF-8 解码，薄同步 PowerShell 启动脚本：设置全部服务环境变量后前台执行 `node --import tsx <entry>` 并透传 node 退出码，不 detach/后台化），任务 XML Action 运行 `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <script>`；临时 XML 声明 `encoding="UTF-16"` 且落盘为 UTF-16LE 带 BOM，默认写 `<home>/tmp`，成功/失败均删除，`uninstall` 删除脚本，安装失败恢复旧脚本或删除新脚本；仅 `schtasks` 缺失时回退 PowerShell `Register-ScheduledTask`，`access_denied` 不回退）。服务定义与启动脚本只含稳定入口路径、日志路径、`PORT`/`HOST`、`HERMIT_OWNER`/`HERMIT_KEEP_AWAKE`/`HERMIT_SERVICE_MANAGED`/`HERMIT_LOG_FILE`、`PATH`，以及调用 CLI 时显式设置的 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`；不写 token，文件权限 0600（macOS plist/systemd unit/Windows 启动脚本），仅当前用户可读写。

### 旧运行时回收（GC）

- **候选**：`@hermit/runtime/gc` 校验 `runtime/` 下的 build 目录（目录名、`.hermit-runtime.json` 一致、结构完整、无符号链接逃逸）、`deps/<depsKey>`、`node/<nodeKey>`、超过 1 小时且无活跃锁的 `.tmp-*` 与 owner 已死且超过 1 小时的 `.locks/*.lock`；未知条目、校验失败/损坏条目跳过（无法校验的 build 存在时记 `unverified_present` 并跳过本轮 deps/node 回收）。只删除 `runtime/` 下的已知相对名，不越界、不跟随符号链接删除目标。
- **保护集**（任一命中保留）：`upgrade.json` 的 active、pending.target（含 backoff/paused）与 pending.fallback 指向的有效 runtimeDir；`current` 与 `node/current` 链接目标；活进程命令行引用 build 入口或 node 路径（进程快照不可得则整轮跳过 `snapshot_unavailable`）；`server.json` 中运行实例（pid 在快照中存活，或进程命令行含 `<runtime>/current/server/src/index.ts`）的 `runtimeBuildKey`/平台/架构/launcher 映射到的真实 `runtime/<...>-<buildKey>` 目录及其 node/deps（`runtime_instance_running`；即使 `current` 已切到新 build 也保护旧 build）；实例记录缺失/不可读/字段不一致/解析不到可信 build 时保护全部 build 并跳过 deps/node，记 `runtime_instance_unverified` 与 `unverified_present`；build/marker 最近使用宽限（默认 7 天，准备/启动/附着/切换触碰 marker；`HERMIT_RUNTIME_GC_GRACE_MS` 仅用于测试/验收覆盖）；复制/安装进行中的锁对应目录；deps/node 仍被任意保留 build、稳定链接或运行进程引用（反向引用计数，全派生自磁盘 marker/链接/状态，不写额外 state 文件）。`upgrade.json` 损坏时保护全部 build 并记 `upgrade_state_invalid`。
- **触发**：打包壳非 dev、未设 `HERMIT_DESKTOP_STAGE_DIR` 时，own runtime 准备并首次附着后约 60s 一次、延迟升级切换或回滚恢复成功后一次、每 24h 一次（均 unref）；development/external/stage 直跑不自动 GC。CLI `hermit cleanup [--dry-run] [--json]` 显式执行；服务/CLI 启动不自动全量 GC。多壳具同 home 时由 `gc.lock` 串行；已有 `upgrade.lock` 或 `ops.lock` 占用时不抢，记 `runtime_gc_skipped` 并留待下次。
- **删除与失败**：持 `gc.lock` 后重验保护集与 marker，异步分批删除并在持锁下复验；`--dry-run` 只输出将保留/删除项与原因，不写盘、不发 GC 事件。删除失败（占用 `busy`、权限 errno 等）记为 `deferred`，不重试循环、不阻塞主流程，留待下轮；CLI 真实执行仍退出 0 并在 stderr 警告。日志事件 `runtime_gc_started`（`trigger`/`protectedCount`）、`runtime_gc_completed`（`trigger`/`removed*`/`freedBytes`/`skipped`/`durationMs`）、`runtime_gc_skipped`（`reason`: `lock_busy`/`ops_busy`/`snapshot_unavailable`/`unverified_present`/`disabled`）与 `runtime_gc_entry_failed`（`kind`/`name`/`reason`/`result:'deferred'`），只含相对名、原因与计数，不含绝对 home/token。CLI `cleanup` 的 `cli_command` 只记 `command`/`ok`/`reason` 与计数（`removed*`/`freedBytes`/`deferred`），不含路径/参数。
- **手动与排障**：先 `hermit --home <home> cleanup --dry-run --json` 查看条目与保护原因；确认后去掉 `--dry-run`。锁忙/启动中返回非 0 `cleanup_locked`（`reason:'lock_busy'|'ops_busy'`），等切换/启动完成后重试；快照不可得返回 `cleanup_failed`；`deferred` 项无需强删，下次清理自动重试。`current`/`node/current`/运行中 build/服务当前 layout 与 node 不会被删；不要手工删除运行中 server 正在使用的目录或正式 `runtime/` 下的状态/锁文件。GPU/占用或权限问题看 `logs/desktop.log` 的 `runtime_gc_*` 行。
- **F4a 角色布局 GC（`HERMIT_ROLE_LAYOUT` 开）**：同一套 `runRuntimeGc` 走角色路径，`RuntimeGcSummary` 带 `roleLayout:true`、`plan.roles`/`removed.roles` 与 `counts.roles`。候选为发布锚点 `runtime/<anchor>`（校验旧 marker 与 `.hermit-release.json`）、`runtime/api|web|runner/<dir>`（校验角色 marker、结构与符号链接逃逸）、runner 代际 `runner/<gen>`、`runtime/roles/deps|node/<key>`（独立命名空间校验）与旧顶层 `deps/<key>`/`node/<key>`；未知/不可校验条目跳过。保护集全派生自磁盘：`upgrade.json` 的 active、pending.target（含 backoff/paused）与 fallback、`runtime/current` 与 `node/current`、`supervisor.json` 的 `activeRelease` 与 `rollbackTarget`（保留锚点及其清单映射的 api/web/runner 角色、api/web 角色目录）、活进程命令行引用、运行实例、复制中锁与最近使用宽限；保留锚点清单与保留 api/runner 角色 marker 的 `depsKey`/`nodeKey` 反向派生 `runtime/roles/deps|node` 的引用（旧顶层 deps/node 只按保留锚点旧 marker、`current`/`node/current` 与旧 build 引用派生）。runner 代际：trial/active/draining/unresponsive 及带 `unresponsive` 标记的记录保护匹配的 runner 角色；retired/dead 代际在 `outbox.jsonl` 非空/非法/有 `outboxDrained` 但校验失败、`interrupted.json` 有未 ack/不可读条目、`activeExports` 引用或不可知、宽限内时保护，全清才删除并释放角色引用。`outboxDrained` 只作 cleared 声明，GC 只读核对 `runner-outbox-ack.json` 的 `closed.observedThroughSeq`/`appliedCriticalSeq` 覆盖 outbox 完整行实际尾部 seq 与声明值（`meta.lastSeq` 滞后不作充分条件，不可读按 `meta_unreadable`），失败按 `runner_outbox_pending` 保护；`retired`/`dead` 记录在无匹配角色 marker 且 `runner/<gen>/` 目录不存在时视为已清扫而忽略（不置 `runner_unmapped`），目录存在但 marker 缺失仍 `runner_unmapped`；`activeExports` 优先取顶层（旧文件回退 `api.activeExports`），顶层 `activeExportsUnknown:true` 以 `runner_active_exports_unknown` 保护全部代际。
- **F4a 保守跳过与锁共享**：`upgrade.json` 损坏保护全部并记 `upgrade_state_invalid`；`supervisor.json` 缺失/不可读/形状非法或 `runners[]` 条目非法/无法映射时保护全部已验证锚点与角色、跳过 `roles/deps|node`，记 `runtime_instance_unverified` 与 `unverified_present`；不可校验角色/锚点跳过不删，存在 unverified 条目时同样跳过 `roles/deps|node`。GC 先读 `supervisor.json` 与 `gc.lock`：若有效且 `rollbackTarget` 非空、锁 owner pid 等于 supervisor owner pid（且非本进程、快照存活），整轮按 `lock_busy` 跳过且不碰锁；调用方自持锁（Supervisor 传入 nonce 且匹配）时不重新取锁、结束不释放，仍受 `ops.lock` 约束；非自持时按 `gc.lock` → `upgrade.lock` 忙 → `ops.lock` 顺序尝试，只释放本次自己取得的锁。`--dry-run` 只检查锁状态，不取锁、不写盘、不 fresh 重扫。真实删除前做 fresh 重验：代际重读条件与 supervisor/upgrade/锁；锚点重读 marker/清单/upgrade/current/宽限/进程/复制锁/运行实例/supervisor；角色重读 upgrade/current/宽限/复制锁/进程/supervisor；`roles/deps|node` 在锁内重扫角色 marker 与清单引用，旧顶层 deps/node 在锁内重读 upgrade/锚点旧 marker/`current`/`node/current`/supervisor 分析，任一新增引用即保护。日志事件沿用四个名称并按角色路径补充：`runtime_gc_started` 带 `roleLayout`/`protectedRoles`/`protectedGenerations`；`runtime_gc_completed` 带 `roleLayout`/`removedApiRoles`/`removedWebRoles`/`removedRunnerRoles`/`removedRoleDeps`/`removedRoleNodes`/`removedGenerations`；`runtime_gc_entry_failed` 带 `role`（generation 另带 `generation`）；`runtime_gc_skipped` 的 reason 增加 `upgrade_state_invalid`/`runtime_instance_unverified`/`unverified_present`；仍只含相对名、原因与计数，不含绝对 home/token，dry-run 不发事件。另有 `runtime_gc_outbox_drained_rejected`（`kind:'generation'`、`name:'runner/<gen>'`、`role:'runner'`、`generation`、`reason`：`ack_unreadable`/`ack_closed_missing`/`ack_observed_short`/`ack_critical_short`/`outbox_tail_unreadable`/`meta_unreadable`；仅非 dry-run、初始与 fresh 重验去重后记录）。
- **F4a 触发与 CLI**：`HERMIT_ROLE_LAYOUT=1` 的 Supervisor 启动完成后延迟 60s 跑一次（`trigger:'supervisor_startup'`）、之后每 24h 一次（`trigger:'supervisor_periodic'`），定时器 unref、同一时刻最多一轮（inFlight 跳过重叠触发），停止时取消定时器并等在途轮次结束，失败记 `runtime_gc_failed`；F4a 关不调度。`hermit cleanup`（及升级收尾调用）按进程环境的 F4a 开关选择 GC 路径；`cleanup --json` 增加 `roleLayout` 与 `counts.roles`，`plan`/`entries` 含 `role`/`roleDeps`/`roleNode`/`generation` 条目，`cli_command` 仍只记旧计数键。
- **旧 0.2.4 GC 边界与残余窗口**：真实 0.2.4 二进制的 GC 不读 `supervisor.json`、不识别 `.hermit-release.json` 与角色目录（锚点内 `.hermit-release.json` 被忽略，仍按旧 marker 验证；顶层 `runtime/api|web|runner|roles` 作为未知目录跳过），只按 `upgrade.json` 保护锚点；当前 F4a 关的旧路径 GC 与打包桌面壳的自动 GC（暂未传 `roleLayout`）同样如此。活/新鲜的 `runtime/.locks/gc.lock` 会让旧 GC 整轮跳过（`lock_busy`，`cleanup --json` 与 `--dry-run` 均 exit 1 `cleanup_locked`，不删任何条目、不写盘）。但 Supervisor 异常退出（SIGKILL）留下死锁或正常停止已按 nonce 释放锁后，旧 GC 会回收死锁/执行整轮并删除仅由 `api.rollbackTarget` 保护、未被 `upgrade.json` 引用的旧锚点（残余窗口）；随后新 Supervisor 记 `supervisor_state_invalid`（`reason:'rollback_anchor_missing'`）并以 `rollbackTarget:null` 启动。升级、回滚或清理前先确认没有 0.2.4 旧壳/旧 CLI 并发；需要保留 `rollbackTarget` 时不要在 Supervisor 停止释放锁后或死锁期间运行旧版 GC/旧壳清理。旧 GC 也不会进入 `runtime/api|web|runner|roles` 内部清理角色命名空间残留的 `.tmp-*`（仅 F4a 开的新 GC 保守清理）。

### 读模型持久化与备份

- 默认存储是 `read-model.sqlite`，由单独的存储 worker 作为唯一写者以 WAL 模式打开；文件权限 0600、状态目录 0700（`-wal` / `-shm` 与主库同权限）。主库是派生的投影，不是用户数据源：删除它（连同同目录同名 `-wal` / `-shm`）后会在下次启动或后台对账中从转录重建，不会丢失对话。
- 一致性备份：停止 server 后主库已做截断 checkpoint，复制 `read-model.sqlite` 即可单独恢复；若必须在线备份，须把 `read-model.sqlite`、`read-model.sqlite-wal`、`read-model.sqlite-shm` 作为同一组一起复制（只复制主库会丢失尚未 checkpoint 的已提交写入），恢复也按同一组放回。空闲时会自动做 `wal_checkpoint(TRUNCATE)`，写入后 WAL 会自动收缩，不会无限增长。
- 版本与迁移：`READ_MODEL_VERSION=11` 仍表示旧版 JSON 的形状与校验规则，也保存在 SQLite 的 `meta.read_model_version`；SQLite 自身结构版本是独立的 `PRAGMA user_version`（`STORE_SCHEMA_VERSION=5`；schema 5 的尾投影以 zstd 压缩 BLOB 落盘，打开 schema 2 保留主表并重建空尾表，打开 schema 3/4 清空重建尾表，主表与会话投影保留）。每个后端的解析语义版本 `PARSER_VERSION` 随每条会话/忽略记录保存，升级后只重算不匹配的会话。旧 v7/v9/v10 JSON 仍按既有规则以陈旧条目加载。
- 损坏或未知结构版本：启动时把主库及同组 `-wal` / `-shm` 改名隔离为 `.bak-<stamp>*`，新建空库并按后台流程重建，主线程不阻塞；隔离备份只保留最新 3 组。旧 `read-model.json` 损坏时同样隔离为 `.bak-<stamp>`，有效的 SQLite 库保留不动。若旧 JSON 比库内投影更新（例如运行时回退后写入），下次 SQLite 启动会整份替换导入。
- 回退：SQLite 启动打开/加载失败，或运行中存储 worker 退出、写入持续失败时，运行时切到旧版 JSON 持久化，并同步更新诊断：`/api/diagnostics/perf` 的 `readModelStore.mode="json"`、`fallback=true`、`fallbackReason` 非空，`readModelStatus().degraded=true`，性能快照的 `server.readModelStoreFallback` 预算指标变为 1。`fallbackReason` 取值：`boot-failed`（启动打开/加载失败）、`worker-exited`（存储 worker 退出或运行请求时已不可用）、`store-not-ready`（SQLite 尚未就绪时仍触发持久化的异常路径）、`write-fatal`（写入返回 `SQLITE_CORRUPT`/`NOTADB`/`FULL`/`IOERR`/`READONLY`/`PERM`/`CANTOPEN`/`NOMEM` 等不可重试错误）、`write-failed`（其他写入错误连续 3 个批次失败）。单次可重试写入失败不切回退：脏会话/忽略项/路径放回队列，等待下一次 debounce 重试。切换前会把未提交的脏项写入旧 JSON，不丢数据；下次启动 SQLite 会比较旧 JSON 与库内投影的更新时间，较新时整份导入并删除它。需要长期强制 JSON 时设置 `HERMIT_READ_MODEL_STORE=json`，此时不会创建或修改 SQLite 库，也不计为降级/回退。
- 清理：`.bak-*` 备份超出最近 3 组会自动删除；可以手动停止 server 后删除 `read-model.sqlite*`（含遗留 `.bak-*`）强制彻底重建，但不要删除 `config-backups/`、`state.json` 或运行时转录。

### 运行态 spool、连接队列与恢复

- **run spool 上限**：每 run 内存上限 8 MiB（超过后溢写到 `run-spool/`），每 run spool 上限 32 MiB，全局 spool 上限 128 MiB（均含异步写队列待写字节；待写字节按与 `JSON.stringify` 一致的迭代式 JSON UTF-8 字节估算（多字节与转义按最坏膨胀计入，任意深嵌套不误算，Invalid Date 按 `null` 计 4 字节），单条估算上限 64 MiB；快照 open-ack 与 append-ack 后释放对应待写估算，不双计），软水位 16 MiB 时由 spool worker 压缩为「快照 + 后续增量」，记录按 `writeChunkBytes`（256 KiB）分块写入。spool worker 崩溃或退出后按退避有限重试重建，已打开 run 从 spool 文件重建、截断不完整尾部并按 seq 重放未确认写，超过重试上限进入冷却并受控终止其 run。worker 不可用/冷却/放弃重建或 close 丢失时，由主线程异步删除 spool 与 `.tmp`（有限重试并记录失败），恢复时扫描清理无主残留文件与临时文件。达到硬上限、写入失败或磁盘满时受控终止该 run：走现有 `abort` 停止路径，日志记录 warn（`run_resource_limit`），并向客户端广播 `error`（code `run_resource_limit`，文案为「运行占用的资源超过上限，已停止」）。spool 文件只追加当前 run 的物化增量，不改写任何运行时 transcript。
- **生命周期**：run 结束、取消、会话删除或 server 关闭时删除 spool；客户端断线但 run 继续时保留 spool 供重连 `run_resync`；进程重启时清理孤立或不完整的尾部 spool。spool 位于 `STATE_DIR/run-spool/`，`HERMIT_STATE_DIR` 或测试隔离目录会一并隔离。
- **`/ws` outbound 与两阶段溢出**：每连接队列高水位 1 MiB、硬上限 4 MiB 或 4096 帧；广播只入队不阻塞，高水位后连续同 block delta 保序拼接合并（结构帧先断开）。`hello` 与 `run_snapshot` 的 `RunSnapshot` 回放内容按整帧字节预算裁剪：预算 `min(512 KiB, floor(硬上限 / 4))`，帧内各 run 公平分摊并结转未用余量，`seedItems` 优先、`events` 只保留最新连续尾部，元数据完整，发生裁剪时带 `truncated: true`；能力协商前 `hello` 无条件有界，完整状态仍只走 `run_resync`。升级 query `?capabilities=frame_chunks` 声明的连接会把超过硬上限的逻辑帧切成 `frame_chunk`（片预算 `min(256 KiB, floor(硬上限 / 4))`，每片按最坏 6 字节/码元转义加 512 字节信封余量计算，不低于 2 KiB 才分片），客户端重组原 JSON 后再按 `ServerMsg` 分发；逻辑帧不设固定大小上限，但每连接共享分片预算最多 2 个分片帧、等待中分片 payload 合计 ≤64 MiB（跨 outbound 与 resync 暂存共用一个预算，暂存帧不占普通 `pendingBytes`；`entries===0` 的单帧可任意大），预算拒绝与普通 backlog（4 MiB / 4096 帧）超限均在入队/暂存时立即走溢出断开；`queues.hub` 的 outbound 字节/帧按逻辑条目完整 payload 计，线缆帧数会更多。客户端 resync 请求经队列调度（每连接最多 2 个并发、当前查看会话优先、`resync_busy` 有限重试）。未协商 `frame_chunks` 的旧客户端对超大单帧保持既有行为。超过硬上限时：声明 `resync` 能力的新客户端以 4003（可重试 close code）断开，重连后经 `hello`、列表 revision 重拉、详情 HTTP 切片和活动 run 的 `run_resync` 分块全量替换恢复；未声明 `resync` 能力（含未协商 `frame_chunks` 的旧客户端）以 1013 断开，等价网络断开。诊断聚合计数在 `/api/diagnostics/perf` 的 `queues.hub`（outbound 字节/帧/最大字节/最大帧/合并次数、resyncActive），不含路径、标题或转录内容。
- **`/ws/term` 终端口径**：与 `/ws` 一致，硬上限只断开慢连接、不静默丢弃已连接流中的字节；终端另有 256KB 环形缓冲，重连 attach 回放环形缓冲尾部（截断后的 VT 屏幕精确恢复不在契约内）。高/低水位暂停与恢复 PTY 读取由 `HERMIT_TERM_QUEUE_HIGH_BYTES` / `HERMIT_TERM_QUEUE_LOW_BYTES` 控制，硬上限由 `HERMIT_TERM_QUEUE_HARD_BYTES` 控制（见上表）。既有发送路径已核对有界：PTY 读取块单帧 ≤64 KiB（最坏 JSON 转义约 384 KiB），attach 回放来自 256 KiB 环形缓冲（最坏转义约 1.5 MiB），均低于默认 4 MiB 硬上限，不需要 `frame_chunks`。

删除会话调用 SDK 原生 `deleteSession`，只删除 `<id>.jsonl` 和 `<id>/`（含 subagents）。只有 Hermit 起点记录、运行时还没有 transcript 的会话不调用原生删除，只清 Hermit 的状态与提示词绑定。Claude Code 的 `file-history/`、`session-env/` 等旁路数据**不会**清理。附件按 hash 共享，也不随会话删除。

### 监督模式（Supervisor 与 API）

监督模式（F2a）把服务端拆成 Supervisor 与 API 两个进程：Supervisor 持有公共端口、实例锁、鉴权运行态、写权裁决、审计与进程生命周期；API 子进程承载全部业务路由、WebSocket、run/终端执行、读模型与费用等（Runner 域 P2a 仍内嵌在 API，不单独成进程）。关闭或未命中时保持旧单进程（legacy）。当前默认关：`HERMIT_SUPERVISOR` 未设置且无 `state-migration.json` 的 `committed`、无有效 `runtime/supervisor.json` 时走旧单进程。

**入口与开关**

- 开关三态见 §1（`1`/`true` 开、`0`/`false` 关、未设/空自动、非法按关并记 `feature_flag_invalid`）；显式开需 `HERMIT_RUNNER_STORAGE` 为开，否则拒绝启动并输出 `[hermit] feature_flags_invalid: HERMIT_SUPERVISOR,HERMIT_RUNNER_STORAGE（supervisor_requires_runner_storage）`。
- 角色布局开关（F4a，`HERMIT_ROLE_LAYOUT`，见 §1）显式开时要求 F2a 解析为 Supervisor（显式开且 F1 开，或 auto 命中）；F2a 关闭/未命中时以 `[hermit] feature_flags_invalid: HERMIT_ROLE_LAYOUT,HERMIT_SUPERVISOR（role_layout_requires_supervisor）` 拒绝启动。F2a 自身的组合错误（如显式开缺 F1）优先按原原因拒绝；非法 F4a 值按关处理（仅 server 入口启动时写一次 `feature_flag_invalid`，CLI 纯解析不记），不影响启动。
- Runner 独立进程开关（F2b，`HERMIT_RUNNER_PROCESS`，见 §1）默认关；显式开要求 F2a 解析为 Supervisor、F4a 开且 F1 开，否则以 `[hermit] feature_flags_invalid: HERMIT_RUNNER_PROCESS,<依赖>` 拒绝启动且不写状态（`runner_process_requires_supervisor`/`runner_process_requires_role_layout`/`runner_process_requires_runner_storage`），上游 F2a/F4a 组合错误优先按原原因报告。当前默认关；F2b 关时 Supervisor/API 行为不变，不拉起 Runner。
- `--role=supervisor` 与不带 `--role` 共用同一套三态分流（命中则 Supervisor，否则旧单进程）。`--role=api`/`runner` 仅在 `HERMIT_SUPERVISED=1` 下有效，否则拒绝 `role_requires_supervised`；`--role=runner` 还要求 F2b 开（否则 `runner_role_not_enabled`）与正整数 `HERMIT_RUNNER_GENERATION`（缺失/非法拒绝 `runner_generation_required`，不回退 1）。Runner 入口固定启动顺序：写 `runner/<gen>/owner.json`（0600，自检非权威）→ `listenWithIpcFallback` 绑定 Runner socket（失败写 `runner_start_failed`/`runner_socket_failed` 并以退出码 71 退出，不握手）→ 连接 Supervisor IPC 发送 hello（必带实际绑定的 `socketPath`、`generation`、`capabilities`；缺失/空字段按 `bad_hello` 拒绝并记 `ipc_handshake_rejected`，hello 后不再发第二帧）→ Supervisor 登记 `trial` 后置 `active`；当前执行域尚未接入，握手后以 `runner_not_implemented` 退出 1。未知或空 `--role` 拒绝 `unknown_role`。`--handoff-candidate` 在确定 `--role=supervisor` 或无 `--role` 之后生效，P2a 仅打印 `[hermit] handoff_candidate: P2a 无交接指令，退出` 并退出，不写状态、不监听、不拉起任何进程（交接由后续阶段启用）。所有入口拒绝以 stderr 一行 `[hermit] <code>: …` 结束、退出码 1。
- 入口确定角色后固定本进程日志角色（legacy / supervisor / api / runner），之后的模块加载与日志写入按角色分文件（见 §4）。

**状态与启动仲裁**

- `runtime/supervisor.json` 是监督模式状态的唯一写者产物（字段见 §2），只有 Supervisor 写；每次写后 reconcile `server.json`（先写 `supervisor.json` 再派生 `server.json`，崩溃后下次启动重写）。入口自动模式只是读取该文件与 `state-migration.json` 做判定；Supervisor 不读业务或迁移文件。
- 启动先仲裁上一轮状态：若 `handoff` 为 `prepared`/`committed`，交接候选仍存活或不可验证时拒绝 `handoff_in_progress`，旧 owner 仍存活或不可验证时拒绝 `live_instance`（`instance_guard_rejected`）；都确认已退出则按 handoff 恢复并记 `supervisor_handoff_recovery`。随后取得 `instance.lock`（Supervisor 是唯一持有者；API 子进程不持锁），校验并重写状态文件。
- `activeRelease` 解析两条路径：发生接管活 API 或 handoff 恢复且上一轮记录的 release 仍可用（`apiDir/server/src/roles/api-main.ts` 存在且 `webDir` 目录存在）时沿用记录（路径 a，`activeReleasePath:'a'`；F4a 开时记录的 release 还须与锚点 `.hermit-release.json` 的 `releaseBuildKey`/`buildId` 及 `dirs.{api,web}` 一致，否则改按锚点重解析）；否则使用 Supervisor 自身所在 release 作为锚点（路径 b）：F4a 开且锚点含有效 `.hermit-release.json` 时取清单 `dirs.api`/`dirs.web`（相对 `runtime/`）作为 `apiDir`/`webDir`，release 身份取清单（`activeReleasePath:'b_release'`）；缺清单、清单无效、旧锚点或 F4a 关时回退旧布局（`releaseAnchor=apiDir=anchorDir`、`webDir=<anchorDir>/web/dist`，`activeReleasePath:'b_legacy'`）。`server.json` 的 release/运行时身份字段随 `activeRelease`。
- 构建身份：无 `--role` 的锚点入口命中 Supervisor 时以 `legacy_entry_bootstrap` 启动（`--role=supervisor` 为 `role_supervisor`），命令行保持锚点入口。`supervisorBuildKey` 取发布清单 `supervisorBuildKey`（旧布局为 runtime 构建键），`releaseBuildKey` 取 `activeRelease.releaseBuildKey`，`apiBuildKey` 取角色布局清单的 `apiBuildKey`（旧布局回退 API 记录或 supervisor 键）。health/`server.json` 顶层 `runtimeBuildKey`（及 `runtime*`/`buildId`）为 release 身份（角色布局下 `runtimeBuildKey=releaseBuildKey`），`supervisor.buildKey=supervisorBuildKey`、`api.buildKey` 为 API 进程上报的键，`runners:[]`。角色布局下 API 子进程报告的键必须等于 `HERMIT_API_BUILD_KEY` 且与角色 marker 的 `apiBuildKey`/`releaseBuildKey` 一致，否则 API 启动失败（不混用 release/runtime 键与 API 键）。角色入口（`roles/api-main.ts`）的 runtime 身份解析上溯 role marker，`runtimeBuildKey` 恒取 `releaseBuildKey`。
- `api.rollbackTarget` 仅从上一轮 `runtime/supervisor.json` 沿用（P2b 不写新值，产品写入/清空/切流归 P3）：F4a 开且目标通过校验（`releaseAnchor` 存在、`.hermit-release.json` 与五字段一致且 `apiDir` 入口与 `webDir` 目录可用；旧布局无清单时要求 `apiDir`/`webDir` 为锚点旧路径且可用）才保留，启动即长期持有 `runtime/.locks/gc.lock`（锁忙记 `gc_lock_busy` 告警一次并后台重试，不阻塞启动）；F4a 关或目标无效/不可用则忽略并记 `supervisor_state_invalid`（`reason`：`state_invalid`/`rollback_target_requires_role_layout`/`rollback_anchor_missing`/`rollback_manifest_missing`/`rollback_manifest_invalid`/`rollback_target_mismatch`/`rollback_target_unusable`，`result:'ignored'`），按状态无效走缺失初始化、不建锁。正常停止、`SIGTERM`/`SIGINT`、stdio 退出与启动失败按 nonce 释放（`gc_lock_released`）；异常退出不删除，由下次启动按死 pid 回收（唯一候选有序选举，单当选者复验陈旧实例后摘除，防双持有）。
- `previous.trial` 清理：启动时上一轮记录的非 `stopped` trial 若本轮未再跟踪（死 pid、身份不匹配或已终止确认）即置 `state:'stopped'` 并写 `endedAt`/`reason:'trial_takeover'`，记 `api_trial_failed`（`reason:'trial_takeover'`, `result:'stopped'`）；仍存活且通过身份验证的 trial 保留；已 `stopped` 幂等不重写。
- 拉起 API：`process.execPath --import tsx <apiDir>/server/src/roles/api-main.ts --role=api`，cwd `<apiDir>/server`，注入 §1 列出的环境变量（Electron 运行时加 `ELECTRON_RUN_AS_NODE=1`；F4a 角色布局另注入 `HERMIT_ROLE_LAYOUT=1` 与五个角色构建键）。API 监听自己的内部 Unix socket 并通过 `api.endpoint` 上报；active API 在完成写者激活后上报 `api.ready`（带 socketPath），之后每秒上报 `api.stats`（`statsSeq`、`activeRuns`/`drainableRuns`/`activeTasks`/`activeTerminals`/`activeExports` 与当前 `writeLease` 摘要）。
- 运行时回收调度（F4a 开）：Supervisor 启动完成后调度 GC，启动延迟 60s 一次（`supervisor_startup`）、之后每 24h 一次（`supervisor_periodic`），均 unref、不重叠，停止时取消定时器并等在途轮次；调度读取当前自持 `gc.lock` nonce 传入 GC，持锁期间整轮 `lock_busy` 跳过且不触碰锁；F4a 关不调度。

**公共端口、health 与停止**

- Supervisor 监听 `PORT`/`HOST`。`GET`/`HEAD /api/health` 由内存状态直答（不动 API）：先异步同步 token 文件再按鉴权规则判定，失败按鉴权中间件的错误响应返回；排空期间仍可读并带 `X-Hermit-Shutting-Down: 1`。健康体在旧单进程字段（`ok`/`app`/`version`/`buildId`/`runtime*`/`pid`/`pgid`/`port`/`host`/`bootId`/`startedAt`/`owner`/`logFile`/`tokenRequired`/`activeRuns`/`drainableRuns`/`activeTasks`/`activeTerminals`/`terminalDisabled`/`protocolEpoch?`/`serverTime`/`timeZone`）之上带 `supervisor:{pid,bootId,buildKey}`、`api:{pid,bootId,buildKey,available}`、`runners:[]`、`switchState:'idle'`、`countsKnown`；顶层 `pid`/`bootId` 为 Supervisor。计数来自 `api.stats` 心跳缓存（5 秒有效），过期或不可得时 `countsKnown:false`，计数按保守下限 `max(lastKnown,1)` 给出，`activeExports` 保留上次值。
- `POST /api/server/stop` 由 Supervisor 直答：先过同一鉴权与来源校验，非本机 owner header 返回 403 `local_owner_required` 并写审计与 `server_stop_rejected`（`reason:'not_local_owner'`）；JSON body 上限 2 MiB（超限 413 `request_too_large`，非对象 400 `request_malformed`）；`activeRuns`/`activeTasks`/`activeTerminals`/`activeExports` 任一非零且 `confirm!==true` 返回 409 `server_busy`（带计数与 `countsKnown`）并记审计与日志 `server_stop_rejected`（`reason:'busy'`）；通过后记审计 `server.stop_requested` 与日志 `server_stop_requested`，先回 `{ok:true,stopping:true,pid,bootId}`（Supervisor 的 pid/bootId），再进入停止流程。请求体 `intent` 仅白名单 `'switch'` 有意义，其余忽略；缺省按普通停止处理（marker `reason:'api'`）。排空期间除 `/api/health` 外全部返回 503 `{error:'服务正在关闭',code:'server_draining'}` 并带排空头，upgrade 同样 503。
- 其余 HTTP 路径与 WebSocket upgrade（仅 `/ws`、`/ws/term`，其他路径直接断开）转发到当前 active API 的内部 Unix socket；API 未就绪或无 socket 时返回 503 `{error:'服务暂时不可用',code:'server_unreachable'}`。转发剥离 hop-by-hop 头与客户端自带的全部 `x-hermit-supervisor-*` 头，注入 `x-hermit-supervisor-internal: 1`、真实 `peer`/`host`/`origin`/`xff`/`connection-id` 与（公网入口命中时的）`public-entry`；WS upgrade 转发原始头后按字节管道，不解析帧。
- 停止流程：`server_stop_requested` 后置 `api.state='draining'` 并写盘，`terminateApi` 等待 API 退出（见下「终止确认」）；确认退出后置 `api.state='stopped'` 写盘并清理：停心跳与 trial、revoke 当前 holder、停安全刷新、关闭公共 server（1.5 秒后强制断开）、仅显式停止时写 `server.stop.json`（`reason` 为 `api`/`switch`/`SIGTERM`/`SIGINT`，异常退出不写）、释放 `instance.lock`、关 IPC server、清 API socket、删除 IPC 密钥、启动失败时恢复上一轮状态文件、按 nonce 释放持有的 `gc.lock`、写 `supervisor_stopped` 日志并 flush 后退出。终止未确认时不释放锁并保持运行（重置 stopping）；`SIGINT`/`SIGTERM` 只记 `server_stop_requested {reason,result:'accepted'}`；stdio 关闭按正常退出（`reason:'stdio'`，退出 0）；未捕获异常按 `start_failed` 终止 API、记 `supervisor_uncaught` 后退出 1；`unhandledRejection` 只记 `unhandled_rejection`；公共 server 出错记 `supervisor_server_error` 并清理退出 1。启动失败记 `supervisor_start_failed`、释放本次取得的 `gc.lock` 并恢复上一轮状态文件；未捕获异常等异常退出保留 `gc.lock` 不删。
- API 心跳：每 `HERMIT_API_HEARTBEAT_CHECK_MS` 检查 `api.stats`，超过 `HERMIT_API_HEARTBEAT_TIMEOUT_MS` 视为无响应（`api_unresponsive` warn）。API 异常退出且非主动停止时进入重启循环：最多 `HERMIT_API_MAX_RESTARTS` 次，延迟 `min(2000, 200 × attempt)`ms；先终止确认旧 API、revoke holder、清 socket，再 grant 新 API；超限记 `api_restart_failed` 清理退出 1；成功记 `api_restarted`，失败记 `api_start_failed`。
- 旧版本过渡停止路径（0.2.4 桌面壳）：默认普通停止写 `reason:'api'`，旧壳看到 `api` marker 视为用户显式停止，进入停止态而不会自动拉起；只有确认没有附着（adopted）的 0.2.4 旧壳在线时，升级切换才可使用 `intent:'switch'`（避免旧壳把切换误判为外部停止或与之竞争）；旧壳在线时不得用 `switch`。`runtime/upgrade.json` 由桌面/CLI 协调器写，Supervisor 只读，P2a 不执行自动升级切换动作（更新切换流程归后续阶段）。

**内部 IPC、认证与控制面边界**

- 内部 socket 路径、回退与权限见 §2。Windows 命名管道路径未实测。陈旧 socket 清理只删除属主与类型匹配且连接被拒的条目，不按名字批量删文件。
- 内部 IPC 认证：Supervisor 生成 `runtime/ipc/<supervisorBootId>.key`（32 字节随机，0600），连接建立后先发 32 字节随机 nonce，客户端以 `proof = HMAC-SHA256(key, "hermit-ipc-v1\n<role>\n<supervisorBootId>\n<clientBootId>\n<nonce>")` 应答（`timingSafeEqual` 校验），握手 5 秒超时。拒绝原因 `bad_hello`/`bad_role`/`bad_boot`/`bad_proof`/`bad_pid`/`timeout`/`unsolicited`，记 `ipc_handshake_rejected`。帧为 4 字节大端长度 + UTF-8 JSON，单帧上限 1 MiB，出站队列超过 4 MiB 断连；协议层另支持二进制流帧（长度最高位 `0x80000000` 标记，body 为 4 字节 header 长度 + UTF-8 JSON header `{streamId,seq,meta?}` + 原始负载，header ≤64 KiB、单帧上限同为 1 MiB），JSON 帧线格式不变，旧 JSON-only 对端兼容。Runner 角色的 hello 必带正整数 `generation`、`capabilities` 与非空 `socketPath`（先 bind 后握手）。Supervisor 控制面只接受 `api` 角色（runner 域 P2a 保留方法名但未启用）。
- 控制面消息：API → Supervisor：`api.endpoint`、`api.trialReady`、`api.ready`、`api.stats`、`api.activateWriter{epoch}`、`api.releaseWrite{epoch}`、`api.reconnected{apiBootId,pid}`、`audit.record`、`security.origin_rejected`、`security.refresh`、`security.remoteStatus`；Supervisor → API：`security.state`、`api.writeLease{epoch,state,holder}`、`api.grantWrite{epoch}`、`api.drainWrite{epoch}`、`api.shutdown{reason}`。未知方法拒绝 `ipc_unknown_method`；所有被拒请求记 `ipc_request_rejected`（role/connectionId/requestId/method/reason/result:'rejected'）。
- `api.startTrial`/`api.stopTrial`（仅非 trial 的 holder 可调，其余会话以 `write_lease_stale` 拒绝）：启动写 `state.trial`（starting）→ spawn trial API（`HERMIT_API_MODE=trial`）→ 等 `api.trialReady`（`HERMIT_API_TRIAL_READY_TIMEOUT_MS`，默认 30 秒）→ 记 ready（apiBootId/pid/socketPath?/processStart?/readyAt）并返回 `{ok:true,attemptId,targetApiBuildKey,apiBootId,pid,socketPath?}`；错误 `api_trial_in_progress`/`api_trial_unavailable`/`api_trial_exited`/`api_trial_ready_timeout`；`api.stopTrial` 终止确认后清 socket 与状态（`stopped`），幂等返回 `{ok:true,stopped:false}`。
- `runner.handoff.ack`：P2a 仅校验写权（`requireHeld`）并记 `api_handoff_ack`（apiBootId/pid/epoch/result:'accepted'），返回 `{ok:true,accepted:true}`，不执行任何交接动作（P2b/P2c 才启用）。`runner.ensure`/`runner.drain`/`runner.shutdown` 与其余 `runner.*` 在 P2a 同为占位：通过写权校验后分别拒绝 `runner_role_not_enabled` / `rpc_capability_unsupported`；P2a 的执行域仍全部内嵌在 API。
- `audit.record` 边界：event 名须匹配 `/^[A-Za-z0-9_.:-]{1,80}$/`，detail 须为对象且 JSON ≤64 KiB；trial 或当前不持写权的 API 被拒（`not_holder`/`not_activated`/`stale_epoch` 等）；带身份（apiBootId/writeEpoch）的记录须匹配当前 holder 与 epoch；成功后由 Supervisor 追加写 `audit.log` 并回 `{ok:true}`。

**写权状态机与写权门**

- 状态机：`free → granted → held → releasing → free`。`free→granted`（grant，epoch+1，holder 变更）、`granted→held`（activateWriter，epoch 不变）、`held→releasing`（drain，epoch 不变）、`releasing→free`（release，epoch+1，holder=null）；失败边 `granted→free`（激活失败/超时，`grant_failed`，epoch+1）、`held→free`（revoke，epoch+1）。epoch 只在 holder 变化时递增，永不复用；对同 holder 重复 grant、重复 activateWriter、重复 drain、按 `(apiBootId,epoch)` 重复 release 都幂等（grant 会重推并重发 grant 指令）。
- 每次状态变更先持久化 `runtime/supervisor.json` 并同步 `server.json`，再推送 `api.writeLease {epoch,state,holder}`；对 holder 的 `granted` 推送等价 `api.grantWrite`。Fencing 规则：`writeEpoch !== lease.epoch` → `stale_epoch`；holder 不是本 API 或租约 `free` → `not_holder`；租约 `granted` → `not_activated`；要求 `held` 的操作在 `releasing`/`free` 也报 `not_activated`。这三个是统一的写权拒绝码。
- 激活（active API）：连上后先收 `security.state` 与 `api.writeLease`，并立即以 grant 窗口只读启动；收到 `api.grantWrite(epoch)` 后 `beginGrantAcceptance(epoch)` → 激活写者（停旧 writer、迁移/入口门、重载 token 与鉴权快照、配置恢复、加载回合用时、遥测写者、重置设备缓存、预载提示词绑定与任务清单、重载队列、启用 app-state writer、清扫孤儿、启用 boot 标记并提交本轮 `last-run.json`、打开 outbox 门并启动 runtime worker）→ `api.activateWriter{epoch}`（15 秒超时）→ Supervisor 置 `held` 并推送。激活失败、超时或 `{ok:false,reason}` → `abandonGrant`（`granted→free`，`grant_failed`）并终止该 API（`api_start_failed`）。
- 排空（旧 holder）：Supervisor drain（`held→releasing`）推 `api.writeLease`；API 本地标 draining → 停写资源（flush app-state/回合用时、停 writer 与 outbox、关只读投影/费用连接等）→ `flush()` 等审计队列 ack → `api.releaseWrite{epoch}`（15 秒超时）→ Supervisor 校验后 `releasing→free`（epoch+1）。重复 drain/release 幂等，不提前 release；超时触发释放超时处理（`HERMIT_WRITE_LEASE_RELEASE_TIMEOUT_MS`）。
- 写权门：supervised API 启动即安装，legacy 不安装。写只允许在 `held`（及 `granted` 的本地 grant 窗口）。HTTP：`/api` 上非 `GET`/`HEAD`/`OPTIONS` 请求返回 503 `{error, code}`，`code` 为 `api_draining`（error「API 正在排空」）或 `api_not_writer`（error「API 暂无写权限」）；WS `/ws` 与 `/ws/term` 的新 upgrade 同样以 503 JSON 返回同一 error/code。已建立的 WS 连接保留只读消息：`/ws` 允许 `ping`/`pong`/`client_state`/`session_watch`/`run_resync`/`run_resync_cancel`，其余业务消息以同一 code 失败并关闭；`/ws/term` 允许 `ping`/`pong`/`client_state`/`terminal_list`/`terminal_attach`/`terminal_detach`，其余终端动作以同一 code 失败。持久化写入调用 `assertCanWritePersistentState`，不满足抛 `WriterGateError`（同一 code）。区分：曾持权且处于 `releasing`，或曾持权后已 `free`/被 revoke 的旧 holder → `api_draining`；trial 或从未获授权的 API → `api_not_writer`；同一 API 重新获得 grant/held 后清除 draining。`api_draining`/`api_not_writer` 是内部错误码，未加入 `packages/protocol` 的协议错误枚举，只随 503/WS error 透出，Web 不按码分支，仅展示 message。
- 崩溃恢复表（Supervisor 启动/接管时按记录租约、存活 API 的身份匹配（pid + processStart + 角色命令行 + apiBootId/buildKey）与 activeRelease 选择）：

  | 记录租约与现场 | 恢复动作 |
  | --- | --- |
  | `held` 且 holder 存活、身份匹配、未卡死 | `keep_held`：原样保留租约，不重发；其他仍存活的 API 仅在身份匹配时终止，否则跳过（`skip_identity_mismatch`）。holder 已死/不匹配/无响应时 revoke 到 `free`（epoch+1），转 free 分支 |
  | `releasing` 且 holder 存活可用 | `resume_releasing`：重发 `api.drainWrite`，等其 `api.releaseWrite` 后再置 `free`；否则 `free`（epoch+1）转 free 分支 |
  | `granted` 且 holder 存活可用、attempt 可用 | `resume_granted`：重发 grant（同一 epoch，不重启该 API）；否则 `free`（epoch+1）排除失败 holder 后转 free 分支 |
  | `free`（或上面转来）且记录的 active API 存活、身份匹配、可响应、非 trial、非 draining | `regrant_active`：对该 API 发新 epoch grant → 其重载 → activateWriter → `held` |
  | 其余 | `start_new_api`：按 activeRelease 解析结果 spawn 新 API |

  恢复动作绑定到目标 API 的重连：API 以同一 apiBootId/pid 重连时顺序为 `security.state` → `api.writeLease` → 恢复动作（`resume_granted` 重发 grant、`resume_releasing` 重发 drain 等）；`start_new_api` 直接起新进程。恢复日志 `api_recovery_planned`、`api_recovery_session`、`api_recovered`/`api_recovery_failed`。`activeRelease` 解析同「状态与启动仲裁」的路径 a/b。

**接管、残留清理与终止确认**

- 进程身份验证（`verifyRoleProcess`）按平台启动身份 token 与命令行核对角色：pid 已退出为 dead，无身份信息但存活为 unverifiable，启动标识或命令行不符为 mismatch。只接管记录在案且身份完全匹配的 API；不匹配绝不发信号并记 `api_takeover_rejected`。
- 启动时清理残留 API（`cleanupResidualApis`）：扫描 `run/api-*.sock` 与记录路径，经 Unix socket 以本机 token 探 `/api/health`（800ms 超时、64 KiB 上限）。无响应只清陈旧 socket；有响应时依次核对：pid 在跳过集→`identity_mismatch`，socket 名中的 apiBootId 与 health.bootId 不符→`boot_mismatch`，进程身份非 match→按 `process_start`/`command`/`unverifiable`/`dead` 跳过，匹配→终止确认（SIGTERM 等 2 秒、SIGKILL 等 1 秒）后删 socket，记 `api_residual_cleanup`（`reason:'residual'`, `result:'cleaned'`）；未终止确认记失败（`terminate_unconfirmed`）。
- 终止确认（`terminateApi`）：有子进程句柄时先等自然退出，再发 `api.shutdown{reason}` 等 8 秒、SIGTERM 等 2 秒、SIGKILL 等 2 秒；无句柄时只对身份验证为 match 的已记录 pid 执行同一流程。未确认记 `api_kill_unconfirmed`；无响应进程记 `api_unresponsive`，升级到强杀记 `api_killed`。不按进程名批量杀。

**失联与重连（S-e）**

- API 与管理端连接断开时立即清除本地 grant 窗口、丢弃审计队列并进入只读。失联分类：trial→`retry_exit`；持有租约（`held`/`releasing`/`granted`）且身份为当前 holder，或租约 `free` 且本进程未 draining→`wait_bounded`；其余→`retry_exit`。`retry_exit` 等待 `HERMIT_SE_RETRY_MS × HERMIT_SE_RETRY_ATTEMPTS` 后按 `ipc_disconnect` 退出 1。`wait_bounded` 在 `HERMIT_SE_WAIT_MS`（默认 60 秒）内轮询 `runtime/supervisor.json`，发现新的 `owner.bootId` 与 `ipcSocketPath` 后以同一 `apiBootId`/pid/角色/mode 重新完成 HMAC 握手（`validateApiHello` 按恢复表或本 Supervisor 的 expectedPid 校验，必须带 `apiSocketPath`）；连上发 `api.reconnected{apiBootId,pid}` 并保持只读，直到新 Supervisor 依次重放 `security.state` → `api.writeLease` → 恢复动作（`api.grantWrite` 或 `api.drainWrite`）。超时仍未重连且仍持 `releasing`/`held` 时先排空写者再退出 1；重连等待期间不写任何持久状态、不自行激活。
- 重连后的写权与恢复完全由新 Supervisor 的重放决定；API 只处理不比当前 epoch 旧的租约。

**试运行 API（trial）**

- trial API 只读：无写权（写权门拒绝持久化写与新 WS 升级），不跑迁移/入口门、不清扫孤儿、不提交 boot 或写 `last-run.json`、不建 SQLite writer/outbox/watcher、不消费 outbox、不清理 spool、不挂公共路由（只监听自己的内部 socket），只读加载 token（不创建 token 文件）、配置与 app-state。审计请求仍走 `audit.record`，因无写权被 Supervisor 拒绝、本地丢弃队列。周期上报 `api.stats` 但不影响公共 health 的 active API 记录。trial 退出/终止记 `api_trial_failed`（`trial_stop`）与 `api_exited`（`trial_exited`）。

**鉴权运行态与安全刷新**

- Tailscale/serve 与公网入口探测、允许来源、owner token 同步统一由 Supervisor 探测并计算，推 `security.state`（版本号递增）给 API；API 只接受更大版本，收到首个快照前使用 fail-closed 覆盖（仅信任回环，公网模式保持开启）。API 遇到被拒 Origin 经 `security.origin_rejected` 上报，Supervisor 5 秒防抖后强制刷新。
- 周期：在线 60 秒、离线（installed 且非在线）15 秒刷新一次；启动首次刷新最多等 750ms，超时仍以 fail-closed 开端口；每次刷新前同步 token 缓存与当前 token 文件。
- 来源元数据信任边界与转发头处理见 §4 与 [SECURITY.md](SECURITY.md)。token 跨进程同步：Supervisor 在 health/stop 鉴权前与每次安全刷新前经异步文件读取同步 `token`（按 inode/size/mtime 缓存，替换后按单 fd 重读，串行化防止旧读覆盖新值）；API 激活时重读 `token` 并在缺失时生成（原子写 0600）；`HERMIT_TOKEN` 环境变量存在时恒优先，接口轮换返回 `token_env_managed`。
- 安全刷新日志 `security_state_refreshed`（`publicMode`、`result:'ok'|'failed'`、`reason`：`startup`/`origin_rejected`/`timer`/`api_request`/`remote_status`）。

**审计、日志与诊断**

- `audit.log` 单写者：legacy 由 server 自己写；监督模式下 Supervisor 是唯一写者，supervised API 启动时把审计 sink 改为桥接：每条记录进有界队列（2048 行/2 MiB，单请求超时 2 秒，队满或失败丢行），经 `audit.record` 交给 Supervisor；trial 与失权 API 本地丢弃；`flush()` 等所有已入队行被确认或丢弃。排空顺序固定为：停写资源 → `flush()` 等审计 ack → `api.releaseWrite`。
- 角色日志与行格式见 §2 和 §4：legacy 写 `logs/server.jsonl`；Supervisor 写 `logs/supervisor-<bootId>.jsonl`；API 写 `logs/api-<bootId>.jsonl`。非 legacy 行 bindings 带 `bootId`、`role`（`supervisor`/`api`）、`pid`，API 另带 `supervisorBootId`；legacy 只带 `bootId`。`server_started`/`server_stopped`/`boot_unclean` 在监督模式下由激活的 API 写入自己的角色日志；`logs/last-run.json` 只由 legacy 或激活的 API 写。
- 诊断聚合与导出：supervised API 的诊断导出把 `logs/api-*.jsonl` 与 `logs/supervisor-*.jsonl` 并入 `server` 来源（匹配 `/^(api|supervisor)-.*\.jsonl$/`，按最新写入优先排序），与 `server.jsonl` 等共用每来源 20 MiB、总量 60 MiB 的预算，超限从最旧数据截断并置 `truncated:true`；`GET /api/diagnostics/logs?source=server` 与导出同样能查到角色日志。旧单进程只读 `server.jsonl`。
- 新增结构化日志事件（只记稳定 id、原因码、计数与耗时，不记正文、工具负载、令牌或 IPC 密钥）：
  - Supervisor：`supervisor_started`（reason/port/owner/pid/bootId/buildKey/supervisorBuildKey/releaseBuildKey/apiBuildKey/构建与 runtime 标识/activeReleasePath/result）、`supervisor_stopped`（reason/exitCode/port/pid/bootId/buildKey/supervisorBuildKey/releaseBuildKey/apiBuildKey/result/apiPid?）、`supervisor_start_failed`（reason/result:'failed'）、`supervisor_state_invalid`（reason/result:'ignored'，warn）、`gc_lock_acquired`（pid/retried?/result:'acquired'）、`gc_lock_busy`（reason:'lock_busy'/result:'deferred'，warn，每次占用只记一次）、`gc_lock_released`（pid/reason/result:'released'|'missing'|'not_owner'|'failed'）、`supervisor_handoff_recovery`（fromBootId/candidatePid?/state/result）、`supervisor_uncaught`、`supervisor_server_error`（reason）、`supervisor_state_write_failed`（code）、`instance_guard_rejected`（reason）、`security_state_refreshed`、`server_stop_requested`/`server_stop_rejected`/`server_stop_marker_failed`、`feature_flag_invalid`（legacy 入口写入 server 日志）。日志只含键、原因码与计数，不含绝对路径。
  - API 生命周期与恢复：`api_started`、`api_spawn_error`（reason）、`api_exited`（pid/apiBootId/reason）、`api_start_failed`、`api_restarted`、`api_restart_failed`、`api_unresponsive`（warn）、`api_killed`（warn）、`api_kill_unconfirmed`（warn）、`api_takeover_rejected`、`api_recovery_planned`、`api_recovery_session`、`api_recovered`、`api_recovery_failed`、`api_residual_cleanup`（apiBootId/pid/reason/result）、`api_trial_started`、`api_trial_ready`、`api_trial_failed`（reason：`trial_stop`/`trial_takeover`/…，result）、`api_handoff_ack`（apiBootId/pid/epoch/result:'accepted'）。
  - 写权与 IPC：`api_write_lease`（action/epoch/holder/原因码/result；被拒动作记 `action:'denied'`）、`ipc_request_rejected`（warn）、`ipc_handshake_rejected`（warn）。
- 未单独列出的 `server_started`/`server_stopped`/`boot_unclean`/`http_rejected`/`http_error`/`ws_*` 等既有事件保持旧语义，写入所属角色的日志文件。

### Runner 存储布局与迁移（F1）

`HERMIT_RUNNER_STORAGE=1`（默认关闭）把 Runner 域状态切到 `STATE_DIR/runner/<gen>/`（见上表），并在写回路径引入 outbox 与运行态快照；关闭时沿用旧路径与直接写回，不创建 `runner/`、`state-migration.json`、`backups/`、`migrated-legacy/`。开关只在启动时读取，改动后需重启 server（先停止旧 server）。

- **首次开启自动迁移**：server 取得 `instance.lock` 后、创建 `RunnerDomain`/`RunManager` 前，持 `STATE_DIR/runtime/.locks/ops.lock`（最多等 3s，忙则 `ops_lock_busy` 失败）执行，状态写 `STATE_DIR/state-migration.json`：
  1. 全新迁移（无状态文件或上次 `rolled_back`）：扫描旧布局并校验形状（`queue.json` `{queues:[]}`、`runs.json` `{runs:[]}`、`processes.json` `{processes:[]}`、`task-inventory/*.json` 对象）；旧 `processes.json` 仍有活进程（`live_processes`）或其他活实例（`instance_running`）时拒绝。校验通过写 `prepared`（0600）。
  2. 备份旧条目到 `backups/state-migration-<stamp>/`（目录 0700、文件 0600，临时目录校验 checksum 后 rename；保留最近 2 份含当前；checksum 与记录一致才复用已有备份），并在备份内容上再校验形状。
  3. 从备份构建新代 `runner/<gen>/`（只复制 `queue.json`、`runs.json`、`processes.json`、`task-inventory`；不复制 `run-spool/`，`session-runtime.json` 与 outbox 文件由运行时按需创建；临时目录校验精确文件集合与 checksum 后 rename）。
  4. 原子写 `committed`，再把旧条目逐项移入 `migrated-legacy/<stamp>/`（同卷 rename；跨卷复制校验后删源；目标已存在则校验后删源；源与目标均缺视为不一致 `move_inconsistent`），完成后记 `state_migration_completed`。移动前会再查活进程、调用方传入的活跃工作、以及旧布局是否与 `prepared` 记录一致（不一致 `source_changed`，保持 `prepared`）。
- **崩溃与重入**：迁移失败不回滚已完成步骤（`prepared` 阶段失败时旧数据保持原样；写 `committed` 后移动失败则停在 `committed` 由下次启动幂等续移），server 在 stderr 打印 `[hermit] state_migration_failed: <reason>`、释放实例锁并退出 1，下次启动自动续跑：
  - `prepared` 续跑清理遗留 `.tmp-*` 与新代临时目录，重扫旧布局；若旧入口在 `prepared` 期间改过旧数据（文件集合或 checksum 与记录不符），丢弃旧备份与旧新代，按当前旧数据以新 `stamp` 重新 `prepared`（自愈）；一致则复用并校验备份，继续构建、提交、移动。
  - `committed` 续跑不再重建或重新备份：新代缺失报 `generation_missing`；移动完整则静默返回 `already_committed`（不记 started/completed 日志）；只移动了一部分则续移剩余条目；新旧不一致报 `move_inconsistent`。
  - `state-migration.json` 不可读或结构非法报 `state_file_invalid` 并保持原文件。
- **旧入口 gate（F1 未开启）**：server 在取得 `instance.lock` 后、读取 Runner 状态前评估迁移状态，gate 只读、不改状态也不清理临时目录：无状态文件、`prepared`、`rolled_back` 允许启动；`committed`（完整、未完整或数据不一致）拒绝启动，stderr 打印 `[hermit] state_migration_committed: ...`、释放锁并退出 1（reason 为 `legacy_moved`/`move_incomplete`/`move_inconsistent`）；状态文件不可读、畸形或字段非法时保守拒绝，错误码同为 `state_migration_committed`、reason `state_file_invalid`。先于迁移的单实例守卫（已有活实例或 `instance.lock` 被占）失败（退出 75）时，不创建迁移状态/备份/新代目录，也不写 `state_migration_*` 日志。
- **回到旧路径（导出回退）**：已在 `committed` 且要回到旧入口时，先停止 server（运行中与活跃工作会阻断导出），再执行 `hermit export-legacy [--state-dir <STATE_DIR>] [--json]`（显式 `--state-dir` 优先于 `--home` 与 `HERMIT_DESKTOP_HOME`/`HERMIT_STATE_DIR`/`HERMIT_HOME`，缺省 `~/.hermit-ai`；数据目录取 `HERMIT_DATA_DIR`，未设时同状态目录；代际取 `HERMIT_RUNNER_GENERATION`，默认 1）。需要写入的操作（清理残留新代或导出）持 `ops.lock` 并在锁内重读状态：
  - 无状态文件或 `prepared`：无需导出，返回 `result:'no_export_needed'`；已是 `rolled_back`：返回 `already_rolled_back`（若残留新代目录，锁内重读确认仍为 `rolled_back` 后删除，`cleanedGeneration` 反映是否清理）。
  - `committed`：检查活实例（`server_running`）、当前代 `processes.json` 活进程（`live_processes`）、当前代 `run-spool/` 非空（`run_spool_nonempty`），以及空闲判据 `evaluateRunnerIdle` 的活跃 run（`active_runs`）、排队消息（`queued_messages`）、设备撤销待办（`runtime/revoke-pending.json` → `revoke_pending`）、未 ack 关键 outbox 事件（`unacked_critical_outbox`）及调用方传入的活跃计数；任一项非零即拒绝（reason `active_work`，附 `blockers` 与 `idle` 明细），状态保持 `committed`。
  - 校验新代条目齐全（`generation_incomplete`）与形状（`invalid_generation`）；把 `queue.json`、`runs.json`、`processes.json`、`task-inventory` 写回旧路径（临时文件 + 校验 + 替换 + 再校验）。若旧路径目标已存在且内容既不同于待导出来源、也不同于迁移快照 checksum（`record.checksums`），拒绝 `legacy_target_changed`（附 `entry`），不覆盖。
  - 导出并校验成功后原子写 `rolled_back`（失败 `state_write_failed`，保持 `committed`），再删除 `runner/<gen>/`（保留 `backups/`；失败 `cleanup_failed`，状态已为 `rolled_back`），成功返回 `result:'exported'`。除 `cleanup_failed` 外失败均保持 `committed`，不自动改 `HERMIT_RUNNER_STORAGE`；导出成功后需自行关闭 F1（取消或置 `0`/`false`）再启动旧入口，若仍开着 F1 启动会按 `rolled_back` 重新迁移。
  - 退出码：0 成功（`exported`/`no_export_needed`/`already_rolled_back`）；1 失败（`export_legacy_failed`，`reason` 含 `state_file_invalid`、`ops_lock_busy`、`active_work`、`invalid_generation`、`generation_incomplete`、`legacy_target_changed`、`export_failed`、`export_verify_failed`、`state_write_failed`、`cleanup_failed` 或底层 errno）；64 用法错误（`--state-dir` 缺值/空值、未知参数、多余位置参数）。`--json` 成功输出 `{ok:true, command:'export-legacy', result, state, generation, exported, cleanedGeneration}`；失败输出 `{ok:false, command:'export-legacy', code:'export_legacy_failed', reason, message, state, ...}`，`active_work` 附带 `blockers`/`idle` 等诊断字段，`legacy_target_changed` 附带 `entry`。
- **关闭开关后的回退注意**：旧入口只依据 F1 开关与 `state-migration.json` 状态决定是否放行；`prepared`、`rolled_back` 可直接用旧入口启动（不会自动清理半截新代或临时目录；`rolled_back` 残留用 `export-legacy` 清理，`prepared` 残留可在确认无活实例后人工删除 `runner/<gen>/` 与 `.tmp-*`）。上次迁移失败停在 `prepared` 时，重新开启 F1 启动会按当前旧数据自愈续跑；要放弃迁移回到旧入口可直接关闭 F1 启动，状态文件保留，后续再开 F1 仍按该状态处理。

### dev 与正式实例

开发实例与正式实例互不干扰：状态在 `~/.hermit-ai-dev`，端口 8788，项目、偏好、置顶/归档、附件也各用各的，dev 不会读写正式数据目录 `~/.hermit-ai`。需要另指数据目录时显式设置 `HERMIT_DATA_DIR`；token、进程和运行状态始终留在 `~/.hermit-ai-dev`。`pnpm dev` 的编排锁是 `STATE_DIR/supervisor.json`（`app:'hermit-dev'`、编排 supervisor pid 与子进程组），与产品监督状态 `STATE_DIR/runtime/supervisor.json` 是两份文件：dev 脚本只读写自己的编排锁，产品文件只由监督模式 Supervisor 写（F2a 关闭时不存在）；dev 启动/停止时做 F2a 判定只读 `state-migration.json` 与 `runtime/supervisor.json` 的有效性，两者可并存互不覆盖。

dev 脚本 `scripts/dev-server.mjs` 在 dev 状态目录根写 `<STATE_DIR>/supervisor.json` 作为 dev 编排锁（worktree 为 `<worktree>/tmp/dev-state/supervisor.json`），记录 dev supervisor 的 pid 与拉起的进程组，供 `pnpm dev --takeover` 接管上一套 dev 环境；它只由 dev 脚本读写，与 `runtime/` 下的运行时布局、升级状态及锁无关。产品 Supervisor 的状态文件 `runtime/supervisor.json` 同名不同物：路径在 `runtime/` 内，由产品 Supervisor 写（F2a 关闭时不创建，见「监督模式」）；dev 脚本不写入、不接管、不清理产品文件，只在校验 F2a 自动模式时只读 `runtime/supervisor.json` 与 `state-migration.json`，产品进程不读写 dev 编排锁，两者生命周期与清理逻辑互不相干。

### 配置保护与恢复

- `config.json` 的写入都在 `config.json.lock` 内串行进行：先写提交意图，再原子替换 config，随后更新 `config-backups/last-good.json`；单次中断会按意图修复，不会丢已提交配置。`GET /api/preferences` 是纯读，检测与修复在启动、配置 watcher 与写前锁内完成。
- 检测到 config 与 `last-good` 不一致（外部修改、旧版本直写、探针误写等）时进入待确认状态：界面提示选择「恢复上一份配置」或「保留外部修改」，写操作返回 409 并保持只读浏览；外部原文件先备份到 `config-backups/external-*.json`，无法写备份时拒绝改动。待确认期间删除会话和置顶/取消置顶仍可用（只改会话状态，侧栏排序清理延后）。
- config 损坏、不可读或缺失且没有可用基准时不会覆盖原文件：能读则备份为 `config-backups/orphan-*.json`，不可读则原子移入 `config-backups/orphan-unreadable-*.json`，再提示「以空配置继续」（二次确认）；连备份/隔离都写不了则启动失败、原文件保持原样。带可用基准但 config 不可读时，界面提供「重新检查」与「恢复上一份配置」，恢复通过移入 `config-backups/external-unreadable-*.json` 完成，不要求原文件可读。
- 恢复备份目录有上限：`last-good.json` 保留一份，其余 `external-*`/`orphan-*` 只保留最新 20 份且总量不超过 20 MB，超出按时间清理最旧的。
- 共用同一个 `config.json` 的 server 必须同版本：升级或切换版本前先停掉旧实例，不要让新旧 server 同时写同一个配置目录。被新实例判为外部修改的配置可以恢复或用「保留外部修改」收编，不会被静默覆盖。
- 恢复/保留成功后 revision 继续递增，`revision-floor` 防止恢复旧备份后修订号回退；不要手工删除 `config-backups/`、intent 或 floor 文件。

## 3. 构建与安装

```bash
pnpm install
pnpm start              # 构建前端并启动
pnpm build              # 只构建 web
pnpm perf:entry-bytes   # 测量 web/dist 入口/关键 chunk 的 raw 与 gzip 体积
pnpm perf:entry-bytes:check  # 对照 tests/perf/perf-entry-baseline.json 检查入口字节预算
```

`pnpm build` 先运行 `packages/export/scripts/build-assets.mjs` 生成并校验 `@hermit/export` 的 `src/generated/{copy,locales,styles}.ts`（文案描述符、编译 catalog、从 `web/tokens/*.json` 与 `web/src/styles` 生成的 CSS 模块），并比对 `copy.ts` 宏文案与三份 `.po` catalog 的 msgid/译文，再构建 web。生成物已提交；改了 `packages/export/src/copy.ts`、`packages/export/locales/*.po`、`web/tokens/*.json` 或 `web/src/styles` 后，用 `pnpm -C packages/export build:assets` 重新生成。转录行 DOM 虚拟化只改 `web/src`（`App.tsx`、`utils/virtualRows.ts` 等）与 `workspace.css`，不新增服务端变量；CSS 变更同样需要 `pnpm build` 并同步生成物。桌面 stage 的 `--skip-web-build` 分支也会执行 `node packages/export/scripts/build-assets.mjs --check`，生成物缺失、过期或 catalog 缺/多/空译文时失败；可单独验证：

```bash
node desktop/scripts/stage-server.mjs --arch=arm64 --skip-web-build
```

桌面打包（Electron 壳会拉起本地 server，窗口只是浏览器；开发壳只开窗口，连 `pnpm dev`）：

```bash
pnpm desktop:dev        # 只开开发壳窗口，连已在跑的 Vite
pnpm desktop:stage      # 把 server 与 web/dist 打进可移植 stage（打包时 web/dist 另复制为 Resources/ui）
pnpm desktop:dist       # 按本机架构打包、签名并公证：Hermit.app + Hermit-<version>-<arch>.dmg
pnpm desktop:dist:arm64 # Apple Silicon 包（可在任意 Mac 上构建）
pnpm desktop:dist:x64   # Intel 包（可在 Apple Silicon 上构建）
pnpm desktop:dist:all   # 两个架构并行构建，web 与 Electron main 只构建一次
pnpm desktop:dist:fast  # 本地验证用：不公证、不打 dmg，只出 Hermit.app
pnpm desktop:dist:arm64:fast  # 同上，指定架构
pnpm desktop:dist:x64:fast    # 同上，指定架构
pnpm desktop:dist:all:fast    # 两个架构并行，各自的 Hermit.app 放进 dist/mac-<arch>
pnpm desktop:release    # 只构建：两个架构 + dmg + 更新 zip/blockmap + latest-mac.yml
pnpm release 0.2.0      # 发版全流程（准备版本、构建、发布、验证 feed），见 §5
pnpm desktop:install    # 把打好的 App 安全替换到 /Applications
pnpm runtime:stage      # 生成包含 node/ 的便携 stage（server + web/dist + node + .hermit-stage.json）
pnpm runtime:dist       # 构建 stage 后生成 Hermit-runtime-<version>-<platform>-<arch>.tar.gz|zip
pnpm runtime:dist:fast  # 跳过 web 构建的本地归档（等同 --fast）
```

便携运行时构建（固定 Node、stage 与归档）：

- 固定版本与各平台官方下载地址/SHA-256 唯一来源是 `desktop/node-runtime.json`；`fetch-node.mjs` 下载并校验官方 `SHASUMS256.txt`/配置 `sha256`，只保留 `bin/node`（win32 `node.exe`）、`LICENSE` 与 `.hermit-node.json`，解包前校验目录列表防穿越，宿主平台运行 `node --version` 核对版本。缓存位于 `desktop/.cache/node-runtime/<version>-<platform>-<arch>/`（已 gitignore），`.locks/<version>-<platform>-<arch>.lock` 串行化并发构建（含 `desktop:dist:all` 共享下载）。`stage-server.mjs` 接受 `--platform=darwin|linux|win32`、`--arch=arm64|x64`（只允许宿主平台/架构，拒绝交叉构建）、`--stage-dir`、`--skip-web-build`；`package-runtime.mjs` 接受同样的平台/架构与 `--stage-dir`，另有 `--output-dir`、`--skip-stage`（复用现有 stage）与 `--fast`。`--offline` 或 `HERMIT_NODE_BINARY` 只有显式加 `--allow-unverified-node` 才可用（本地调试/离线验收），且打印未校验警告；生产 stage 不允许跳过固定版本与 SHA-256 校验。
- 归档内容从 stage 派生：stage 根内容 + `hermit`/`hermit.cmd` + `VERSION`（与 `desktop/package.json` 一致）+ `SHA256SUMS`（不含自身）；保留 POSIX 可执行位。`hermit`/`hermit.cmd` 模板由 `@hermit/runtime/wrapper` 生成；归档根包装解析自身目录，安装后包装解析 `<home>/runtime/node/current` 与 `<home>/runtime/current`。归档包含 Electron-free CLI 入口 `server/src/cli/index.ts`；缺失该入口时包装报明确错误并以 127 退出。
- Windows 可选签名：设置 `HERMIT_WIN_SIGN_CERT`（40 位证书 SHA-1 指纹或 `.pfx` 路径），可选 `HERMIT_WIN_SIGN_PASSWORD` 与 `SIGNTOOL_PATH` 后，打包前用 signtool 对 stage 内 `.exe`/`.dll` 签名（含 `node.exe`），但跳过 `claude-agent-sdk-win32-<arch>/claude.exe` 保持 Anthropic 原始签名；未设置时不签名，SmartScreen 可能提示未知发布者。

便携运行时 CLI（Electron-free，`server/src/cli/index.ts`，由打包 Node 以 `--import tsx` 直接运行；复用 `@hermit/runtime` 的 `LocalServer`/`HostPaths`/布局、升级协调器、锁与日志，不依赖 Electron）：

- 入口与包装：归档根 `<archive>/hermit`（同目录 `node/` + `server/`）用于首次安装/启动；安装后写 `<home>/runtime/bin/hermit`（POSIX 0755）与 `hermit.cmd`（0600），包装可从其他工作目录、经 symlink 调用且不引用归档副本；`<home>/runtime/current` 与 `<home>/runtime/node/current` 指向当前构建与固定 Node。归档根与安装后包装均透传参数并以子进程退出码退出；归档缺失 CLI 入口时报错 127。
- 命令：`install [archive|dir]`（默认取归档/安装目录上下文）、`start`、`stop`、`restart`、`status [--json]`、`logs [--lines N]`（默认 100，范围 1–2000，合并 `logs/server.log` 与 `logs/desktop.log` 尾部并脱敏）、`open`（只打印访问 URL 与 token 文件路径，不读取/输出 token）、`upgrade <archive|dir> [--if-idle] [--downgrade] [--force]`、`service install|uninstall|status [--json]`、`cleanup [--dry-run] [--json]`、`export-legacy [--state-dir <STATE_DIR>] [--json]`。`install --service` 在安装运行时后串联 `service install`（幂等；服务安装失败时保留已安装运行时并返回失败，`--dry-run` 只预览）。`cleanup [--dry-run] [--json]` 调用 `@hermit/runtime/gc` 对指定 `--home` 执行显式 GC：`--dry-run` 列出将保留/删除的条目与原因且不写盘，真实执行打印删除计数并以 stderr 警告 deferred 项；锁忙返回非 0 `cleanup_locked`，快照不可得返回 `cleanup_failed`，已说明的 deferred 仍退出 0。`export-legacy` 把已迁移到 `runner/<gen>/` 的 Runner 存储写回旧路径并标记 `rolled_back`，前置条件、阻断项与退出码见 [Runner 存储布局与迁移](#runner-存储布局与迁移f1)。
- 全局选项：`--home`（优先级 `--home` > `HERMIT_DESKTOP_HOME` > `HERMIT_STATE_DIR` > `HERMIT_HOME` > `~/.hermit-ai`）、`--state-dir <dir>`（状态目录，优先于 `--home` 与环境变量；供 `export-legacy` 指定隔离或非默认状态目录）、`--port`（`--port` > 有效 `HERMIT_DESKTOP_PORT` > 8787）、`--json`、`--force`、`--confirm`、`--if-idle`、`--dry-run`、`--lines N`、`--downgrade`、`--service`。输出中文 `[hermit]` 行；`--json` 输出单行 `{ ok, command, ... }`，失败含稳定 `code`/`reason`/`message`。
- 退出码：0 成功（含 `--if-idle` 忙碌跳过、`cleanup` 完成含 deferred、`status` 运行中、服务命令成功/幂等无需改动、`export-legacy` 的 `exported`/`no_export_needed`/`already_rolled_back`）；1 失败/拒绝（忙碌、降级未确认、升级失败已回滚、`status` 未运行、`rollback_unavailable`、`cleanup_locked`/`cleanup_failed`、`export_legacy_failed`、服务安装/卸载/查询失败/忙卸载拒绝等）；2 需要人工处理（升级失败且回滚不可用/回滚失败，`upgrade_rollback_failed`）；64 参数/用法错误；65 不支持（服务管理器不可用 `service_unsupported`：`no_systemd`/`no_launchd`/`no_schtasks`/`access_denied`、electron-only 服务目标 `service_target_incompatible`、electron-only 运行时 `runtime_launcher_unavailable`）。
- 安装：先按生成规则校验归档/目录根 `SHA256SUMS`（只校验普通文件；缺失/非法/路径穿越（绝对路径、`..`、`\`、`:`）/经符号链接解析/文件缺失/哈希不符/未列出的普通文件返回 1、`archive_integrity_failed` 与稳定 reason，不复制、不写 active/链接且错误不含绝对路径），再校验 `.hermit-stage.json`、`VERSION`、Node launcher 与 node marker/二进制，`ensureRuntime` 复制/复用 build 并共享 `deps/<depsKey>` 与 `node/<nodeKey>`；写 wrappers 与 `runtime/upgrade.json` 的 `active`（保留无关 pending）。`HERMIT_ROLE_LAYOUT=1` 时还要校验 manifest 的 `roleKeys` 与归档根 `.hermit-release.json`（缺失/无效/不匹配分别返回 1、`archive_invalid` 与 `role_manifest_missing`/`release_manifest_invalid`/`release_manifest_mismatch`），安装/升级按锚点与角色布局落盘（见 `runtime/` 条目），重复安装复用已发布目录且不重写 release/角色 marker，同名目标内容不一致时返回 `runtime_dir_conflict` 不覆盖；F4a 关时按旧布局安装，归档与安装的既有输出和 `upgrade.json` 字段不变。桌面壳 `Resources/stage` 内部路径不要求 `SHA256SUMS`。运行中服务探测为 `unauthorized`（401/403）或缺少 `runtimeBuildKey` 时以 `server_running` + `identity_unverified`/`runtime_build_unknown` 拒绝且不写状态；服务以另一个 build 运行时同样拒绝（`server_running`）；比 active 旧需 `--downgrade`/`--force`（`active_newer`）；版本无法比较需 `--force`（`active_unknown`）；`--dry-run` 只预览。electron-only 旧运行时返回 65（`runtime_launcher_unavailable`）。
- 启动/停止/状态：`start` 在服务已安装启用时更新稳定链接并调用管理器 `ensureStarted()`，校验 pid/runtime marker 后给出 `managedBy:'service'`、`serviceManaged:true`（服务失败退回 detached 时 `managedBy:'shell'`），否则以 node layout 启动或附着现有 server（`mode`/`pid`/`buildId`/`buildKey`/`launcher`）；`stop` 走 `LocalServer.stop`，忙碌且非交互默认拒绝并返回活跃 runs/tasks/terminals 计数（`busy`），`--force`/`--confirm` 或交互确认后经 `/api/server/stop` 排空等待退出（任意 intent 退出 0，服务管理器不重启），写 `server.stop.json`（0600，`reason:'api'`）；`restart` = 停止后启动；`status --json` 给出 `running`/`state`/`reachable`/`pid`/`port`/`url`/`buildId`/`buildKey`/`launcher`/`platform`/`arch`/`nodeVersion`/`nodeKey`/活跃计数/`installed`/`active`/`pending`/`upgrade`/`service`（`service.status()`），未运行时退出 1；`open` 打印 `http://127.0.0.1:<port>` 与 `<home>/token` 路径（`--json` 仅 `tokenFile`/`tokenExists`，无 token 值）。
- 升级与回滚：`upgrade` 在修改任何状态前同样校验归档 `SHA256SUMS`（`archive_integrity_failed` + 稳定 reason），运行中探测到 `unauthorized` 或缺少 `runtimeBuildKey` 分别以 `server_running` + `identity_unverified`/`runtime_build_unknown` 拒绝且不写入 pending/复制目标；之后复用 `ServerUpgradeCoordinator`（`switchToTarget`）与既有锁、停止 marker、health/server.json/buildId/buildKey 校验、回滚和 pending 状态机：运行中默认仅在空闲时切换；忙碌且未 `--force`/`--confirm` 返回 1 与计数，`--if-idle` 返回 0 `outcome:'skipped'` 且不复制目标 runtime；同 buildKey 为 `noop`（0）；目标比 active 旧必须显式 `--downgrade`（否则 `downgrade_required`），非交互还需 `--force`/`--confirm`（否则 `downgrade_confirm_required`）；版本无法比较且 buildKey 不同需 `--force`（`version_unknown`）；新版本启动失败自动回收新进程、恢复链接与旧 server（`upgrade_failed`、`outcome:'rolled_back'`、`rolledBack:true`，退出 1），旧布局不可回滚时返回 2（`upgrade_rollback_failed`、`outcome:'rollback_failed'`、`reason:'rollback_unavailable'`）。显式 CLI 升级失败不留下本次 pending；旧 build 保留在 `runtime/` 供回滚。停止状态升级直接对齐链接/启动目标，失败回滚链接并保持停止。服务启用时停旧（API `intent:'switch'` 退出 0 不重启）→校验新 layout→更新链接→`ensureStarted()`→校验 health pid/bootId/`runtimeBuildKey`，任一步失败停新、回滚链接并 `ensureStarted()` 恢复旧服务；回滚目标为 electron-only（无 `node/`）时服务不能启动，CLI 返回 65 `service_target_incompatible`（`reason:'electron_only'`）并提示改用桌面壳，桌面壳退回壳 spawn。
- 访问与安全：`GET /` 返回 Web UI；`/?token=<本机令牌>` 是一次性交接；`/api/*` 需 `Authorization: Bearer`，`/api/ws-ticket` 换一次性 WS ticket。CLI 仅从 `<home>/token` 在内存读取令牌发给本地服务，令牌不进 argv、stdout/stderr 或日志；`logs` 输出会替换本机令牌、`Bearer`、敏感 query/JSON 字段与 `x-hermit-token`/`authorization` 头为 `[REDACTED]`。
- 结构化日志（`logs/desktop.log`）：`cli_command`（仅 `command`/`ok`/可选 `reason`/`buildKey`/`pid` 与 `cleanup` 的 `removedBuilds`/`removedDeps`/`removedNodes`/`removedTemps`/`removedLocks`/`freedBytes`/`deferred` 计数，不含参数、位置参数、令牌、home 绝对路径或消息正文）、`cli_install`、`cli_start`、`cli_stop`、`cli_upgrade`（成功与失败/拒绝都写稳定 `reason`/计数/构建标识/pid，不记令牌/正文/绝对路径）；`cli_error` 仅记未预期错误类别。`logs`/`--help`/用法错误不写 `cli_command`。`export-legacy` 另记 `state_migration_started`/`state_migration_completed`/`state_migration_failed`（见「日志」），`cli_command` 失败带稳定 `reason`。成功/拒绝行为同时沿用 `LocalServer`/升级协调器与 GC 的既有 `server_stop_*`/`server_upgrade_*`/`runtime_link_update_failed`/`runtime_gc_*` 事件。
- 系统服务命令：默认不开启。`service install` 安装并启用当前用户级服务（登录时自动启动、崩溃时由管理器重启、显式停止后保持停止）；`service uninstall` 关闭并移除；`service status` 查询。`--json` 顶层稳定字段：`ok`/`command:'service'`/`action`/`state`（`not_installed|installed_disabled|installed_enabled|unsupported|unavailable`）/`kind`（`launchd|systemd|schtasks|unknown`）/`label`/`managedRunning`/`lastResult`，有值时带 `pid`/`reason`；`install` 附加 `serverRunning`/`changed`/`alreadyEnabled`/`handoverDeferred`，`uninstall` 附加 `changed`/`serviceStopped`/`detachedServerRunning`（manager 停止时另带 `stop`），`status` 附加 `serverRunning`/`serverPid`/`serviceManaged`/`handoverDeferred`。运行中安装不打断现有 server：第二实例被服务管理器的 RunAtLoad 拉起后由 server B1 忙守卫零文件副作用退出 0，记 `service_handover_deferred {reason:'server_running'}`，`install` 返回 `handoverDeferred:true`，`status` 显示已启用但当前非管理器托管；下次启动/登录/切换由服务接管。卸载时若当前 server 由管理器拉起：空闲或确认后先显式停止（API 退出 0）再 bootout/disable/Delete；忙碌非 TTY 默认拒绝（`code:'busy'`），`--force` 或 TTY 确认才继续；若 server 由壳 detached 启动只删单元，不停止 server（`serviceStopped:false`、`detachedServerRunning:true`）。服务管理器不可用（无 systemd/launchd/schtasks 或权限不足）退出 65 / 稳定 `service_unsupported`，不反复提示；`electron-only` 运行时不能作为服务目标，返回 65 `service_target_incompatible`。服务命令与 `service_*` 日志只记 `kind`/`label`/`reason`/`handover`/`stopped` 等，不记 token、绝对 home 或环境值。
- 验收：`pnpm runtime:verify --archive <tar.gz|zip> [--scenarios=1,2,3,4,5,6,7,8] [--json[=<path>]] [--real-service]` 运行真实归档的隔离验收（macOS arm64 已跑场景 1–8；场景 1 冷安装，2–4 生命周期/升级/服务 mock，3–4 用 `tests/fixtures/fake-claude-cli.mjs`，5 覆盖 GC dry-run/真实删除/引用计数/锁忙/失败 deferred，6 覆盖隔离 fake manager 与 `--real-service` opt-in 的一次真实 LaunchAgent 验证，7 覆盖 F2a Supervisor 入口：F1+F2a 开启时经 `--role=supervisor` 启动，核对 legacy health/`server.json` 顶层字段与 `supervisor`/`api` 记录、角色进程（`--role=supervisor`、`roles/api-main.ts`）、角色日志文件与 `last-run.json`，停止后以 F2a 关闭重启并确认旧单进程布局不产生角色日志或 API，8 覆盖 F4a 角色布局离线部分：F4a 开归档冷安装后核对锚点旧布局 + `.hermit-release.json`、`runtime/api/<dir>`/`runtime/web/<key>`/`runtime/roles/{deps,node}` 与链接、marker、单段锚点 `upgrade.json`，重复安装复用不重写，再经现有启动路径启动/停止并离线升级到共享 web 目录的 ad-hoc 下一版本；F4a 关归档核对旧目录树、无 release/角色目录且 F4a 开拒绝无 `roleKeys` 归档；健康角色身份字段与角色 API 命令行断言留给后续 Supervisor 集成；证据写主工作区 `artifacts/portable-runtime/<runId>/`，含脱敏状态/日志快照与未运行平台命令；不消耗真实模型额度）。Linux/Windows 的 stage/归档/CLI 分支已参数化但未在对应宿主实跑，见脚本 summary 的 `unrunCommands`。

安装用 `desktop:install`，不要手工 `rm -rf /Applications/Hermit.app` 再复制。服务挂在状态目录下，安装不会停止 server、不等待端口释放、也不因活跃会话/任务/终端而拒绝：脚本先核对端口上的 server 是否 Hermit、有无本机 token 不匹配（401/403 直接失败，`--force` 不绕过）、校验旧壳与 `/api/health`，按命令行+路径只结束目标 App 的旧壳（SIGTERM 后等 4–5s 再按身份复核升级 SIGKILL；`--force` 只跳过等待优雅退出，不代表中断会话/任务），校验签名后用同目录 rename 原子替换。新壳启动后脚本在 25s 内轮询校验：壳命令行指向目标路径、`desktop.log` 新增 `server_attach`（`appVersion`、`serverPort` 匹配目标端口、`serverPid` 为已有 server 或新拉起、`mode` 为 `adopted` 或 `spawned`、`runtimeLauncher`）、`/api/health` 的 pid 不变且进程身份匹配；但旧版壳空闲退出时会先停掉自己的 server，安装前健康应答的活跃会话/任务/终端均为 0（旧应答缺终端字段时按 0）时允许新壳自行拉起 server（`mode:'spawned'`，不要求 pid 不变），忙碌时仍要求原 server pid 与身份不变；失败自动停止新壳并回滚重启旧 App。退出码 0 成功（含 `--dry-run`）、1 安装或校验失败且已回滚、2 回滚失败或旧备份缺失（打印手工恢复步骤）。安装前已有运行中的 server 时，只有 `beforeHealth.runtimeLauncher` 为 `electron` 或缺失（旧 server）且新壳仍附着该既有 server 才保留旧版备份（点前缀目录，打印路径，因旧 server 仍以旧 App 二进制运行）；`node` launcher 的 server 从 `<home>/runtime` 运行，不保留旧 App 备份；旧 server 空闲退出并由新壳拉起新 server 时不保留旧版备份；没有 server 时删除备份。失败时打印脱敏后的 `desktop.log`/`server.log` 尾部（替换 token 与 `Bearer`）。`--dry-run` 只报告会做什么；`--force` 不改变 server。

隔离验收不碰正式 `/Applications/Hermit.app` 与 `~/.hermit-ai`：设置 `HERMIT_DESKTOP_HOME`/`HERMIT_DESKTOP_PORT`/`HERMIT_DESKTOP_USER_DATA` 时必须用 `--app-path <临时目录>/Hermit.app`（或等价的 `HERMIT_DESKTOP_APP_PATH`）显式指定 `/Applications` 之外的目标，否则拒绝；隔离模式直接用 spawn 目标 App 可执行文件并传递隔离环境（不经 `open -a` 丢变量），且 `HERMIT_DESKTOP_HOME` 下的壳使用内存 keychain，不读写登录钥匙串；自动验收用 `pnpm desktop:verify-lifecycle`（见 [VERIFY.md](VERIFY.md)）。`desktop:install --help` 之外的输出、`--dry-run` 文案都说明保持 server 运行与备份/回滚规则。

打包版的延迟运行时升级无需手工操作（开发壳与 `HERMIT_DESKTOP_STAGE_DIR` 直跑不启用）：新 App 首次附着旧 server 只登记待切换，空闲时自动切换；忙碌或存在风险时用托盘「立即切换到新版本…」确认（默认取消）。切换失败自动回滚并按 60s 起倍增至 15 分钟退避、3 次后暂停，托盘可「重试切换到新版本…」；回滚失败时错误框提供「启动服务」/「退出」，原因见 `logs/desktop.log` 的 `server_upgrade_rollback_failed`，恢复旧 runtime 或重开 App 后按 `fallback` 拉起。待切换时显式停止服务会保留 pending 且不自动拉起，重开 App 按 preferred 布局（未尝试的 pending target 优先，否则 fallback/active/own）启动并清 pending；旧 App 或回滚安装不会自动降级较新 server，只有托盘「降级到此版本…」经确认才切回。状态在 `runtime/upgrade.json`（不手工编辑）；切换中壳退出留下的陈旧 `runtime/upgrade.lock` 由下次启动按 owner 身份回收。

有 Developer ID 证书时用 hardened runtime 签名并公证 app 与 dmg；没有证书则退回 ad-hoc。`stage/node` 在 builder 前用同一 Developer ID、hardened runtime 与 `entitlements.mac.plist` 签名，builder 后断言包内 `Resources/stage/node/bin/node` 的签名身份/运行时标志/`--deep --strict` 校验通过；`claude` 二进制保持 Anthropic 原始签名（`signIgnore` + 校验），ad-hoc fast 模式对 Node 与 app 做 ad-hoc 重签。公证凭据优先读 `NOTARY_KEYCHAIN_PROFILE`（notarytool 钥匙串 profile），也支持 `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID`，或 `APPLE_API_KEY` / `APPLE_API_ISSUER` / `APPLE_API_KEY_PATH`；缺凭据时跳过公证（`--no-notarize` 可强制跳过）。

日常验证用 `*:fast` 系列（底层是 `--no-notarize --no-dmg --no-zip`）：省掉两次 Apple 提交、dmg 和更新归档的生成，产物仍是 Developer ID 签名的 `Hermit.app`，`desktop:install` 直接装它。`desktop:dist:fast` 按本机架构构建，`desktop:dist:arm64:fast` / `desktop:dist:x64:fast` 指定架构，`desktop:dist:all:fast` 两个架构并行。fast 模式不产生 dmg、更新 zip、blockmap 或 `latest-mac.yml`，也不会更新已有的这些文件；发版用 `pnpm release`（§5），它会先完整构建，不能拿残留的更新产物发版。

移动端原生壳（加载 server 的 `web/dist`，不内置 Web UI）：

```bash
pnpm app:android:install  # Android，装到已连接的 adb 设备
pnpm app:ios              # iOS 真机 Debug 构建
pnpm app:ios:sim          # iOS 模拟器构建
```

前置条件、签名与桥契约见 [MOBILE-APP.md](MOBILE-APP.md)。

### 用自己的 Apple 账号打包

官方 dmg 由维护者用自己的 Developer ID 签名并公证。其他贡献者从源码构建时使用自己的
账号，或者不使用账号。

有 Apple Developer Program 账号：

1. 在 Apple Developer 后台或 Xcode 创建 “Developer ID Application” 证书，安装到登录钥匙串。
2. 提供公证凭据，三选一（推荐钥匙串 profile）：
   - `NOTARY_KEYCHAIN_PROFILE`：先创建 notarytool 钥匙串 profile，密码按提示输入，
     不会出现在命令行或构建日志里：

     ```bash
     xcrun notarytool store-credentials apple-notary \
       --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID"
     export NOTARY_KEYCHAIN_PROFILE=apple-notary
     ```

     同一个 profile 可以给多个项目共用。
   - `APPLE_ID` + `APPLE_PASSWORD` + `APPLE_TEAM_ID`。`APPLE_PASSWORD` 是
     [app-specific password](https://appleid.apple.com)，不是 Apple ID 登录密码。
   - `APPLE_API_KEY` + `APPLE_API_ISSUER` + `APPLE_API_KEY_PATH`（App Store Connect API Key）。
3. 运行 `pnpm desktop:dist`。

脚本会自动从钥匙串里找 Developer ID 证书；有多张时用 `APPLE_SIGNING_IDENTITY` 指定。
有证书和公证凭据才会提交 Apple 公证；缺少任一项会在日志里明确说明，并退回 ad-hoc 签名
或跳过公证。

没有账号：

```bash
pnpm desktop:dist:fast           # 只出 ad-hoc 签名的 .app，本机可直接运行
pnpm desktop:dist --no-notarize  # 出 dmg，但不签名、不公证
```

本地构建的 App 不受 Gatekeeper quarantine 影响，可以直接打开；把 dmg 发给别人时，对方
需要右键打开，或执行 `xattr -dr com.apple.quarantine /Applications/Hermit.app`。分发给
其他人才需要 Developer ID 和公证，自己使用不需要。

注意：

- 不要使用维护者的凭据，也不要把证书 `.p12`、app-specific password 提交到仓库。
- 公开 dmg 的签名会显示证书持有者的名称和 Team ID，这是 Apple 签名的固有行为，不是本项目
  额外引入的。
- 贡献者不需要为了提 PR 公证自己的构建；PR 验证见 [CONTRIBUTING.md](../CONTRIBUTING.md#验证)。


## 4. 排错

### 日志

- 运行时回收事件（`desktop.log`，`desktopEventLevel` 映射，GC 只记相对 `runtime/` 名与计数，不记绝对 home/token）：`runtime_gc_started`（info，`trigger`/`protectedCount`）、`runtime_gc_completed`（info，`trigger`/`removedBuilds`/`removedDeps`/`removedNodes`/`removedTemps`/`removedLocks`/`freedBytes`/`skipped`/`durationMs`）、`runtime_gc_skipped`（info，`reason`：`lock_busy`/`ops_busy`/`snapshot_unavailable`/`unverified_present`/`disabled`）、`runtime_gc_entry_failed`（warn，`kind`/`name`/`reason`/`result:'deferred'`）；`--dry-run` 不写 GC 事件，CLI `cli_command` 只带计数。
- 系统服务事件（`desktop.log`，`desktopEventLevel` 映射）：`service_install_requested`/`service_uninstall_requested`/`service_handover_deferred`（info，带 `kind`/`label` 或 `reason`）、`service_installed`/`service_uninstalled`（info，带 `kind`/`label`/`handover`/`stopped`）、`service_install_failed`/`service_uninstall_failed`（warn，带 `reason`）、`service_start_requested`（info）、`service_start_failed`/`service_target_incompatible`（warn，带 `reason`/`kind`/`launcher`）；不记 token、home 路径或环境值。
- 桌面壳延迟升级（`desktop.log`）：`server_runtime_prepared`（info，含 `launcher`/`nodeKey`/`nodeVersion`/`buildId`/`buildKey`/`durationMs`/`reused` 等，不含路径）、`server_runtime_prepare_failed`（warn）、`server_upgrade_registered`/`server_upgrade_cleared`/`server_upgrade_skipped`/`server_upgrade_started`/`server_upgrade_deferred`/`server_upgrade_completed`/`server_switch_detected`（info）、`server_upgrade_failed`/`server_upgrade_rolled_back`/`server_upgrade_lock_recovered`/`server_upgrade_state_invalid`（warn）、`server_upgrade_rollback_failed`（error）、`server_build_mismatch`（info，带 `relation`）、`runtime_link_updated`（info，`link`/`target` 为目录名）与 `runtime_link_update_failed`（warn，`link`/`reason` 为错误码）；只记 buildKey/buildId/pid/原因/耗时与计数，不记 token、正文、完整命令或环境变量。`server_build_mismatch` 在同 buildKey 不同 buildId 时也记录 `relation:'same'`。手动切换在确认框取消只记 `server_upgrade_deferred`（`reason:'cancelled'`，info），不写 `upgrade.json`/锁、不发 stop，不产生 warn/error；协调器收到外部排空或显式停止（含旧 server marker 兼容边界）记 `server_upgrade_deferred`（`reason:'user_stopped'`）并保留 pending。

日志来源如下；`server.jsonl`、监督模式角色日志（`api-*.jsonl`/`supervisor-*.jsonl`）、`client.jsonl`、`desktop.log` 这些结构化 JSONL 共用同一种行格式：

- `~/.hermit-ai/logs/server.log`：进程的 stdout/stderr，桌面壳负责写入，仍是给人看的开发视图。
- `~/.hermit-ai/logs/server.jsonl`：旧单进程服务端结构化日志。
- `~/.hermit-ai/logs/supervisor-<bootId>.jsonl` / `~/.hermit-ai/logs/api-<bootId>.jsonl`：监督模式的 Supervisor 与 API 角色日志，格式、轮转与查询方式同 `server.jsonl`；诊断查询与导出时并入 `server` 来源。
- `~/.hermit-ai/logs/client.jsonl`：Web 渲染层（浏览器、桌面壳渲染层、手机 WebView 共用同一份 `web/`）通过 `POST /api/diagnostics/client-log` 回传、由服务端校验后落盘的事件。
- `~/.hermit-ai/logs/desktop.log`：桌面壳自己的结构化日志（启动里程碑、渲染进程崩溃/无响应/内存采样），由壳进程直接写入。
- `~/.hermit-ai/logs/service.log`：仅 `HERMIT_SERVICE_MANAGED=1` 的实例守卫失败（状态目录已被存活 Hermit 占用）时追加的独立 JSON lines：`{event:'server_service_skipped_busy', reason, ts, pid}`，同时向 stderr 输出同样一行；不轮转，不被诊断接口或导出读取（Windows 计划任务可能不收集 stderr）。
- 服务托管日志：macOS LaunchAgent 输出到 `<home>/logs/service.out.log` 与 `service.err.log`；Linux 用户 systemd 输出到 `journalctl --user -u <label>`；结构化事件写 `logs/desktop.log`（由壳/CLI 写入）：`service_install_requested`/`service_install_failed`/`service_installed`、`service_uninstall_requested`/`service_uninstall_failed`/`service_uninstalled`、`service_handover_deferred`、`service_start_requested`/`service_start_failed`、`service_target_incompatible`；LocalServer 事件 `server_recovered`（委托管理器重启成功，带 `attempts`）与 `server_recovery_gave_up`（带 `attempts`/`reason` 或服务检查提示）；`server_attach`/`cli_start` 增加 `managedBy:'shell'|'service'`，`server_lost` 带托管方式；只记 `kind`/`label`/`reason`/`handover`/`stopped`/`mode`/pid 等相对信息，不记 token、绝对 home 或环境变量。

这些结构化 JSONL 一行一个 JSON 对象，字段固定为 `ts`、`level`、`msg`、`bindings`，事件字段放在 `data`：

```json
{"ts":"2026-01-01T00:00:00.000Z","level":"info","msg":"turn_end","bindings":{"runId":"…","sessionId":"…","backend":"codex","turnId":"…"},"data":{"status":"completed","durationMs":1234}}
```

`bindings` 是写日志的上下文（`runId`、`sessionId`、`backend`、`turnId`，HTTP 失败行还有 `requestId`，WS 连接行还有 `connectionId`/`deviceId`/`clientId`/`app`/`appVersion`；客户端行由服务端补 `deviceId` 与校验后的 `clientId`/`app`/`appVersion`），所以一次运行、一次连接或一个标签页的全过程可以直接按这些字段串起来。每条服务端与客户端日志还带 `module`（`server`/`ws`/`http`/`run`/`terminal`/`state`/`costs`/`read-model`/`client`）和每次启动随机生成的 `bootId`，并行实例的日志可据此区分；监督模式下非 legacy 角色日志的根 bindings 另带 `role`（`supervisor`/`api`）、`pid` 与（API 的）`supervisorBootId`，每行还带进程内递增的 `seq`（legacy 只带 `bootId`，无 `seq`）；桌面壳行带 `bindings.module:'desktop'`，有窗口的事件带 `bindings.windowId`，不写 `bootId`。令牌、`Authorization`、附件签名（URL 里的 `sig=`）、IPC 密钥与其他常见凭据在落盘前会被替换为 `[redacted]`（服务端与客户端日志以及导出文件经 `redact`；桌面壳直接写 `desktop.log`，只记录固定事件字段并把窗口 URL 里的 `token` 去掉，导出时仍会再次经 `redact`）。

- **什么时候值得记**：排障时需要知道、但光看代码或数据看不出来的决策才记——状态变化、触发者（用户/设备/窗口/连接/调度）、失败或拒绝原因、外部输入、生命周期、后台调度与权限判定；例如运行与 WS 控制/拒绝、终端连接、用量与费用、远程/配对、任务/调度/提案、扩展、客户端错误与断线。不记消息正文、工具输入输出、流式增量/逐帧、广播帧和凭据；高频路径按下面的节流约定。新增或修改这类行为时同步补日志：服务端用 `server/src/logging` 的 `createLogger` 并按模块 `scope` 写入，客户端走 `logClientEvent` 白名单，桌面壳记生命周期；服务端普通日志不用 `logAlways`（仅生命周期事件用）；客户端事件在入口按 `client` 模块当前阈值过滤后以 `logAlways` 落盘，避免落盘时再被默认阈值过滤一次。具体事件与字段见本节表格和 [ARCHITECTURE.md](ARCHITECTURE.md)。
- **运行启动与连接**：`connection_ensure_waiting`（info，`data` 含 `connectionKey`/`state`/`reason`：`fingerprint`/`closing`/`process_exit`）、`connection_ensure_failed`（warn，`data` 含 `connectionKey`/`state`/`waitedMs`/`reason`：`shutdown`/`wait_timeout`/`start_failed`/`not_ready`）、`startup_rpc_timeout`（info，bindings 含 `runId`/`sessionId`/`backend`，`data` 含 `method`/`waitedMs` 与运行日志标准字段 `phase`/`elapsedMs` 等）；启动失败或非主动连接掉线产生的 `turn_end` 行带 `errorCode`。这些行不记录消息正文、请求参数或错误消息文本。
- **级别**：仅 `debug|info|warn|error`，默认 `info`；文件和控制台同时生效。`level` 查询参数按「不低于」解释。基线优先级：`HERMIT_LOG_LEVEL`（非空时完全忽略文件）> `$STATE_DIR/logs/config.json` > 内置默认；两者启动时读一次，改文件需重启。两种来源语法不同：
  - `HERMIT_LOG_LEVEL` 是逗号分隔的指令串：裸级别设默认级别，`模块=级别` 只覆盖该模块，去首尾空白、大小写不敏感；非法模块或级别的单条指令忽略并告警，最多解析 32 条；无合法指令时回退默认；启动写一条 `log_config_invalid`（`source:'env'`，附拒绝的指令原文，每条 ≤200 字符）。
  - `logs/config.json` 是 JSON 对象：`{"version":1,"default":"info","modules":{"ws":"debug"}}`（`version` 须为 `1`，`default` 必填，`modules` 可省略）；任一字段/模块/级别非法时整份回退默认（不是只忽略那一项，文件里其余合法配置也一并失效）并写 `log_config_invalid`（`source:'file'`）。文件缺失时按内置默认处理且不告警（有意不采用「缺失也告警」：避免每个全新部署每次启动都写一条告警）；文件存在但不可读/不是合法 JSON/字段非法时启动不崩，按整份回退处理。
- **临时诊断覆盖**：`POST /api/diagnostics/log-level`（仅本机 + owner 令牌；配对设备/远程返回 403 `local_only`）可在内存层临时覆盖部分模块及/或默认级别，默认 TTL 900 秒、允许 30–3600 秒整数，到期自动回落并写 `log_level_changed`（`reason` 为 `diagnostic`/`reset`/`expired`）；优先级 临时覆盖 > 环境变量 > 配置文件 > 默认。`{"mode":"diagnostic"}` 省略 `default` 与 `modules` 时使用 `{ws:'debug',run:'debug',client:'debug'}` 预设；`{"mode":"base"}` 立即清除覆盖；非法字段/值或包含 `desktop` 模块返回 400 `request_malformed`。`GET /api/diagnostics/status`（任意已鉴权设备可读）返回 `logLevel`（`base`/`override`/`effective`）、`logDir`、`canControl` 与各来源可用性。桌面壳是独立进程，只由启动时的 `HERMIT_LOG_LEVEL`（模块 `desktop`）决定，不属于服务端作用域、不受该开关影响。
- **生命周期行保底**：`server_started`（`bootId`/`pid`/`port`/`owner`/`buildId`/`stateDir`/`node`，从 runtime marker 读到身份时另带可选 `runtimeBuildKey`/`runtimePlatform`/`runtimeArch`/`runtimeLauncher`，不含路径或 token；旧 marker 缺字段时省略）、`server_stopped`（`reason`/`uptimeMs`）、`boot_unclean`、`log_config_invalid`、`log_level_changed` 以及桌面壳的 `desktop_started`、`desktop_stopped`、`desktop_previous_exit` 等生命周期事件绕过模块级别阈值（仍脱敏、仍受大小约束），级别设为 `error` 时也不会丢失。
- **功能开关日志**：`feature_flag_invalid`（warn，scope `server`/`ws`/`http` 按调用方，data 为 `flag`（开关变量名）与截断到 64 字符的 `value`（原始值）；同一原始值每进程只记一次，写日志失败不影响启动或请求）。用于 `HERMIT_PROTOCOL_V2`、`HERMIT_RUNNER_STORAGE`、`HERMIT_SUPERVISOR` 与 `HERMIT_ROLE_LAYOUT`（scope `server`）：非法值按关闭处理，只记变量名与截断值，不记其余环境变量或请求内容。
- **Runner 写回与运行态快照日志**（`server.jsonl`，scope `run`，bindings 含 `bootId`，均为 warn；`reason` 为稳定短码或 errno，不记路径、消息正文、载荷或会话内容）：
  - outbox 写入/容量：`runner_outbox_backpressure`（`generation`/`pendingCritical`/`pendingBestEffort`/`result:'paused'`，进入背压边沿记一次）、`runner_outbox_best_effort_dropped`（`generation`/`type`/`reason:'pending_limit'`）、`runner_outbox_append_failed`（`generation`/`type`/`reason`）、`runner_outbox_meta_write_failed`（`generation`/`reason`）、`runner_outbox_tail_truncated`（`generation`/`droppedBytes`/`result:'truncated'`）、`runner_outbox_tail_repair_failed`（`generation`/`reason`/`result:'failed'`）。
  - `session-runtime.json`：`runner_session_runtime_corrupt`（损坏隔离成功 `generation`/`result:'quarantined'`，隔离失败另带 `reason` 且 `result:'quarantine_failed'`；不记快照内容或隔离副本名）。
  - outbox 消费/压缩：`runner_outbox_gap`（`generation`/`fromSeq`/`toSeq`/`state`/`result:'waiting'`，live 代际缺口等待补齐）、`runner_outbox_skipped`（`generation`/`fromSeq`/`toSeq`/`reason:'corrupt_or_truncated'`/`result:'skipped'`，retired/dead 代际跳缺口并写 `closed`）、`runner_outbox_apply_failed`（`generation`/`type`/`seq`/`reason`/`result:'failed'`，不推进 ack）、`runner_outbox_unknown_event`（`generation`/`type`/`seq`/`result:'skipped'`）、`runner_outbox_compact_failed`（`generation`/`appliedSeq`/`reason`/`result:'failed'`）、`runner_outbox_drain_failed`（`generation`/`reason`/`result:'failed'`，按 1s 起倍增到 30s 退避重试）。
- **存储迁移与导出回退日志**：`state_migration_started`（info，`action` 为 `migrate`/`export_legacy`、`generation`、`state`、`result:'started'`；`migrate` 另带 `resume`，`prepared`/`committed` 续跑为 true）、`state_migration_completed`（info，`action`、`generation`、`state`（`migrate` 为 `committed`，`export_legacy` 为 `rolled_back`）、`entries`（条目数）、`result:'completed'`）、`state_migration_failed`（warn，`action`、`generation`、`state`、`reason`、`result:'failed'`）。server 启动迁移写 `logs/server.jsonl`（scope `run`，bindings 含 `bootId`），`hermit export-legacy` 写 `logs/desktop.log`；`reason` 为稳定短码或 errno，不记路径、条目内容或消息正文（`state_migration_committed` gate 拒绝只写 stderr，不写结构化日志）。
- **显式停止日志**：`server_stop_requested`（info，`reason` 为 `api`/`SIGTERM`/`SIGINT`，API 另含 `activeRuns`/`activeTasks`/`activeTerminals`/`confirmed`）、`server_stop_rejected`（warn，`reason` 为 `busy`/`not_local_owner`，含活跃计数但不含 token）、`server_stop_marker_failed`（warn，仅稳定错误码如 `EACCES`/`ENOSPC`，不含错误正文，不阻塞停止）；审计 `server.stop_requested`/`server.stop_rejected` 记 actor、计数、来源地址与原因。
- **异常退出补录**：服务端启动顺序固定为实例守卫与所有权（`assertNoLiveInstance` + `sweepOrphans`）：先看 `instance.lock` 与 `server.json`，只有确认存活的 Hermit 才拒绝：锁持有者存活且进程启动标识匹配（`processStart`；旧格式锁按 `startedAt` 容差加 Hermit 命令行核对），或 `server.json` 的 pid 是启动标识匹配且命令行确为 Hermit 的存活进程（即使尚未 listen），或同端口已有 Hermit，都以 75 退出且不读写标记、不追加 `server.jsonl`（`HERMIT_SERVICE_MANAGED=1` 的托管启动例外：不写任何所有权/标记/结构化日志文件，只向 stderr 输出一行 `server_service_skipped_busy` JSON 并追加 `logs/service.log`，以 0 退出避免服务管理器重启循环）；pid 存活但启动标识不匹配（pid 被无关进程复用）或无关进程的陈旧 `server.json`/`instance.lock` 按陈旧处理，不阻止启动（守卫继续，陈旧锁被回收，`server.json` 在监听后覆盖）。守卫通过后原子创建 `instance.lock`（陈旧锁按进程身份清理），只有持锁者才能提交启动 → 只读检查旧标记与 `server.jsonl` 最后一行 → 提交启动（写本轮 `last-run.json`，写成功才视为已提交；随后注册 `SIGINT`/`SIGTERM`、stdio 管道关闭（父进程消失时按正常退出处理，`reason` 为 `stdio`）、`uncaughtException`、`unhandledRejection` 处理器；标记写失败时归属门控使这些处理器不写/删标记也不写 `server_stopped`）→ 初始化配置恢复与远程入口探测 → 开始监听（监听成功后写 `server.json`）。提交后若监听失败（`EADDRINUSE`/`EACCES` 等）或监听前初始化失败，退出前经归属门控删除本轮标记（不写 `server_stopped`/`boot_unclean`，下次启动不会误报）并释放锁，以 1 退出。上次标记仍存在说明上次未正常收尾：先写 `boot_unclean`（warn，`previous` 带上轮的 `bootId`/`pid`/`startedAt`/`owner`/`port`/`buildId`、可选 `exitReason`，以及旧日志最后一条的 `lastLogTs`/`lastLogMsg`，字符串截断），再写 `log_config_invalid`、本次 `server_started`。正常退出、信号与 `uncaughtException` 都会释放锁（异常退出保留标记）。`uncaughtException` 写回 `exitReason:'uncaught'` 保留标记（仍退出）；`unhandledRejection` 只写 `unhandled_rejection`（`error:{name,message}`、可选 `stack`，截断并脱敏）不退出、不让下次启动报未正常退出。任何删除/改写标记与写 `server_stopped` 都以「本次启动已提交且标记的 `pid`/`bootId` 仍属于本进程」为前提，否则只告警一次不改文件；标记读写/删除失败只告警一次，不阻塞启动或退出（最坏结果只是漏记一次）。手动删除标记安全。桌面壳只在拿到单实例锁后 `beginDesktopSession()`：迁移旧纯文本日志 → 只读旧标记与上一条日志时间 → 写 `desktop_previous_exit`（warn，`previous:{bootId,pid,startedAt,version,exitReason?,lastDesktopLogTs?}`）→ 写本轮 `desktop-run.json` → 写 `desktop_started`（info，`bootId`/`pid`/`version`）；拿不到锁直接退出 2，不迁移、不读写日志与标记。`before-quit`（`server.external` 同步确认与打包版同步返回）和 SIGTERM 都只写一次 `desktop_stopped`（info，`reason` 为 `quit`/`update`/`stop-service`/`SIGTERM`，含 `uptimeMs`）并删除标记；打包版退出/更新/显式停止成功只 `server.detach()` 解除壳侧等待，不等待 server 排空，所以重复退出事件不会跳过收尾。`server.start()` 失败退出 1 前经归属门控删除本轮 `desktop-run.json`（不写 `desktop_stopped`，下次启动不误报 `desktop_previous_exit`）；主进程 `uncaughtException` 写回 `exitReason:'uncaught'` 后显式退出，不吞掉异常继续运行。桌面壳启动前按 `server.json` 记录的进程身份判定（`processStart` 精确比对；旧格式回退 `startedAt` ±10s 容差加 Hermit 命令行），不以端口探测判定陈旧：只在 `server.json` 可解析、记录的 pid 存活、但启动身份/命令行证明不是本实例（pid 被复用，包括被另一个 Hermit server 复用）时，删除陈旧 `server.json` 并清理此时按锁自身身份可确认陈旧（含损坏）的 `instance.lock`，再拉起 server；记录的 pid 已死，或 `server.json` 缺失/损坏无法解析时，桌面不删 `server.json` 与锁，直接拉起 server，由服务端守卫按进程身份回收陈旧锁并在监听后覆盖 `server.json`；`ps` 无法判断时保守视为存活，不杀不删，留给 server 自身守卫判定；身份匹配的存活实例仍走接管与卡死回收（卡死时先 SIGTERM，复核身份仍匹配才升级 SIGKILL）；只残留陈旧 `instance.lock` 时由 server 按进程身份回收，因此异常退出加 pid 复用不会让桌面卡在拒绝启动。
- **轮转**：三份 JSONL 各自使用同一套参数：单个文件超过 10 MiB 时轮转，保留当前文件加 `<文件名>.1`–`.3` 三份；轮转代中修改时间超过 14 天的在首次写入与每次轮转时清理（按大小与年龄双限，不按天分文件；三源最坏约 120 MiB）。更旧的行由轮转丢弃。每个进程只写自己的 `STATE_DIR`；`desktop.log.legacy` 是迁移保留的旧文件，不参与轮转与门禁；`service.log` 只在托管启动被占用跳过时追加一行，不轮转、不被诊断接口读取。
- **客户端日志**：`web/src/diagnostics/clientLog.ts` 在页面里监听 `window.error`（`uncaught_error`，error）、`unhandledrejection`（`unhandled_rejection`，error）与 `console.warn`/`console.error`（`console_warn` debug / `console_error` warn；保留原输出），并由 WS/业务代码显式记录 `ws_open`（info）、`ws_closed`（info）、`ws_ticket_failed`（warn）、`ws_reconnect`（debug）、`ws_resync_rejected`（warn）、`ws_handler_failed`（error）、`session_open_failed`（warn，打开会话失败，data `code`/`source` 与 `classification: 'transport' | 'data'`，真实 `navigator.onLine === false` 时附 `browserOffline: true` 旁证；404 仅在 live-only 进入非阻塞 `missing` 时以 `http_404` 记录；已显示内容（transcript 或空会话的 live 行）的后台刷新失败降级时按 `timeout`/`http_<status>`/`network` 记录，同一降级的重复失败不重复记；连接非 online 的 `transport` 失败不进入数据提示）、`session_open_offline`（warn，保留兼容字段；新代码用 `session_open_failed` 的 `classification:'transport'` 代替）、`conn_attempt_replaced`（info，半开/恢复触发替换 attempt，data `connGen`/`phase`/`reason`/`ageMs`）、`conn_reconcile`（info/warn，恢复协调器补拉，按 `connGen`/`epoch`/`reason`/`scopes` 合并，data 含 `durationMs`/`outcome`）、`conn_notice`（info，顶部连接/数据提示显示或收起各一次，data `kind`/`action`/`status`/`elapsedMs` 与可选 `scopes`）、`older_prefetch_stopped`（info，静默预取停止，data `reason`/`attempt`）、`session_restore_stopped`（info，切回会话的有界锚点恢复每次尝试结束时记一次，data `reason` 为 `found`/`exhausted`/`budget`/`failed`/`cancelled`，另含 `pages`/`rows`/`budgetPages`/`budgetRows`；不记锚点文本、会话内容或载荷）、`session_restore_degraded`（warn，恢复预算耗尽或失败降级时记一次，data 同上）、`session_content_gap`（warn，tail 锚点缺口的结果：`result` 为 `bridged` 自动增量桥接成功、`replaced` 无法桥接整窗替换、`failed` 补齐请求失败保留旧窗口并可重试；data `reason`/`result`，不记正文）、`outline_fetch_failed`（warn，会话大纲请求失败，data `reason` 为 `auth`/`missing`/`http`/`timeout`/`network`/`failed` 与稳定 `code` 如 `http_404`/`http_503`/`timeout`/`network`；同一会话同 `reason|code` 去重，不记大纲预览或正文）、`outline_jump_stopped`（info，导航跳转每次结束记一次，data `reason` 为 `found`/`exhausted`/`budget`/`failed`/`cancelled`/`reset`，另含 `pages`/`rows` 与 `usedAround`；同一会话同结果去重，不记目标文本、预览或会话内容）、`delivery_disconnected`（info；仅标识与计数：`runIds` 为按恢复顺序逗号连接的 runId、`draft` 为写回目标草稿存储的条数、`restoredToComposer` 为写回当前可见输入框的条数，不记消息正文/图片/草稿内容）、`draft_promoted`（info，新会话草稿提升为真实会话，data `source`）、`draft_rollback`（info，新会话草稿回滚，data `reason`：`rejected`/`turn_end_error`/`aborted`/`connection_lost`/`user_restore` 与可选稳定 `code`）、`draft_unconfirmed`（warn，自动对账进入未确认态，data `reason` 与可选 `code`、`source:'hello'`）、`draft_recheck`（info，用户重新检查结束，data `result`：`promoted`/`rolled_back`/`unconfirmed`，未确认时附 `reason` 与可选 `code`）、`draft_abandoned`（info，未确认时打开候选/侧栏会话或新建会话结束所有权，data `source`：`candidate`/`sidebar`/`new_chat`）、`server_base_invalid`（warn，显式注入的 server origin 非法而回退文档源，data `source`：`mobile`/`desktop`/`document`、`reason:'invalid_origin'`）、`server_meta_invalid`（warn，`/api/meta` 不可用或 `capabilities` 畸形，data `reason`：`invalid_meta`/`invalid_capabilities`/`invalid_response`/`unavailable`/`http_<status>`）、`server_capability_missing`（warn，功能门控缺少服务端能力，data `capability`）；`draft_*` 与 server 契约事件的 data 只接受 `reason`/`code`/`source`/`result`/`draft`/`restoredToComposer`/`capability` 等标识与计数，不记正文、图片、附件名、标题、URL、token 或错误 message。事件复用 per-tab `clientId`（`X-Hermit-Client`）、`clientDescriptor()`、当前 `connectionId`/`sessionId` 与 `channel`（`chat`/`terminal`），先在内存环形缓冲（100 条 / 50 KiB）里按 1 秒或 16 条批量 flush，`pagehide` 时用 `keepalive` 尽力发送；旧服务端返回 404 或网络失败时静默丢弃，不重试、不报错。同指纹 console 事件 10 秒内去重并累计 `suppressed`；重复 `ws_open`/`ws_closed` 按 `(channel, event)` 60 秒窗口合并：窗口内首条立即发送、后续只计数，窗口结束后的下一条或页面卸载时补发一条带 `suppressed` 的汇总。服务端 `POST /api/diagnostics/client-log` 校验事件白名单、固定级别、扁平标量 `data`（键名白名单、单字符串 ≤1000、`stack` ≤2000、最多 12 键、单事件 ≤4 KiB、整批 ≤64 KiB、每批 ≤32 条）和 `clientId`；先按 `client` 模块当前生效级别过滤（低于阈值的事件丢弃且不消耗限流），再按 device 限流（60 事件/分钟令牌桶），非法整包返回 400 `request_malformed`，其余返回 202 `{accepted,dropped}`；拒绝与限流写 `client_log_rejected`（warn，scope `http`，每 device 每分钟最多一条）。低于默认 `info` 的 `console_warn`/`ws_reconnect` 仍会从页面发出，由服务端阈值决定是否落盘。**内容边界**：`console_*` 与未捕获错误只保留首参短标签（≤200，对象记 `[object]`，不序列化对象参数）和 Error 的 `name`/可枚举 `code`/`message`（≤200）/`stack` 前 5 行；错误 `message`/`stack` 仍可能含应用文本（如编辑器异常、库错误信息、rejection reason），`redact` 只保证凭据模式不落盘，不保证不含业务文本。客户端不上报消息正文、状态树、UI 文本、WS 帧内容或终端输入输出；这些事件只在本机实例的状态目录落盘，导出只能由本机 owner 主动触发。
- **尾窗口与尾读日志**：尾投影、尾读单飞/取消/繁忙、不可用与 watch 拉取都写结构化字段，不记录转录行正文、工具负载或 metadata 内容：`tail_window`（debug，`sessionId`、可选 `reason`：`unit-budget`/`barrier`/`hard-bytes`/`updated-dropped`/`metadata-partial`、`requested{limit,maxBytes}`、`keptRows`、`droppedRows`、`updatedItemsComplete`）；`tail_read_superseded`（info，`sessionId`、`from`：`priority`/`background`、`outcome`：`joined`/`replaced`/`cancel-requested`）；`tail_read_canceled`（info，`sessionId`、`priority`）；`tail_read_busy`（debug，`sessionId`、`priority`）；`tail_unavailable`（info，`sessionId`、`reason`：`oversized`/`incomplete`/`uncertified`/`parse-failed`/`budget`，可选 `detail`，新 detail 含 `latest-turn-cut`/`unproven-truncation` 等固定枚举）；`watch_fetch`（debug，`sessionId`、`reason`：`watch`/`active`/`push`/`visible`/`retry`、`result`：`ack`/`frame`/`skip`/`busy`，可选 `skipReason`/`retries`、`priority`）。`tail_backfill`（info，后台尾回填 pass，`phase`：`start`/`done`，`pending` 或 `processed`/`ready`/`unavailable`/`elapsedMs`）；`tail_fallback`（info，后台有界尾读回退全量解析，`sessionId`、`reason`：`uncertified`/`parse-failed`/`budget`，可选 `detail`，`action:'full-parse'`）。`tail_window`/`tail_unavailable` 的内部截断证据（`droppedTurnIds`/`untrackedTruncation` 等）只用于认证与计数，不进入日志字段或 wire。
- **有界详情与状态平面日志**：`session_detail_bounded`（info，scope `http`，bindings `sessionId`，data `outcome`/`reason?`/`detail?`/`bytes`/`itemCount`/`truncatedItems`/`partialTurn`/`hasMoreBefore`，不记正文）、`session_state_refetch`（info，scope `http`，data `reason`/`stateOrderBefore`/`stateOrderAfter`/`result`，不含消息内容）、`session_state_watch_truncated`（info，scope `ws`，data `requested`/`subscribed`/`truncated`/`max`）。客户端回传白名单新增 `session_bounded_unverified`（warn，data `status`/`attempt`，失败一次/重试一次，不记响应体）与 `state_watch_truncated`（info，data `requested`/`subscribed`/`truncated`）；skip/回落仍记 `session_tail_skip`（`reason`/`scope`/`action`/`attempt`，不含内容）。以上均不记转录行正文、工具负载或 token。
- **会话大纲日志**：`GET /api/sessions/:id/outline` 的 worker 读取失败记 `outline_read_failed`（warn，scope `http`，bindings 含 `sessionId`，data 仅 `code:'transcript_read_failed'`），不记录转录行、预览文本、消息内容或错误正文；成功分页与 304 不写日志。
- **会话起点记录日志**：`recordSessionOrigin` 写盘成功记 `session_origin_recorded`（info，scope `state`，bindings 含 `sessionId`，data `runId`）；写失败记 `session_origin_record_failed`（warn，data `runId` 与稳定错误 `code`：字符串 `error.code` 优先，否则固定 `state_write_failed`）；`clearSessionOrigin` 成功记 `session_origin_cleared`（info，bindings 含 `sessionId`），失败记 `session_origin_clear_failed`（warn，data `code`）。不记标题种子、目录、错误 message/stack 或正文。
- **HTTP 日志**：`http_rejected`（带稳定错误码的 4xx，warn）和 `http_error`（5xx，error）只对已鉴权请求绑定 `deviceId` 与校验后的 `X-Hermit-Client`（`clientId`）；未鉴权响应（401/403 等）两者都不绑定。`data.path` 为完整 `/api/...` 路径且不含 query（截断 200）。成功请求与失败请求在 `debug` 下都会多一条 `http_request`（`method`/`path`/`status`/`durationMs`，同样不含 query）。
- **会话移动日志**：`POST /api/sessions/:id/relocate` 记录 `session_relocate`（info 表示 `needs_trust` 或 `ok`，warn 表示 `failed`；data 含 `sessionId`/`backend`/`result`，已定位目标时带 `targetProjectId`，成功带 `changed`，失败带稳定 `code`）；状态、广播或读模型刷新失败另记 `session_relocate_state_failed`/`session_relocate_notify_failed`/`session_relocate_refresh_failed`（warn，仅会话、后端与错误文本）；不记正文或路径。
- **会话占用控制日志**：`POST /api/sessions/:id/control` 的每次 stop/release 写一条 `session_control_action`（scope `state`），bindings 含 `sessionId` 与已鉴权请求的 `deviceId`、校验后的 `clientId?`。成功 `outcome:'ok'` 为 info；前置校验/状态变化拒绝 `outcome:'rejected'`（`session_job_state_changed`/`session_state_unknown`）与执行失败 `outcome:'failed'`（`session_background_dirty`/`session_background_action_failed`）为 warn。`data` 含 `action`、`outcome`、`code?`、整体 `durationMs`；执行到 CLI 时还含目标 `shortIds` 与逐目标 `results`（`shortId`/`ok`/`code?`/`command`（实际命令 `rm`/`stop`，未执行 CLI 的拒绝目标省略）/`exitCode`（超时、缺 cwd 或未启动 CLI 为 `null`）/`durationMs`）。不记录 CLI stdout/stderr 原文、消息正文或转录内容；请求体非法在进入控制动作前由 `http_rejected` 记录。
- **读模型与控制面维护日志**：`session_index_refresh`（scope `read-model`，info；`data` 含 `source`：`watcher`/`reconcile`/`write-through`/`probe`、`backend?`、`result`：`updated`/`unchanged`/`failed`、`changed`、`reason?`、`durationMs`）；`session_probe`（scope `read-model`，info/warn；bindings 含 `sessionId`，`data` 含 `backend?`、`result`：`hit`/`miss`/`failed`、`reason?`（错误码或固定原因，不写路径）、`coalesced?`、`durationMs`；同一会话并发只跑一次探测，未命中/失败按 `(sessionId, backend)` 独立短时抑制重复探测，命中不节流，在途时的新事件或另一 backend 请求补探测一次）；`jobs_snapshot_refresh`/`jobs_snapshot_degraded`（scope `state`，info/warn；`data` 含 `state`：`ok`/`degraded`/`unavailable`、`source`：`watcher`/`poll`/`targeted`、`changed`、`reason?`；状态变化或降级才记，写守卫的定向读不可读日志按 30s 节流）；`codex_rollout_state`（scope `codex`，info/warn；bindings 含 `sessionId`，`data` 含 `result`：`cache-hit`/`parsed`/`missing`/`failed`/`stale`、`durationMs`、`reason?`；未变化的 `cache-hit`/`missing`/`failed` 不重复刷屏，不记 rollout 正文或路径）；`occupancy_guard_degraded`（scope `state`，warn；bindings 含 `sessionId`，`data` 含 `backend`、`outcome`：`held`/`unknown`/`rejected`、`reason`、`source`：`fresh-check`/`fail-closed`；同一会话同原因 30s 节流）；`reconcile_skipped`（scope `read-model`，debug/info；`data` 含 `reason`：`building`（debug）/`scan-unreadable`（info）/`unchanged`（debug），无正文）；`reconcile_content_invalidated`（scope `read-model`，info；`data` 含 `result:'scheduled'`、`dirtyFiles` 与 `pendingIds`，无正文）；`reconcile_failed`/`layout_rebuild_failed`/`read_model_load_failed`（scope `read-model`，warn；`data` 含 `phase?`、`scope?`、`result`：`failed`、`reason`（errno 或固定原因，不写路径）、`durationMs`；`read_model_load_failed` 的 `phase` 为 `pass1`/`legacy-load`/`finalize-load`/`legacy-fallback`/`boot`，启动/回退/加载后的 transcript 扫描失败时记录，已加载投影保留、状态按策略可服务并重试）。这些事件不记消息正文、转录内容、工具负载、路径内容或凭据。
- **运行启动日志**：Claude 启动窗口（spawn 到首条 prompt 交出，含 preparing 阶段的控制握手/MCP 等待）写三类事件，bindings 沿用 `runId`/已有 `sessionId`/`backend`/`turnId`，不记消息正文、工具输入或流式内容：`startup_timeout`（`stage` 为 `starting`/`preparing`、`reason` 按阶段为 `init_timeout`（`starting`）/`prepare_timeout`（`preparing`）、`elapsedMs`、`exit` 为 `{code,signal}|null`）、`mcp_status_timeout`（每次探测尝试超时各记一条，`stage`、`reason` 为 `status_timeout`、`timeoutMs`（已按剩余预算截断）、`elapsedMs`、`exit`；总预算耗尽时另记 `mcp_wait_timeout` 并回退交出 prompt）、`startup_exit_before_ready`（`stage`、`reason` 为 `client_exit`/`stream_closed`/`stream_error`、`elapsedMs`、`exit`）；CLI stderr 仍只在 `cli_exit` 与失败 `turn_end` 中经脱敏截断记录。`turn_end` 日志带稳定 `errorCode`（如 `runtime_start_timeout`）；`detail` 只作内部原因标识，不拼进 `error` 或用户文案。
- **会话引用日志**：会话引用准备只在 prompt 含规范引用时记录，无引用不写任何行；不记用户消息正文、快照内容或原始错误文本：`reference_context_attached`（info，字段 `mentions`、`bytes`（渲染后 UTF-8 字节）、`truncated`、`unavailable`、`durationMs`；bindings 的 `turnId` 首条/编辑重发沿用当前绑定，Claude steer 用新回合 `uuid`，Codex `turn/steer` 用请求前的 `expected`，Codex `turn/start` 用新回合 `startedTurnId ?? uuid`，且只在对应 `turn/start`/`turn/steer` 请求成功后记录）与 `reference_context_failed`（warn，字段 `reason` 为 `timeout` 或 `error`、`durationMs`；超时仍发送无快照的用户原文，`error` 指组装回调意外失败；bindings 的 `turnId` Claude 与对应消息的新回合一致，steer 用 `uuid`、首条/编辑重发沿用当前绑定；Codex 沿用当时绑定，不随 attached 覆盖）。停止与 Claude 本回合取消只丢弃快照、不记 `reference_context_attached` 或 `reference_context_failed`。
- **WebSocket 日志**：`POST /api/ws-ticket` 接受可选 body `{client:{clientId,app,appVersion}}`（字段各自校验，非法字段静默丢弃，全空等同未带；`clientId` 与 HTTP `X-Hermit-Client` 是同一个 per-tab 值，即 `sessionStorage` 的 `hermit.client-id`）。校验后的描述随票据进入连接记录，聊天 `/ws` 与终端 `/ws/term` 的 `hello` 都返回 `connectionId`，供 `GET /api/diagnostics/logs?id=` 回查。连接生命周期按 `(source, kind)` 每 60 秒窗口节流：同源同 kind 最多 1 条 `ws_connected` + 1 条 `ws_closed` + 1 条 `ws_connection_flutter`（两事件合计被抑制恰达 3 条时写一次冻结快照，之后同窗口不再写）；source 对配对设备是 `device:<deviceId>`，对本机旧令牌是 `legacy:<address>[:<clientId>]`；桶数上限 500，超过按最旧写入淘汰。`ws_action`/`ws_rejected` 与 `run_*` 不受此节流影响，始终带完整连接身份。`run_created` 的 `data.origin` 与 `run_abort` 的 `data.actor`（客户端 abort 时）记录发起/操作的连接，并把连接身份写入 bindings。

  | 事件 | 级别 | data |
  | --- | --- | --- |
  | `ws_connected` | info | `kind`（`chat`/`terminal`）、`local`、`address`、`userAgent`；bindings 含 `connectionId`、`deviceId`、`clientId?`、`app?`、`appVersion?` |
  | `ws_closed` | info | `reason`（`client`/`error`/`timeout`/`revoked`/`evicted`/`too_many`/`shutdown`/`slow_bytes`/`slow_frames`）、`durationMs`、`closeCode?`、`closeReason?`、`viewingSessionId?` |
  | `ws_connection_flutter` | warn | `kind`、`windowMs`、`suppressed:{connected,closed}`、`totalSuppressed`、`lastEvent`、`lastConnectionId`、`lastClientId?`、`lastReason?`、`address?` |
  | `ws_action` | info | `action` 及该动作的安全字段（id 与 `permissionMode`/`model`/`effort`/`allow`/`kind`/`mode`/`hard` 等枚举；`itemId` 对应线协议 `clientId`）；`sessionId`/`runId`/`requestId` 同时写 bindings |
  | `ws_rejected` | warn | `action`、`code`、`sessionId?`、`runId?`、`requestId?`、`itemId?`、`detail?`（≤200）；`sessionId`/`runId`/`requestId` 同时写 bindings；`session_missing`/`session_busy` 等拒绝每个请求只写一条 |
  | `ws_subscription`、`ws_resync`、`ws_resync_error`、`ws_capabilities_truncated`、`ws_capabilities_rejected`、`ws_slow_close` | debug、debug、warn、warn、warn、warn | `ws_subscription` 仅在订阅字段变化（`viewingSessionId`/`visible`/`viewingOnly`/`capabilities` 排序列表）时写；`ws_resync`/`ws_resync_error` 在 resync 开始/结束/出错时写；`ws_capabilities_truncated`（v2 下 `client_state.capabilities` 超过逻辑上限 32 被截断，`received`/`kept`/`max:32`）与 `ws_capabilities_rejected`（整条 `client_state` 被拒绝：`reason` 为 `not_array`/`non_string`/`too_long`，有长度时带 `received`，另带 `hardMax:64`；连接能力集不变）只记计数与原因，不记能力列表或消息正文；`ws_slow_close` 在慢连接关闭时写 |

  连接与控制日志不记录消息正文、`text`、`parts`、`images`、`answers`、`annotations` 或终端输入/输出；`ping`/`pong` 不写日志。旧客户端不带 client 描述时连接行省略 `clientId`/`app`/`appVersion`，其余日志照常。
- **按 run / 连接查**：诊断接口需要正常令牌，返回最新的行（`level` 默认按全部级别，`limit` 默认 200、上限 1000）；`source` 选择 `server`（默认）/`client`/`desktop`，响应带 `source`，每条结果带 `source`；`sessionId`/`connectionId`/`clientId`/`deviceId`/`runId` 精确匹配 bindings，`id` 匹配其中任一，`msg` 精确匹配事件名，`since`/`until` 为闭区间 ISO 8601 时间，`level` 仍为最低严重度，条件之间 AND；非法参数返回 400 `request_malformed`。`GET /api/diagnostics/status` 的 `sources` 反映各来源可用性（`server`/`client` 恒为 true，`desktop` 按 `desktop.log` 是否存在）。`desktop.log` 里的非 JSON 行（旧格式）读取时跳过；轮转代 `.1`–`.3` 一并读取。
- **权限边界（读 vs 控/导出）**：`GET /api/diagnostics/status` 与 `GET /api/diagnostics/logs` 对任意已鉴权设备开放（读）；`POST /api/diagnostics/log-level` 与 `GET /api/diagnostics/export` 仅本机 + owner 令牌（`isOwnerRequest`）可调用（控与导出），配对设备、远程入口、本机配对设备返回 403 `local_only`。设置页「诊断」按状态接口的 `canControl` 呈现：任意已鉴权设备都能进入查看状态与日志列表；`canControl=false` 时隐藏「开启诊断日志 / 停止诊断日志」与「导出诊断包」，并提示「仅运行 Hermit 的本机所有者可操作」；状态接口 404 或失败时显示不可用提示并隐藏控制入口。日志列表在页面可见时每 3 秒自动刷新，页面隐藏或切走设置分区即停止；状态接口的 `expiresAt` 到期后重新拉取状态。移动端 WebView 不显示导出按钮；桌面壳桥接提供 `openLogDirectory` 时显示「打开日志目录」，否则显示日志目录路径与提示。
- **导出诊断包**：`GET /api/diagnostics/export?sources=server,client,desktop&since=&until=` 仅 owner 可访问；`sources` 默认三个来源，逗号分隔且每项必须是 `server`/`client`/`desktop`，`since`/`until` 为闭区间 ISO 8601，非法参数返回 400 `request_malformed`。响应 `application/gzip` NDJSON，`Content-Disposition: attachment; filename="hermit-diagnostics-<YYYYMMDD-HHmmss>.jsonl.gz"`：首行 manifest `{kind:'manifest', formatVersion:1, generatedAt, instance:{port,pid,owner,buildId,bootId,appVersion?,stateDir}, logLevel:{base,override}, sources:{server|client|desktop:{entries,truncated,available}}, notes:['credentials redacted']}`，后续每行 `{source, ts, level, msg, bindings, data?}`，按 `ts` 跨来源与轮转代升序归并（同时间按 `server`/`client`/`desktop` 顺序稳定排列）。监督模式下 `server` 来源同时纳入 `logs/server.jsonl`、`logs/api-*.jsonl` 与 `logs/supervisor-*.jsonl`，预算（每来源 20 MiB、总量 60 MiB）按文件最新写入时间优先分配，超限时从最旧数据截断并置 `truncated:true`；跨文件按时间升序归并并对截断行起点做行边界处理。每条输出前再次经 `redact` 二次脱敏（字段名密钥与文本凭据模式替换为 `[redacted]`）；坏行、非 JSON 行与 `desktop.log` 旧格式行跳过。每来源最多读取最新 20 MiB 原始字节、整次导出原始总量上限 60 MiB，超限从最旧数据截断并置 `truncated:true`；未选中或不存在的来源在 manifest 中 `available:false`、`entries:0`（不报错）。导出按两遍有界扫描 + k 路流式归并 + 边写边 `createGzip()` 管道完成，不整包解析、不做全局排序，内存只保留每路当前行与小缓冲；客户端断开即停止读取并销毁流；全程不访问网络。成功导出写一条 `diagnostics_export`（info，scope `http`，含 `sources`/`entries`/`truncated`/`durationMs`，不含日志内容）。

```bash
curl -s -H "Authorization: Bearer $(cat ~/.hermit-ai/token)" \
  'http://localhost:8787/api/diagnostics/logs?runId=<runId>&level=warn&limit=50' | jq '.entries'
curl -s -H "Authorization: Bearer $(cat ~/.hermit-ai/token)" \
  'http://localhost:8787/api/diagnostics/logs?source=client&clientId=<clientId>&since=2026-12-20T00:00:00Z' | jq '.entries'
curl -s -H "Authorization: Bearer $(cat ~/.hermit-ai/token)" \
  'http://localhost:8787/api/diagnostics/logs?source=desktop&msg=renderer_gone' | jq '.entries'
curl -s -H "Authorization: Bearer $(cat ~/.hermit-ai/token)" \
  -o hermit-diagnostics.jsonl.gz \
  'http://localhost:8787/api/diagnostics/export?sources=server,client,desktop'
gunzip -c hermit-diagnostics.jsonl.gz | head -1 | jq .
```

返回按新到旧排列。页面入口在 **设置 → 诊断**（状态与临时诊断开关、三来源日志列表、导出诊断包与打开日志目录）；脚本化查询仍用上面的 `curl` / `jq`，日志行也可以直接用 `rg` 在各 `*.jsonl` / `desktop.log` 里搜。服务端日志与审计写入走有界有序异步队列（默认最多 4096 行/4 MiB，队满丢弃最早未写的旧行），轮转异步执行，进程退出时最多等 500ms flush 未写数据；写日志失败（状态目录只读、磁盘满）只会在 stderr 提示一次，不影响请求。

桌面壳把结构化事件写入 `~/.hermit-ai/logs/desktop.log`（JSON lines，字段同 `server.jsonl`，`bindings:{module:'desktop', windowId}`，URL 去掉 token）；级别只由桌面进程启动时的 `HERMIT_LOG_LEVEL` 决定（模块 `desktop`，默认 `info`，不读 `logs/config.json`，不受服务端临时覆盖影响）；桌面壳拉起正式 server 子进程时会清除继承的 `HERMIT_LOG_LEVEL`，server 按自己的 `logs/config.json` 或默认决定级别，`renderer_gone` 为 error、`renderer_unresponsive` 为 warn、`renderer_memory` 阈值采样 warn / `periodic=true` info、其余 info。事件名为 snake_case：渲染进程崩溃 `renderer_gone`、无响应 `renderer_unresponsive`/`renderer_responsive`、内存采样 `renderer_memory`、堆快照 `renderer_heap_snapshot`；本地 UI 启动检查失败 `ui_bundle_missing`/`ui_bundle_invalid`（error，`uiDir` 与固定 `reason`：如 `ui_dir_missing`/`index_missing`/`index_empty`/`assets_missing`/`assets_empty`），窗口加载失败 `ui_load_failed`（warn，`code`/`description`/去掉 token 的 `url`），本地 UI 请求拒绝/失败 `ui_request_failed`（info，`path`（截断 300、无 query）、`status`、`reason`；同一路径+状态 5 秒节流），同源代理到 server 失败 `server_proxy_failed`（warn，`method`、`path`（无 query）、`error`：稳定错误码或 `net::ERR_*`，不含 URL/query/header/body）；崩溃/无响应/内存采样带最近一次内存样本（`workingSetMb`、`heapMb`、`sampledSecAgo`），`renderer_memory` 的 `pid` 是渲染进程 pid（`webContents.getOSProcessId()`），soak 周期性采样行带 `periodic:true`。本地 server 生命周期事件：`server_attach`（info，`mode`、`serverPid`、`serverBuildId?`、`serverPort`、`appVersion`、`waitedMs`、可选 `runtimeLauncher`/`nodeVersion`）、`server_attach_failed`（error，`reason`、`serverPort`、`appVersion`、可选 `pid`）、`server_attach_waiting`、`server_stale_claim`（warn）、`server_recovery_stop`、`server_unresponsive_recovered`（warn）、`server_lost`（warn）、`server_health_failed`（warn，首次与节流）、`server_identity_unverifiable`（warn）、`server_stop_requested`（info）、`server_stop_result`（info，含 `method`/`reason`/`waitedMs`；他方已排空时带 `draining:true`；`ok:false` 且 `reason!=='busy'` 为 error，busy 交回确认不算错误）、`server_stop_marker_failed`（warn，仅稳定错误码）、`server_detached`、`server_intentional_stop_detected`、`server_build_mismatch`（info，`serverBuildId`/`appBuildId`，附着到较早构建的健康 server 时记录；待切换由协调器登记 pending，主窗口加载后发一次非阻塞待切换通知且仅在展示后写 `notified:true`，延迟加载窗口补发一次；托盘提供立即切换/重试/切换中禁用停止/重启与显式降级，切换失败回滚或回滚失败错误框，不设持久状态墙）；均不记 token、消息或错误正文。启动里程碑也写入同一日志：`window_created`（`loadPlan:skeleton|defer|load`、`show`）、`skeleton_loaded`、`window_ready_to_show`、`server_ready`、`window_loaded`（`deferred`、`shown`、`reason`：`server-ready|show|command|settings|retry|recovery`）、`window_load_deferred`（隐藏窗口保持待加载）、`window_load_retry`（`attempts`、`retryMs`），均带 `sinceStartMs`。旧纯文本格式的 `desktop.log` 在升级后首次获得单实例锁启动时改名为 `desktop.log.legacy`（拿不到锁的第二实例不迁移、不读写日志），新日志从空 JSONL 开始。

- **启动缓存与骨架**：桌面壳只把外观偏好（`mode`/`family`/`resolved`/`surface`/`tone`，白名单校验、文件上限 4KB）写入启动缓存；不缓存令牌、URL 或会话数据。`surface`/`tone` 是家族 CSS 加载后的实际表面色与明暗基调；旧缓存缺这两项时按 `resolved` 回落。骨架页按该表面色铺底、按 `tone` 选 Logo 色版，因此只有深色或只有浅色色板的家族也能匹配；server 尚未就绪且窗口需要显示时先加载无脚本、无网络、CSP 限制的静态骨架页，server 就绪后再切换到真实页面。登录项/后台启动（`showOnStart` 为假）保持隐藏且不加载重 UI，直到首次真正显示（托盘、`activate`、菜单命令等）才加载；启动期用户关闭/隐藏的可见窗口在 server 就绪时只在后台加载真实页面，不会再次 `show()/focus()` 弹回；启动期菜单命令只排队，不会对尚未就绪的 server 触发加载；延迟加载失败时恢复待加载状态并做有限次退避重试；server 监督重启或手动重启恢复后，已失败过的可见窗口会重置重试预算并重新加载（`reason=recovery`），从未尝试真实加载或已被用户隐藏的窗口仍保持待加载。主题变化经 preload 的 `reportAppearance` 在家族 CSS 就位后回写缓存。
- **启动/内存门禁**：`pnpm perf:desktop-startup --check --mode ci --log <desktop.log>` 按 JSONL 行解析启动里程碑（含隐藏窗口不得在首次显示前加载的检查 `desktopStartupHiddenLoadedBeforeShow`）；`pnpm perf:desktop-memory --check --mode ci --log <desktop.log>` 校验 `renderer_memory` 采样、阈值与 10 分钟冷却。两者都只读 JSONL 的 `msg`/`bindings.windowId`/`data`，生命周期等无关合法事件忽略、不计坏行，`desktop.log.legacy` 不参与门禁。`pnpm perf:desktop-run --mode nightly|soak` 会在隔离 home 中启动真实桌面壳（隔离 `userData` 预置 `login-item-setup`，不注册登录项；子进程环境固定 `HERMIT_LOG_LEVEL=info`，避免宿主级别过滤掉门禁依赖的里程碑）、收集 `desktop.log` 后依次运行上述两个门禁（CI 的 nightly `desktop-gate` 与 8h `soak` 作业在自托管 macOS GUI runner 上自动执行）。缺日志/无样本/坏行都会明确失败，复现步骤见 [PERF.md](PERF.md)。桌面/perf 清理只对隔离 home 生效（拒绝正式 `~/.hermit-ai`、dev 状态目录、home 与根目录）：先按 `server.json`/`instance.lock` 记录核对进程身份，再调用 `POST /api/server/stop`（`confirm:true`）；API 不可用或未在时限内退出时，只对身份仍匹配的 Hermit 进程按 pid/pgid 发 SIGTERM→复核→SIGKILL，不按进程名批量杀，身份不匹配或无法核对时不发信号。
- **soak 早停与编排**：`pnpm perf:soak:run`（CI 8h `soak` 作业直接运行 `node scripts/perf-soak-run.mjs`）并行启动账本与桌面壳 8h soak，日志分别写入 `tmp/perf-soak-run.log` 与 `tmp/perf-desktop-soak-run.log`。任一侧失败、被信号杀或退出 0 但报告未通过时会以不覆盖已有文件的原子创建写 `tmp/perf-soak.abort` 让另一侧优雅早停（已有标记保留其 source/reason，编排器只合并 `failedSide`，合并失败保留原文件内容）。桌面 runner 早停写部分报告（`stoppedEarly:true`、`partial:true`、`stop` 详情与 `desktopEarlyStop` failure）；账本运行早停写 `stoppedEarly:true`、`stop` 与 `soakEarlyStop` failure（`checks.earlyStopClean=false`、`soakDurationSatisfied=false`，账本报告没有 `partial` 字段）；账本稳态 setup 失败写 `setup.setupFailure`/`setup.steady.failure` 与 `steadyStateReady` failure（`stoppedEarly:false`、`checks.earlyStopClean=true`，smoke 下 `soakDurationSatisfied=true`）；runner 顶层异常也写失败报告（`runnerError`、`stoppedEarly:true`、`stop.kind='runnerError'`）并清理，以上均 `pass:false` 退出 1，无 `--check` 也失败。正常退出 0 不写 abort；另一侧超过 grace 60s 未退会被 SIGTERM，再 15s 后 SIGKILL，编排器读取 `--state-file` 清理残留 Electron/server/Chromium/沙箱并校验无存活进程；只有两侧报告均通过才退出 0。手动并行运行时给两个 runner 传同一个 `--abort-file` 与各自 `--state-file` 即可联动（未传 abort 文件则无联动）。
- **soak 安静运行前提与主机状态记录**：8h 复跑前确认 `main == origin/main`、工作区干净且无本任务残留进程；优先在夜间/低负载时段运行，退出 Hermit.app、其它 Electron/构建/Claude 会话与重负载任务，用 `caffeinate -dimsu` 防休眠，运行期间不启动本地重任务。共享 macOS 主机上的内存压缩、页面驻留与调度争用会放大 OS RSS、事件循环单点停顿和桌面冷启动耗时（2026-12-19 运行实测 RSS 与 renderer RSS 去趋势相关 0.94，服务端受追踪分配稳定）。CI `soak` 作业在运行前后各记录一份主机状态到 `tmp/perf-soak-host-before.log` / `tmp/perf-soak-host-after.log`（`date -u`、`uptime`、`sysctl vm.swapusage`、`vm_stat`、按 CPU/RSS 排序的 `ps` 摘要；步骤 `continue-on-error: true`、逐条 `|| true`，运行后步骤 `if: always()`），两份日志随 `perf-soak` artifact 上传，只用于复盘，不改变门禁。
- **soak 报告字段与门禁口径**：账本 `summary` 每个条目附带 `sustainedMax`（`scripts/perf-soak-guard.mjs` 的 `sustainedPeak`：所有长度为 `protocol.earlyStop.ledger.absoluteConsecutiveSamples`（默认 3）的连续窗口最小值的最大值，按原始样本顺序计算，缺失/非有限值不补洞并跳过包含它们的窗口；不足一个窗口为 `null`），`perf-budget.mjs` 暴露 `<metric>#sustainedMax`。`soak.ledger.sustainedAbsolute`（`server.eventLoopP99Ms` 100ms、`server.eventLoopMaxMs` 250ms）在 soak 档用 `sustainedMax` 判定最终绝对上限（与早停“连续 3 个新样本超限”一致，`checked`/`failures` 带 `rawMax` 与 `sustainedWindowSamples`），ci/nightly 仍用 raw `max`；`summary[metric]` 存在但 `sustainedMax` 缺失/非有限时以 `reason:'missingSustainedMax'`（`kind:'absolute'`）写入 `failures` 并记录 `missing`，不回退 raw max；`summary[metric]` 整体缺失（partial fixture）保持 `missingValue` 仅记录 `missing`、不失败。`soak.ledger.driftPerHour` 改为跟踪进程内受追踪分配（`client.heapUsedBytes` 2 MiB/h；`client.heapTotalBytes`/`server.heapTotalBytes`/`server.externalBytes`/`server.workerIndexPeakHeapBytes`/`server.interactiveWorkersPeakHeapBytes` 16 MiB/h 及既有缓存/读模型/磁盘项），移除 `server.rssBytes`/`client.rssBytes` 的漂移门禁，RSS 仍输出 `trend` 诊断并保留绝对上限（`server.rssBytes` 1.5 GiB、`client.rssBytes` 512 MiB）；新增受追踪漂移指标同时在 `soak.ledger.absolute` 补齐与 nightly 相同的上限（`client.heapTotalBytes` 128 MiB、`server.heapTotalBytes` 512 MiB、`server.externalBytes`/`server.workerIndexPeakHeapBytes` 256 MiB）。纯 native/OS 且不进入 V8 heap/external/worker/cache/SQLite 计数的泄漏仍只受 RSS 绝对上限约束，属已知残留风险。
- **内存采样**：桌面壳每分钟对每个窗口采样一次，各窗口并行、互不阻塞；读取渲染进程 JS 堆最多等 5 秒，无响应的窗口本轮直接跳过，且前一次读取未返回时不会每分钟再堆一个挂起调用。只有工作集超过 1.5 GiB 才写 `renderer_memory` 行，同一窗口最多每 10 分钟一条（壳侧按窗口 id 计冷却，`pid` 为渲染进程 pid；门禁按 `pid:window` 校验冷却）；soak 模式（`HERMIT_MEMORY_SOAK=1`）每次采样写一条 `periodic=true` 行供漂移检查，不计入冷却。采样只记录，不会重载或结束窗口。
- **堆快照**：定位内存持有链时用 `HERMIT_HEAP_SNAPSHOT=1` 启动桌面壳，窗口第一次超过上述阈值会写 `logs/heap-window<编号>-<时间>.heapsnapshot`，用 Chrome DevTools 的 Memory 面板打开；文件可能很大，看完删除。

### 系统服务托管

- 先看状态：`hermit service status --json`（隔离 home 带 `--home <dir>`）；macOS `launchctl print gui/$(id -u)/<label>`，Linux `systemctl --user status <label>` 与 `journalctl --user -u <label>`，Windows `schtasks /Query /TN "<label>" /FO LIST /V`。`label` 可从 `service status --json` 或 `logs/desktop.log` 的 `service_*` 事件读取；默认 home 的 macOS label 是 `dev.hermitai.server`，其他 home 为 `dev.hermitai.server.<home sha256 前 8 位>`，不会与正式实例互相覆盖。
- Logs：macOS `<home>/logs/service.out.log` 与 `service.err.log`；`HERMIT_SERVICE_MANAGED=1` 的实例遇到已有存活 server 时零文件副作用退出 0，并在 `logs/service.log` 与 stderr 记 `server_service_skipped_busy`；不要据此反复手动启动或删除锁文件。
- 运行中开启服务后 `service_handover_deferred` 是预期行为：原 detached server 不被中断，`service status --json` 显示 `managedRunning:false`、`serverRunning:true`、`handoverDeferred:true`；下次 `hermit start`、切换版本或重新登录后由服务管理器接管。若 `service_start_failed`（reason 如 `command_failed`/`timeout`/`access_denied`），显式启动会退回壳/CLI detached 方式（`managedBy:'shell'`），修复管理器或权限后重新 `service install`/`start`；`service_target_incompatible` 表示当前 runtime 是 Electron-only（缺 `node/`），回滚或改用 Node 运行时归档。
- Linux 容器/无用户 systemd/无 D-Bus 环境返回 `service_unsupported`（`no_systemd`，退出 65）并继续使用 detached，不提示反复重试；权限不足返回 `access_denied`。Windows 任务计划程序使用当前用户登录触发、`IgnoreNew` 与失败重启，不隐藏控制台窗口的真实行为尚未在 Windows 宿主验证。
- 手动清理只针对当前 home 的 `label`：macOS `launchctl bootout gui/$(id -u)/<label>` 后删除对应 plist；Linux `systemctl --user disable --now <label>` 后删除对应 unit 并 `systemctl --user daemon-reload`；Windows `schtasks /Delete /TN "<label>" /F`。不要按进程名批量杀进程，不要编辑正式服务的 plist/unit 或 `<home>/token`；`service uninstall` 会按当前状态处理托管 server 与单元文件。
- 旧运行时清理：服务启用期间不要手工删除 `runtime/current`、`runtime/node/current` 指向的 build/node（GC 也会保护它们）；需要释放空间先用 `hermit cleanup --dry-run --json` 查看，再执行 `hermit cleanup --json`。`runtime_gc_skipped` 的 `lock_busy`/`ops_busy` 在下一次触发或手动重试时自行恢复；`runtime_gc_entry_failed` 的 `deferred` 不表示失败循环，留在原地下次清理。

### 终端起不来

`pnpm install` 会执行 `server/scripts/fix-node-pty.mjs`，修复部分环境下 `node-pty` 预编译 `spawn-helper` 缺少执行位导致的 `posix_spawnp failed`。如果终端仍无法启动：

```bash
pnpm rebuild node-pty
chmod +x node_modules/.pnpm/node-pty@*/node_modules/node-pty/prebuilds/*/spawn-helper
```

也可以用 `HERMIT_TERMINAL_DISABLED=1` 完全关闭终端。

### 页面停在令牌输入页

- 桌面应用：确认 `~/.hermit-ai/token` 存在，必要时重启应用。
- 本机浏览器：粘贴 `~/.hermit-ai/token` 的内容；本机不提供配对入口（在本机配对会把主人钥匙换成设备钥匙）。
- 其他设备：用手机 App 扫描电脑上的配对二维码；没有相机时在浏览器打开 `/pair` 手动输入电脑上显示的 6 位码（公网入口开启时只能扫码）。

### Tailscale / HTTPS

- 远程连接页会显示 Tailscale 状态、MagicDNS、HTTPS 探测结果和旧名称提示。
- serve 规则以创建时的 MagicDNS 名为键；设备改名后需要重新执行 `tailscale serve`。
- 只展示命令，不代改配置。

### 公网入口（Funnel）

- 远程连接页的网络详情有「公网入口」一行：已开启 / 无法检测 / 未开启。
- 「无法检测」表示 `tailscale serve status --json` 读不到（CLI 不在 PATH、daemon 未运行或超时）。此时通常按公网入口仍开启处理，配对必须扫码；若 CLI 明确连不上本机 daemon 且本机已没有 tailnet 接口，则按未开启处理。探测失败但记得上次地址时，页面会保留地址并标注「当前无法确认」。修好 CLI 后重新检测即可恢复扫码配对。
- 桌面壳和 launchd 不继承 shell PATH；需要的机器用 `HERMIT_TAILSCALE_BIN` 指定路径。
- Funnel 443 的主机名与 MagicDNS 相同，所以在 Mac 上用该地址打开会被当成远程；本机请用 `http://localhost:8787` 或桌面 App。

### 实例冲突

一个状态目录只允许一个 server。启动时用 `instance.lock` 与 `server.json` 核对已有实例的进程身份（平台启动身份 token 与 Hermit 命令行）并清扫上次遗留的子进程；确认存活的 Hermit 才让第二个实例拒绝启动（非托管以 75 退出，而不是抢端口；`HERMIT_SERVICE_MANAGED=1` 的托管启动不写任何文件、只向 stderr 与 `logs/service.log` 记一行 `server_service_skipped_busy` 并以 0 退出），强杀或重启后 pid 被无关进程复用留下的陈旧所有权文件按陈旧回收，不会永久拒绝启动。桌面壳与安装脚本同样按记录里的进程启动标识核对 `server.json`/`instance.lock`（旧格式回退 `startedAt` 容差与 Hermit 命令行，身份无法核验时保守视为存活、不杀不清），只清可确认陈旧的声明，不按 pid 或命令行误杀其他存活 Hermit。进程退出与子树回收同样经平台适配层：POSIX 用进程组与信号（`resolveSignalTarget` 仅在 `pgid === pid` 时发负 pgid）；Windows 无 POSIX 信号/进程组，逐 pid 用新鲜 CIM 身份核验（token 必须与快照/记录一致）后发终止，核验失败、超时或 token 变化即停止剩余终止且不调用 kill，中间祖先节点缺失或身份不符时整棵子树跳过，不使用 `taskkill /T` 或 Job Objects；`processes.json` 的 `pgid` 仍记 leader pid。需要并行运行时，用不同的 `HERMIT_STATE_DIR` 和 `PORT`。监督模式下 `instance.lock` 由 Supervisor 持有、API 子进程不持锁，启动时对上一轮 handoff 与旧 owner 的仲裁及拒绝码 `handoff_in_progress`/`live_instance` 见「监督模式（Supervisor 与 API）」。

### Runner 存储迁移（F1）

- 旧入口启动报 `[hermit] state_migration_committed: ...` 并以 1 退出：`HERMIT_RUNNER_STORAGE` 关闭但 `state-migration.json` 为 `committed`（旧数据已移到 `migrated-legacy/`）。要使用迁移后的数据就开启 `HERMIT_RUNNER_STORAGE=1` 启动；要回到旧路径，停止 server 后运行 `hermit export-legacy --state-dir <STATE_DIR>`（默认 `~/.hermit-ai`），成功后关闭 F1 再启动。`reason` 为 `legacy_moved`/`move_incomplete`/`move_inconsistent` 或状态文件损坏时的 `state_file_invalid`；详情与阻断项见 [Runner 存储布局与迁移](#runner-存储布局与迁移f1)。
- 启动报 `[hermit] state_migration_failed: ...` 或以 1 退出：旧数据未动，查看 `logs/server.jsonl` 的 `state_migration_failed`（`reason` 如 `live_processes`/`instance_running`/`ops_lock_busy`/`source_changed`/`backup_failed`/`build_failed`/`move_inconsistent`/`generation_missing`）。排除原因后重新以 F1 开启启动即可续跑；`prepared` 期间旧数据有变化会在下次启动按当前旧数据重新准备。
- `runner_session_runtime_corrupt`：`session-runtime.json` 损坏已隔离为同目录 `session-runtime.json.corrupt-*`，服务按快照缺失继续运行并从 `state.json` 恢复各会话运行态版本；可删除隔离副本。

### 提示词库损坏

设置页会提示「提示词库已损坏」并暂停用户提示词编辑，内置默认 / 最小提示仍可选。原 `system-prompts.json` 保留不动；任何一次被拒的写入都会在同目录生成 `.corrupt-<时间戳>` 副本。修复 JSON（例如把内容改成 `{"version":1,"prompts":{}}` 从空库开始）后重启服务即可恢复编辑。已创建会话的 `prompt-bindings/` 与 `prompt-blobs/` 不受影响，继续按创建时的文本运行。如果默认仍指向已被清空的提示词，设置页会标出「当前默认（提示词已不存在）」并提示新会话实际使用内置默认；重新选择一次即可清除。

### 会话提示词绑定损坏

单个 `prompt-bindings/<sessionId>.json` 损坏、或其 blob 缺失/已损坏时，该会话的发送、分叉和侧边提问都会报错，但其他会话不受影响。发送失败的错误提示带有「清除损坏的绑定」操作；也可以直接调用 `DELETE /api/sessions/<sessionId>/system-prompt-binding`。清除只删除 Hermit 的 binding（以及无其他 binding 引用时的 blob），不删除 transcript；SDK 默认会把会话首轮的提示词记录进 transcript 并在 `resume` 时原样复用，所以已经记录过提示词的老会话可能仍按记录运行——清除用于让发送恢复，不是改写会话提示词的手段。binding 目录整体不可读时报 `system_prompt_binding_corrupt`；adoption 写 binding 失败时报 `system_prompt_binding_write_failed`，服务不会把会话静默当成无绑定；写入恢复后下一次读取会重试。

### 服务端重启后

活跃 run 记录在 `runs.json`；重启后前端收到 `hello.interrupted`，顶部提示「上次生成因服务端重启中断」。已中断 run 中尚未写入 jsonl 的片段不做持久化，刷新后以磁盘记录为准。

已知限制见 [README](../README.md#已知限制)。

## 5. 版本与发版

### 版本号规则

版本号只表达「升级预期」，不表达改动量。0.x 阶段按三档走：

| 版本位 | 什么时候动 | 例子 |
| --- | --- | --- |
| PATCH | 日常迭代：修 bug、小功能、行为微调；不破坏现有数据与协议 | 0.1.0 → 0.1.1 |
| MINOR | 破坏性变更，或作为产品里程碑单独发布 | 0.1.5 → 0.2.0 |
| MAJOR | 1.0 起承诺兼容；之后新功能走 MINOR、修复走 PATCH、破坏走 MAJOR | 0.x → 1.0.0 |

MINOR 不设上限，`0.10.0` 比 `0.9.0` 大；1.0 不是攒够次数兑换的，只在愿意承诺存储格式、
协议和行为不再随意破坏时，由人主动宣布。预发布用 `<version>-beta.N`，只给需要灰度或有风险
的改动；桌面更新不降级，正式版用户不会被自动带到 beta。

### 准备版本

版本号的唯一事实源是根 `package.json` 的 `version`。发版时先更新它，再同步各端：

```bash
pnpm version:set 0.2.0   # 更新根版本并同步 server、desktop、Android、iOS 的展示版本
pnpm version:set         # 按当前根版本重新同步（幂等）
```

`scripts/set-version.mjs` 会写 `server/package.json`、`desktop/package.json`、
`app/android/app/build.gradle` 的 `versionName` 和 `app/ios/project.yml` 的
`MARKETING_VERSION`。`pnpm version:set` 不管下面两件事，`pnpm release` 会自动处理：

1. Android 的 `versionCode` 与 iOS 的 `CURRENT_PROJECT_VERSION` 各加一；它们是单调递增的
   内部构建号，不跟随 semver。
2. 发布前检查 `CHANGELOG.md` 是否有当前版本段落。脚本**不写** CHANGELOG：缺少时只按上次
   tag 以来的提交生成一份草稿到 `tmp/release-<version>-changelog.md`，最终内容必须由人审阅后
   写进 `CHANGELOG.md`。草稿只收 `feat`、`fix`、`perf`，测试、重构、依赖、文档等内部提交不列，
   无法识别的提交放「其他」供人工判断；它是对外发布说明，也是桌面壳升级后展示的「更新内容」
   和 Release 说明的来源，当前版本不能漏。

版本号和 CHANGELOG 在 `chore/release-<version>` 分支上由 `pnpm release --continue` 提交到
**同一个 commit**，再 ff 合并到 `main`；`main` 的 ruleset 对维护者保留 bypass，脚本用当前
git 凭据推送。

### 发布桌面版

发布分成两步，中间必须停一次让人审阅 CHANGELOG（`release` skill 负责在 agent 会话里触发，
步骤和判定以本节为准）。发版前先确认最近一次月度 8h `soak`、`desktop-gate` nightly 与每日 `perf-gate` nightly 通过（GitHub Actions 的 Perf desktop / CI 运行记录）；超过一个月没有月度 soak 或 nightly 变红时，先在发版前跑一次 `gh workflow run CI -f soak=true`（性能门禁另用 `-f perf=true`）并处理失败，不要带着未知性能回退发版。

```bash
pnpm release 0.1.15                     # 准备版本并停住；不提交、不构建
# 审阅并修改 CHANGELOG.md 的 ## [0.1.15] 段
pnpm release 0.1.15 --continue          # 提交 → 检查 → 构建 → 发布 → 验证 feed
pnpm release 0.1.15 --dry-run           # 只校验并打印计划
pnpm release 0.1.15 --skip-build        # 复用 desktop/dist 里已有的产物
pnpm release 0.1.15 --skip-checks       # 跳过 pnpm verify
pnpm release 0.1.15 --skip-prepare      # 版本与 CHANGELOG 已提交，只发布
pnpm release 0.1.15 --notes=tmp/n.md    # 用指定文件作为 Release 说明（不改 CHANGELOG）
pnpm release 0.1.15 --print-changelog   # 只打印按提交生成的 CHANGELOG 草稿，供参考
```

第一步 `pnpm release <version>` 从 `main` 开 `chore/release-<version>` 分支，做：

1. `pnpm version:set <version>`，Android `versionCode` 与 iOS `CURRENT_PROJECT_VERSION` 各加一。
2. 如果 `CHANGELOG.md` 已有该版本段落，打印出来供审阅；没有则生成草稿到 `tmp/`，
   **不写入 CHANGELOG.md**。
3. 停在这里，退出码 0，分支保留、文件未提交。

审阅阶段由人决定发布说明的最终措辞。可以直接采用草稿，也可以改写；写好后放进
`CHANGELOG.md`，标题格式 `## [<version>] - YYYY-MM-DD`。不同意的版本可以放弃：
`git restore .` 后 `git switch main`，再删掉 `chore/release-<version>` 分支。

### 更新日志怎么写

版本段落同时是 Release 说明和桌面壳升级后展示的「更新内容」，按用户视角写：

- 一条一句话，先说结果：用户能看到什么、少做什么、哪里不再出错；不写实现方式、文件、内部
  术语和提交范围。
- 只写用户能感知的变化。纯重构、测试、依赖升级、内部清理不单独列。
- 每版 1–4 条；超过说明该合并成一条或者细节根本不用写。段落是摘要，完整改动看提交历史。
- 分类用 `### 新增`、`### 改进`、`### 修复`、`### 移除`，没有内容的类别不写；顺序同上。
- 修复写现象与影响（「导出大文件时进度卡住」），不写根因。
- 草稿里的提交式措辞要改写成用户语言再给作者看，不要直接贴。

第二步 `pnpm release <version> --continue` 才做后续动作：

1. 校验 `CHANGELOG.md` 已有当前版本段落且正文非空；缺段落或空段落直接失败。
2. 只提交版本文件和 `CHANGELOG.md`，提交信息 `chore(release): 发布 <version>`；两者在同一个
   commit 里。
3. 跑 `pnpm verify`（`--skip-checks` 跳过），通过后 ff 合并回 `main` 并用维护者 bypass 推送。
4. 构建、签名、公证；校验两个架构的 dmg 都有公证票据，`latest-mac.yml` 的版本正确，两个 zip
   的大小与 sha512 与清单同源；再为两个 dmg、两个 zip 和 `latest-mac.yml` 生成
   `SHA256SUMS.txt`。
5. 打 tag 并推送，用 `gh release create` 建 Release（正式版标 latest，预发布标 prerelease）
   并上传产物（含 `SHA256SUMS.txt`）。
6. 轮询 feed：正式版验证 `latest/download/latest-mac.yml`，预发布验证该 tag 自己的清单。

tag 推送成功但上传中断时，重跑 `pnpm release <version> --continue`（已合并就在 `main` 上）
会复用已有 tag，用 `--clobber` 补传；构建期间 HEAD 被别的会话改动时脚本会中止，不会把 tag
打到未构建的提交。

`--skip-build` 只用于同一次构建的断点续传：它会按两个架构的构建记录重算清单，并核对每个 zip
的大小与 sha512；不能拿跨次构建的残留产物发版。

发布完成后重启 Hermit，约 10 秒后会自动检查更新并显示下载入口；已经开着的窗口在聚焦时也会
检查，但同一台机器最多每 30 分钟一次。

预发布版本（`<version>-beta.N`）建 Release 时不标 latest，`latest/download/` 继续指向正式版，
试用需要手动下载对应 tag 的产物。

`v*` tag 推送后不能删、也不能改指向（tag ruleset）；确实需要重打时，先在 Settings → Rules
临时停用该 ruleset。

### 桌面应用更新

`pnpm desktop:release` 在签名、公证、staple 之后生成 Squirrel.Mac 用的
`Hermit-<version>-<arch>-mac.zip`、对应的 `.blockmap`，并把两个架构合并成
`desktop/dist/latest-mac.yml`。应用从 `releases/latest/download/` 读取清单，不需要改客户端。
旧 Release 不要删，差分下载要从旧 tag 取 blockmap。检查/下载/重启的状态机、本机验收
（本地 feed 与 `HERMIT_UPDATE_MOCK`）和边界见 [DESKTOP-UPDATE.md](DESKTOP-UPDATE.md)。

### 平台范围

桌面版目前只发 macOS，Electron 壳和安装包仍仅 macOS。便携 runtime 的 stage/归档脚本支持 `darwin|linux|win32` × `arm64|x64`，但只允许在对应宿主平台生成（拒绝交叉构建），本机只在 macOS arm64 实测，Linux/Windows 原生构建与运行尚未验证；CLI 命令、系统服务与浏览器使用流程在后续批次接入。补非 macOS 桌面壳时先处理打包与更新清单，Windows 还要解决进程树回收与终端 shell（见 `server/src/process/tree.ts`、`server/src/terminal/manager.ts`）。

## 6. 开源仓库设置

仓库可以在没有任何提交时先建好并完成大部分设置；`main` 的 ruleset 也可以先按分支模式建，
required status checks 等第一次 CI 跑出结果后再补。建议的顺序：

1. 新建空仓库，不勾 README、`.gitignore` 和 LICENSE。首次推送的分支会成为默认分支，
   在 Settings → General 确认它是 `main`。
2. 合并策略：只允许 squash，开启合并后自动删除分支。PR 标题会成为最终提交信息，
   由 CI 的 `pr-title` job 校验。
3. ruleset（Settings → Rules → New ruleset → New branch ruleset），目标 `main`：
   - 禁止直接 push（Restrict pushes）；维护者需要时使用 bypass。
   - Require a pull request before merging。单人维护时 approval 数量可以是 0；
     开启 CODEOWNERS 审核后，外部 PR 需要维护者批准。
   - Require status checks to pass：`required`（单一汇总门禁，已覆盖 `static`、`tests`、
     `build`、`e2e`、`pr-title` 的结果），并勾选 Require branches to be up to date。
     旧 ruleset 里的 `verify (ubuntu-latest)` 等名字在 DAG 拆分后不再存在，需改成 `required`。
   - ruleset 对公开仓库免费；私有仓库需要 GitHub Pro/Team。
4. 另建一个 tag ruleset，目标 `v*`：禁止删除和强推（non-fast-forward）。发布 tag 只增不改；
   确实需要重打时先临时停用该 ruleset。
5. 安全（公开仓库免费）：Settings → Code security 打开 Dependabot alerts、Secret scanning
   和 Push protection；Security → Advisories 打开 Private vulnerability reporting。
   `SECURITY.md` 与 Issue 模板已经指向私密报告入口。
6. Actions：Fork pull request workflows 保持默认的「Require approval for first-time
   contributors」。workflow 已声明 `permissions: contents: read`，不要给 fork PR 发 secret。
7. 首次推送后，确认 `required`、`pr-title` 和各 job 都至少跑过一次，再回到 ruleset
   勾选 required checks。

macOS 托管 job 的 runner 默认走 GitHub 托管的 `macos-latest`（3 核 M1 / 7GB，
Free 计划账号级最多 5 个并发 macOS job），Ubuntu 也走 GitHub 托管。仓库变量
`MACOS_RUNNER` 可覆盖 macOS runner（例如临时切到 Namespace 的
`namespace-profile-macos`）；仓库变量 `E2E_SHARDS` 可覆盖全量 e2e 分片数
（默认 2，1–8；`affected` 路由始终 1 片）。job id 与 `required` 检查名不变。性能门禁（`perf-gate` /
`desktop-gate` / `soak`）不在 PR 必需检查里，由每日/月度定时与发版前检查兜底。

检查名必须与 `.github/workflows/ci.yml` 里的 job `name` 一致。改 job 名等于改门禁名，
需要同步更新 ruleset 和本节。

