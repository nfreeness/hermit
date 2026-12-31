# 安全模型

Hermit 的资产是「以运行 server 的用户身份执行命令」的能力。它由三样东西合成：Claude Code 的工具执行、服务端终端 PTY、以及写 Claude 设置（一次 `hooks` 写入等价于持久化执行）。本文说明边界；设备钥匙的完整设计见 [DEVICE-TOKENS.md](DEVICE-TOKENS.md)。

本文是安全模型，不是漏洞报告入口。发现漏洞请按根目录 [SECURITY.md](../SECURITY.md) 的私密渠道报告，不要开公开 issue。

## 1. 执行点与权限等价

- 服务端是唯一执行点。所有已授权客户端看到同一条运行流。
- 配对的设备就是你的设备：拿到钥匙的客户端可以聊天、使用终端、切换 `bypassPermissions`、写 Claude 设置、添加项目、浏览文件系统，与桌面端同权。
- 撤销是唯一的收回方式。丢了一台设备就撤销它。
- 钥匙管理里只有「撤销自己」例外：配对设备可以撤销自己（App 的「退出这台设备」），不能撤销其他设备；生成配对码、列出设备、轮换本机令牌仍只接受「本机 + 本机令牌」——配对设备不能给自己铸造继任者。

## 2. 监听与来源白名单

- 默认只监听回环地址。远程访问是显式开关：`HERMIT_REMOTE=1` 或显式 `HOST`。
- 来源白名单在鉴权之前生效：默认只接受 `127.0.0.0/8`、`::1`、`100.64.0.0/10` 与 `fd7a:115c:a1e0::/48`（Tailscale 的 IPv4/IPv6 段）。
- 其他网段用 `HERMIT_ALLOWED_SOURCES` 显式加入；写错的条目会在启动日志里逐个告警，不会悄悄生效。
- 被拒绝的来源连静态页面都拿不到。
- `X-Forwarded-For` 只在连接确实来自本机时才采信，并从右往左取第一个不是本机的条目。代理必须追加真实客户端地址，不能原样透传客户端自带的值。
- 公网隧道（Funnel / `HERMIT_PUBLIC_ORIGINS`）从回环代理进来，来源地址是公网客户端，不在白名单里。唯一放行条件是「连接来自回环 + `Host` 是已探测到的公网入口」；这不是网络层隔离，后续仍要过 secret 与令牌。本机其他地址上的 Vite/反代不享受这个豁免，远程浏览器仍按 `X-Forwarded-For` 判定。
- 公网入口开启时，「本机」要求来源确实是本机地址，且 `Host` 是 `localhost`/`127.0.0.1`/`::1`。公用的 MagicDNS 名会被当成远程，避免公网请求被当成本机。
- 监督模式（`HERMIT_SUPERVISOR` 启用，见 [OPERATIONS.md](OPERATIONS.md#监督模式supervisor-与-api)）：来源、监听、令牌与 Origin/Host 判定的运行态事实只在 Supervisor 计算并维护唯一快照（公网模式、是否要求配对 secret、允许的来源、动态 Origin 列表），以版本化 `security.state` 经认证内部通道下发给 API；API 不自行刷新或扩大白名单，只按本地已收到的快照做同样的鉴权检查。首次快照到达前与内部通道失联时 fail-closed：公网视为开启且要求 secret、动态 Origin 列表为空、tailnet/LAN owner 请求拒绝。
- 公共端口由 Supervisor 监听，HTTP 与 WebSocket 原样转发到当前激活 API 的 Unix socket；转发前剥离客户端提供的所有 `x-hermit-supervisor-*` 内部头，再按真实连接注入 `x-hermit-supervisor-internal: 1`、对端地址、`Host`、`Origin`、`X-Forwarded-For`、`connectionId` 与公网入口标记。API 只监听自己的内部 socket，并只信任带 `x-hermit-supervisor-internal: 1` 的本地请求；缺少该头的 Unix socket 请求按不可信 fail-closed 拒绝，公共网络上伪造这些头不会生效。
- 内部通道只有本用户可读的本地 Unix socket（POSIX `run/ipc-<hash>.sock`、`run/api-<bootId>.sock`、`run/runner-<gen>-<hash>.sock`，Windows 命名管道未实测），目录 `run/` 与 `runtime/ipc/` 为 0700，连接需 HMAC-SHA256 握手证明（共享密钥 `runtime/ipc/<supervisorBootId>.key`，0600，每次 Supervisor 启动新生成，不写入 `supervisor.json`、`server.json`、日志或审计）。
- 试运行（trial）API 不监听公共端口、不挂公共路由、无写权，只连 Supervisor 内部 socket 做只读启动校验。

## 3. 令牌与设备钥匙

**一把锁，多把钥匙。** 完整设计见 [DEVICE-TOKENS.md](DEVICE-TOKENS.md)。

- `token` 文件里的是「本机令牌」，只在运行 Hermit 的这台机器上有效；其他设备通过一次性配对码换取**自己的**令牌，存在 `<STATE_DIR>/devices.json`（0600，只存 sha256）。
- 每把钥匙的权限一样（持有即主人），但可以单独撤销，审计和连接记录也能说出是哪台设备。撤销会立即关闭它的 WebSocket（4002）、中止它发起的运行、终止它打开的终端；撤销是 best-effort，其他设备接手同一个 run 时会一起停下。
- 生成配对码、列出设备、轮换本机令牌要求「本机 + 本机令牌」，防止已泄漏的设备钥匙给自己铸造继任者；解除设备配对允许主人解除任意设备，已配对设备只能解除自己。
- **停止本地服务**（`POST /api/server/stop`）只接受本机来源 + 本机 `Authorization: Bearer` header 的主人令牌，不接受 `?token=`、设备令牌、公网/非回环 `Host`、远端 `X-Forwarded-For` 或不允许的来源/`Origin`。未过 `/api` 全局门时按既有中间件返回 401/403/503，不写路由审计；过门但不是本机 owner header 时由路由返回 403 `local_owner_required` 并写审计 `server.stop_rejected`。忙碌且未带 `confirm:true` 返回 409 `server_busy` 与活跃计数；排空期间经全局门返回 503 `server_draining`。通过后才能触发优雅停止，响应带 `pid` 与 `bootId`。
- 公网入口开启时，配对码附带 128 位一次性 secret（二维码的 `k`）；缺 secret 返回 `pair_secret_required`，secret 错误不消耗 6 位码的尝试次数。这样公网上的人无法靠猜十次把主人的码作废。
- **Electron-free CLI 不新增认证面或 socket**：`server/src/cli/*` 复用现有本地 server HTTP/API 与 `server_stop` 本机 owner 规则，只从 `<home>/token` 在内存读取令牌（不发往 argv、不写 stdout/stderr/日志/证据；`open` 仅打印 URL 与 token 文件路径，`logs` 输出替换令牌/Bearer/敏感 query/JSON 为 `[REDACTED]`）。`token`/`server.stop.json` 维持 0600。CLI `install`/`upgrade`（以及所有以目录/归档根为源的路径）把解压目录当不可信输入：要求根 `SHA256SUMS` 与生成规则一致（只列普通文件、不列根 `SHA256SUMS` 自身与符号链接），逐项校验相对路径（拒绝绝对路径、`..`/`.`/空段、`\`、`:`、NUL）与每个普通文件的 SHA-256，并拒绝经符号链接解析的条目、缺失/非普通文件、重复条目与未列出的普通文件；缺失/非法/不匹配统一返回 `archive_integrity_failed` 与稳定 reason（`sums_missing`、`sums_invalid`、`path_unsafe`、`symlink_escape`、`file_missing`、`file_unreadable`、`not_regular_file`、`checksum_mismatch`、`unlisted_file`、`duplicate_entry`、`unsupported_entry`），不改 active/链接/`server.json`，错误不含目录路径。桌面壳从 `Resources/stage` 调用 `ensureRuntime` 的内部路径不要求 `SHA256SUMS`。随包 portable Node 来自固定 `desktop/node-runtime.json` 版本与官方 SHA-256 校验，下载/解包防目录穿越（`HERMIT_NODE_BINARY` 仅本地调试/离线且需显式 `--allow-unverified-node`）。`install`/`upgrade` 探测运行中服务时把 `401/403`（`unauthorized`）视作运行中，无法确认身份或缺少 `runtimeBuildKey` 分别以 `server_running` + `identity_unverified`/`runtime_build_unknown` 拒绝，不覆盖 active/稳定链接。`service` 只注册当前用户级 launchd/systemd user/任务计划程序，不注册 root/系统级服务或新认证面；服务定义文件（macOS plist、systemd unit、临时任务 XML）原子写 0600 且错误路径清理，只含稳定入口/日志路径、归属与运行环境，不写 token、不读/回显 `<home>/token`；Windows 服务定义传递与 macOS/Linux 同一集合的服务环境变量到 `<home>/runtime/bin/hermit-service.ps1`（0600，UTF-8 带 BOM `EF BB BF` 落盘，薄同步 PowerShell 启动脚本，设置全部环境变量后前台执行 `node --import tsx <entry>` 并以 node 退出码退出，不 detach/后台化），任务 XML Action 指向 `powershell.exe -File <script>`；任务 XML 声明 `UTF-16` 且实际落盘为 UTF-16LE 带 BOM，临时 XML 默认放 `<home>/tmp` 并清理，仅 `schtasks` 缺失时回退 PowerShell 注册（`access_denied` 等错误不回退）。服务管理器拉起的 server 通过 `HERMIT_SERVICE_MANAGED=1` 忙守卫零文件副作用退出 0；`service install|uninstall|status --json` 顶层只给状态/kind/label/managedRunning/lastResult/pid/reason 与动作字段，不含绝对 home 或 token，日志事件同样脱敏。`HERMIT_SERVICE_LAUNCH_AGENTS_DIR` 仅供隔离验收覆盖 LaunchAgent 目录，不写入正式服务 plist。`cleanup` 只删除 `<home>/runtime/` 下经校验的相对条目：拒绝符号链接逃逸、不跟随链接删除目标、不触碰 `runtime/` 外内容；`runtime/.locks/gc.lock`/`ops.lock` 与升级锁为 0600 `wx` 且按进程身份回收，日志只记相对名/计数/原因/耗时，不含绝对 home 或 token。
- 设备列表分「在线 / 后台 / 最近在线」，来源按可信度分三级：Tailscale 对端名与系统 > 来源地址 > User-Agent 声称的平台与浏览器。
- **本机令牌跨进程同步**：监督模式下令牌文件仍由轮换方原子写（0600），Supervisor 与 API 各自异步从文件刷新内存里的有效令牌缓存，不在请求路径同步读盘，也不经内部通道传递令牌；Supervisor 在直答 health/stop 前与安全刷新前同步，API 在获得写权后重载，轮换同时清掉未用的 owner WS ticket。`HERMIT_TOKEN` 环境变量存在时恒优先于 token 文件，经接口轮换返回 `token_env_managed` 而拒绝改写文件。
- **内部密钥边界**：`runtime/ipc/<supervisorBootId>.key` 只在内存中保存并用于 HMAC 应答校验（常数时间比较），日志、审计、状态文件与诊断导出都不含该密钥；`run/` 与 `runtime/ipc/` 仅当前用户可访问，陈旧 socket 与密钥由 Supervisor 按进程身份清理。

## 4. Origin / Host

- 所有 `/api` 与 WebSocket（含本机）都要鉴权。HTTP 用 `Authorization: Bearer <token>`；浏览器无法给 WebSocket 设头，改为先用 Bearer 换一次性 ticket（`POST /api/ws-ticket`，60 秒、用后即焚），再带 `?ticket=` 升级。WebSocket 不再接受 `?token=`。ticket 只记录签发时的身份：花费时设备票会复核设备是否仍存在（撤销后立即失效），令牌轮换会清掉未用的 owner 票。
- 图片等 `<img>` 无法带头，服务端按附件 id 或文件 realpath/大小/mtime 生成 HMAC 签名 URL（密钥由令牌派生）。签名只对应那一个不可变附件或文件版本，轮换令牌时一并失效；请求仍过来源校验与（带 Origin 时的）Origin/Host 匹配。
- Origin/Host 走允许列表；公网域名 Origin 一律拒绝，防 DNS rebinding。
- Tailscale / serve 入口变化时允许列表自动刷新；被拒的浏览器 Origin 会触发一次即时刷新，已打开页面可以自愈。
- 反向代理必须保留 `Origin` 和 `Host`，并允许 WebSocket upgrade；额外域名用 `HERMIT_ALLOWED_ORIGINS` 显式加入。
- 桌面窗口由壳在 `APP_ORIGIN` 同源虚拟托管 App 自带 UI，`/api` 与 WS 透传到本地 server；不新增 server 的来源白名单，也不把 UI 文件暴露成可经网络访问的静态目录。
- 公网入口以 `tailscale serve status --json` 的 `AllowFunnel` 为准，`HERMIT_PUBLIC_ORIGINS` 可直接声明。状态是 fail-closed：模块初始为「公网开启」，只有一次成功的探测，或明确证明本机 daemon 未运行且 tailnet 接口已消失，才能关闭；探测超时、输出不可解析、无法确认 daemon 状态都保持开启。
- 公网入口不参与本机 HTTPS 自探针：本机探测无法证明公网可达，owner token 也不在公网 Host 上使用。

## 5. 终端

- 终端是**服务器端 shell**：命令以运行 server 进程的同一用户权限执行，等同于把机器控制权交给已授权客户端。
- 终端可开在任意已存在的目录（默认当前项目，未选项目时为主目录），输入大小受限。
- PTY 生命周期长于 WebSocket：关闭 tab 即终止该 tab 的 shell，关掉最后一个 tab 后面板收起。socket 断开（刷新/断线）有 30 秒重连宽限，宽限内可重新 attach 并重放 256KB 缓冲，超出则回收该 view 的全部终端；30 分钟无客户端访问后自动结束。
- `HERMIT_TERMINAL_DISABLED=1` 可以完全关闭终端。

## 6. 文件、Git 与 Claude 设置

- 文件/Git 接口只读：目录列表与 Git 的 cwd 必须属于已注册项目，路径 realpath 后必须仍在项目内；文本与 Markdown 预览上限 1MB，图片走签名只读 URL（上限 32MB），diff 上限 1MB。
- 图片预览的字节由 `/api/files/image` 直接返回，URL 按 realpath、文件大小与 mtime 签名：`<img>` 不必携带长期令牌，URL 也不能改成别的文件；签名在每次读取时重新校验，文件变了就失效。文件上限 32MB，超过时预览只返回占位，不以截断图冒充完整图片。响应头为 `Cache-Control: private, no-cache`（保留 ETag/Last-Modified、304 与 Range），同一 URL 重新请求时会重新校验：未变化走 304，文件覆盖或删除后旧签名在真实入口重新校验失败返回 401，页面重取元数据得到新 URL 或失败占位。会话正文里的本地图片在渲染时自动发起带令牌的 `/api/files/read`，与文件预览共用同一路径解析、受保护根和签名 URL，不新增未授权访问路径；没有图片上下文的 Markdown 面只显示占位、不发请求。
- 文件预览与打开接受项目内相对路径、`~/`（Windows 也接受 `~\`）和绝对路径（正文里的产物常在项目外），但 realpath 后必须存在，且不得落在受保护根内：系统目录（`/etc`、`/System`、`/Library`、`/usr` 及 Windows 的 `%SystemRoot%`、`Program Files`、`ProgramData` 等）、凭据目录与文件（`~/.ssh`、`~/.aws`、`~/.config/gh`、`~/.npmrc`、`~/.claude/.credentials.json` 等）、浏览器配置与钥匙串、Hermit 状态目录。Windows 的管理共享（`\\localhost\C$\…`）和设备命名空间按盘符归一化后再比对，无法归一化的设备路径直接拒绝。命中时返回 `path_forbidden`，预览与打开共用同一套判断。会话在 linked worktree 里时，项目内相对路径先在 worktree 解析，找不到再按同一相对路径在主 checkout 解析（被 ignore 的 `artifacts/` 只写进主 checkout）。仍找不到且引用带文件扩展名时，按路径后缀在项目内搜索（worktree 连主 checkout 一起搜，跳过 `.git`、`node_modules`、`.claude` 等目录，被 gitignore 的产物也算候选）；唯一命中才打开，多个同名返回 `file_ambiguous`，不替用户猜。回退结果同样经过受保护根判断。
- 正文里的文件引用可以交给系统默认应用打开（`POST /api/files/open`）：服务端只按主机平台调 `open` / `xdg-open` / `explorer.exe`，不经 shell、不读文件内容。可执行与安装类不会启动——应用 bundle、安装包、脚本宿主、带执行位的文件，以及该平台默认关联会执行脚本的扩展名（如 Windows 的 `.js`、macOS 的 `.py`）改为在文件管理器中定位。HTML / SVG 及其同类文档（`.mhtml`、`.svgz` 等）会由浏览器执行其中的脚本，因此第一次请求只返回 `needsConfirmation`，确认后带 `confirmed` 再调用才真正打开。打开动作发生在运行 server 的这台主机上，与其他文件接口一致。
- 会话菜单的定位动作（`POST /api/sessions/:id/reveal`）只接受会话 id：服务端自己把 id 解析为当前会话的 jsonl 路径，再按平台调 `open -R` / `explorer.exe /select,` / `xdg-open <父目录>`，不接受客户端路径、不读文件内容。该菜单项只在桌面壳渲染，浏览器与手机壳不显示。
- Claude 设置与扩展页会写 `~/.claude/settings.json`、`.claude/settings.json`、`.claude/settings.local.json`：写入前用 CLI 同一套 resolver 复校验，写坏时回滚；点路径写入拒绝 `__proto__` / `constructor` / `prototype`；符号链接写回真实路径。
- 应用不写 `~/.claude/projects`，唯一例外是用户主动触发的 Claude Code 原生重命名/删除。

## 7. 审计与日志

- 延迟升级与 GC 不新增权限面：`POST /api/server/stop` 仍只接受本机 owner header，`intent:'switch'` 只是白名单内的意图字段并写入 marker/审计/日志；`runtime/upgrade.json` 与 `runtime/upgrade.lock`、`runtime/.locks/gc.lock`/`ops.lock` 位于 `STATE_DIR/runtime/`（均 0600，状态文件原子写、锁 `wx` 独占创建并校验 owner 身份后可回收），`server.stop.json` 位于 `STATE_DIR/`（0600 原子写）；这些文件仅含进程身份、buildKey/buildId、相对 runtimeDir、锁定原因与时间，不含 token、消息正文或绝对路径。GC 仅从磁盘派生候选、只删 `runtime/` 内校验通过且不在保护集（upgrade 状态、稳定链接、活进程引用、宽限、复制中，以及 `server.json` 中运行实例的 `runtimeBuildKey` 映射到的真实 build 与其 node/deps）的条目；经 `runtime/current` 启动的进程按该记录保护旧 build，记录缺失/不可读/不一致或实例记录无法核验时保护全部 build 并跳过 deps/node、记 `unverified_present`/`runtime_instance_unverified`，删除前持 `gc.lock` 重验（包括重新读取实例记录与进程快照），失败记 deferred；`cleanup --dry-run` 不改盘，运行日志只记相对名与计数。升级与停止相关日志（desktop/server 事件、审计）只记稳定原因码、构建标识、pid 与活跃计数，不记 token、正文、完整命令或环境变量；回滚失败错误框只展示稳定原因文案与日志路径，不回显原始错误消息。

- 安全事件追加写入 `<STATE_DIR>/audit.log`（0600）：令牌轮换、设备配对/改名/撤销、配对失败、被拒绝的来源、远程连接建立与断开、显式停止服务（`server.stop_requested` / `server.stop_rejected`，记 actor、活跃计数、来源地址与原因，不含 token 或正文）。监督模式下 Supervisor 是 `audit.log` 唯一写者：API 把审计事件经认证内部通道的 `audit.record` 交给 Supervisor 落盘（event 名 `[A-Za-z0-9_.:-]{1,80}`、detail 为 JSON 对象且 ≤64 KiB，不记消息正文与凭据；trial 与当前不持写权的 API 被拒），API 侧使用有界队列（2048 行/2 MiB，单请求超时 2 秒，队满或失败丢行，失联即丢弃），排空前先等已入队行确认；现有 `audit.log` 轮转与去重规则不变。
- 监督模式下结构化日志同样按进程单写者：Supervisor 只写 `logs/supervisor-<bootId>.jsonl`，每个 API 子进程只写自己的 `logs/api-<bootId>.jsonl`，legacy 只写 `logs/server.jsonl`；日志与诊断导出沿用同一套脱敏（令牌、`Authorization`、签名与 IPC 密钥替换为 `[redacted]`），不记录消息正文或内容负载。
- 写满 2MB 后转存为 `audit.log.1`，只保留一代。
- 未鉴权的配对失败按来源每分钟最多记一条，避免刷爆日志。
- 日志不打印 token。CLI 另写 `cli_command`（仅 `command`/`ok`/可选 `reason`/`buildKey`/`pid`，不含参数、位置参数、令牌、home 绝对路径或消息正文）、`cli_install`/`cli_start`/`cli_stop`/`cli_upgrade`（含失败/拒绝的稳定原因、构建标识、pid 与活跃计数，不含令牌/正文/绝对路径）及 `cli_error`（仅类别）；`logs`/`--help`/用法错误不写 `cli_command`。

## 8. 客户端

- 页面响应带 CSP：`script-src 'self'` 加 shell 内联主题脚本的 sha256，`object-src 'none'`、`frame-ancestors 'none'`；样式允许内联（主题变量与组件尺寸是 style 属性）。浏览器页面与桌面窗口共用同一套哈希/策略计算（`@hermit/web-shell`）；桌面窗口加载本地 UI 时同样带 CSP、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与 `X-Frame-Options: DENY`。
- 桌面窗口的本地 UI 只处理同源 GET/HEAD 的静态资源；路径解码一次后拒绝 `..`、`.`、反斜杠、NUL 与非法编码，解析后校验 realpath 仍在 UI 目录内（越界 symlink 拒绝），`/assets/*` 缺失不回退 index。打包版固定读 `Resources/ui`，忽略 `HERMIT_DESKTOP_UI_DIR` 与 `HERMIT_DESKTOP_URL`；preload 接口与令牌传递不变。新 preload 仅在窗口由本地 UI 托管时通过启动参数注入可选 `serverOrigin`（规范化 `APP_ORIGIN`，不落盘）；Vite dev 与旧壳不注入，页面回退 `location.origin` 并继续走 Vite 代理。Web 的相对 URL、图片/导出/worker 与 WS 只经 `serverBase` 解析，不新增 server 来源白名单或 CORS 放行。
- 桌面窗口的令牌由 preload 从主进程读取，不写 localStorage、不进窗口 URL；令牌轮换后主进程重读令牌文件，页面自动恢复。普通浏览器仍用 localStorage，配对链接 `/?token=` 是一次性交接，页面加载后立即从地址栏移除。
- 发行包打 asar，并开启 Electron fuses：关闭 `--inspect`、`NODE_OPTIONS`、`file://` 额外权限，开启 cookie 加密、asar 完整性校验、只从 asar 加载。`RunAsNode` 必须保留：旧 Electron-only runtime 由桌面壳以 `ELECTRON_RUN_AS_NODE=1` + `process.execPath` 启动；portable node runtime 直接使用随包固定 Node 二进制，不依赖该 fuse。
- 移动壳的桥校验 origin、token 与 trusted page；凭据存 iOS Keychain / Android Keystore。Android 导出的启动 Activity 不接受外部传入的 URL，只认本应用连接页的布尔重载信号，避免 `javascript:` 等地址进入可信页面。启动时先归一旧 profile 并把令牌键搬到规范 origin；无法归一的 profile 保留原样，由冷启动转回连接页。

## 9. 明确不防

- 有效钥匙的持有者执行命令。那是功能本身。
- 本机磁盘被读。`token` 与 `devices.json` 都是 0600，读到即失守。
- 浏览器 localStorage 被 XSS 读走；桌面壳不再把令牌放进去，但浏览器仍然是。
- 本机其他进程可以读到 `token` 文件；桌面壳用 preload 只是让页面不落盘，不改变同用户进程的读取能力。
- 公网客户端若能让代理改写成 `Host: 127.0.0.1` 且不追加 `X-Forwarded-For`，可能被当成「本机」；利用它仍需要本机令牌，配对还受 secret 保护。本机的任何进程本来就能读令牌，因此「回环 + 公网 Host」的信任不扩大边界。
- 公网入口的可用性依赖 Tailscale Funnel；Hermit 不代配、不做 DDoS 防护，Funnel 侧的限制以 Tailscale 为准。
