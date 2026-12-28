# 桌面应用与远程访问

macOS 桌面壳、远程入口、手机 Web 适配和后台任务面板的实现细节。iOS/Android 原生壳（扫码、令牌、系统栏）见 [MOBILE-APP.md](MOBILE-APP.md)。整体模块与数据流见 [ARCHITECTURE.md](ARCHITECTURE.md)，安全边界见 [SECURITY.md](SECURITY.md)。

## 进程生命周期

一个 `STATE_DIR` 只属于一个 server；启动顺序、单实例拒绝与崩溃清扫见 [ARCHITECTURE.md](ARCHITECTURE.md#2-进程模型)。

- **进程登记**：server 启动的每个 Claude run 和终端都写入 `~/.hermit-ai/processes.json`（pid、pgid、启动时间、命令行）。进程组回收前会用启动时间核对身份，避免 pid 复用后误杀无关进程；关机时还会对启动瞬间的进程树快照做一次兜底。
- **排空**：收到 SIGTERM/SIGINT（或 `POST /api/server/stop` 经本机 owner header 触发）后立即停止接受新工作（`/api` 除 `/health` 外返回 503，WebSocket upgrade 返回 503），给 run 最多 5s 收尾、终端关闭，再回收进程组；6.5s 是最后期限，保证不会带着子进程退出。`/api/health` 在排空期间仍可读，并带 `X-Hermit-Shutting-Down: 1`，桌面壳据此等待而不是当成陌生进程。
- **桌面壳附着与停止**：`LocalServer` 启动时先核对 `instance.lock`/`server.json` 的进程身份并探测端口：健康的 Hermit 直接附着（不复制 runtime），陈旧文件清理，foreign/unauthorized 不碰，启动宽限内只等待、超宽限才按身份核对 SIGTERM→复核→SIGKILL；附着后每 10s 核对身份并先读 `server.stop.json`，见匹配标记进入 `stopped` 而不重启，身份不匹配/不可核对时保守告警不杀。显式 `stop({confirm})` 优先调用 `server_stop` API（409 busy 交回调用方确认、503 draining 等待 pid 退出），无该能力的旧 server 走信号回退前写 `server.stop.json`（`reason:'SIGTERM'`），失败清理；`detach()` 只解除壳侧监听/等待，不杀 server、不写标记，供退出/更新流程使用。
- **防休眠**：桌面壳以 `HERMIT_KEEP_AWAKE=1` 启动 server，macOS 下用 `caffeinate -i -s -w <pid>` 阻止空闲/系统睡眠，随 server 退出自动释放。

## 远程入口

- server 提供 `GET /api/remote`：本机 owner、端口、Tailscale 状态、HTTPS/HTTP 入口与首选方式。HTTPS 入口通过带 token 的自探针验证，并核对 `/api/health` 的 `pid` 确实是本进程，避免 serve 指向另一台 Hermit。
- 远程连接页是一条状态线（可达 / 仅 HTTP / 不可达 + 单一修复动作）、一份已配对设备列表和网络详情：宽屏时详情常驻右栏，窄屏放在列表下方并始终展开；重新检测在详情标题旁。配对在弹窗里完成；检测到新设备后弹窗以动效关闭并定位到新设备行。`GET /api/remote?refresh=1` 跳过一分钟探测缓存，供「重新检测」和阻塞状态的轮询使用。
- 没有 HTTPS 时回退到 `http://<tailscale-ip>:8787` 或局域网 IPv4（优先真实私网段，跳过 198.18/15 之类的 VPN 网卡）。
- 主连接恢复：页面从锁屏/后台回到前台、网络恢复、bfcache 恢复或收到桌面壳唤醒时，每次立即发一次探活 `ping{t}`（同一 pending probe 内重复事件合并）；只有匹配本次 `t` 的 `pong` 才确认存活，服务端 `ping` 或任意入站帧只刷新被动活跃；2.5s 无匹配 `pong` 或 socket 已关闭就替换 socket，没有 socket 时立即单飞重连。心跳 25s 一次、探测 deadline 10s；重连退避 800ms–5s 带随机抖动，稳定在线 10s 后才清零重试计数；ticket/建连/`hello` 各有 8s/10s/10s deadline。重连的 `hello` 恢复运行快照并触发会话列表刷新。可恢复断线先进入 `recovering` 5s 宽限：宽限内重连成功不显示状态条也不弹断连提示，超时才转 `reconnecting` 并显示状态条；宽限内用户操作仍不发送，给出「连接正在恢复」提示并保留输入。终端连接是独立的单例，不在这条路径里。

## 桌面壳

- Electron 薄壳，窗口只是浏览器；原生侧负责窗口、托盘、外链、开机自启和退出握手。
- 无原生标题栏（macOS `titleBarStyle: hiddenInset`）：窗口顶部是一条 44px 的 `.app-titlebar`，横跨 rail、卡片和右栏 tab bar，本身就是拖拽区；其中的按钮、输入框和标题（双击重命名）标为 `no-drag`。红绿灯由系统画在它左上角（`trafficLightPosition: { x: 16, y: 14 }`，在 44px 里垂直居中），标题栏用 80px 左内边距让出这一带；Windows 用 `titleBarOverlay`（高度 44）画右侧原生按钮，`.desktop-win` 按 `env(titlebar-area-width)` 反推右侧留白。品牌字标在主侧栏头部，rail 只放图标，所以桌面版不再需要单独的品牌行。
- 设置页也在卡片里渲染（左侧是固定展开的设置导航，没有会话侧栏），标题栏照旧跨整宽；令牌页和空项目页没有 shell，各自渲染一条 48px 的 `.desktop-drag-strip`，页面内容相应下移，所以顶部整条都能拖窗口。
- 两套身份：dev 壳的 Electron userData 是 `Hermit Dev`，正式包是 `Hermit`，单实例锁随之分开，所以 `pnpm desktop:dev` 可以和安装好的 Hermit.app 同时运行。dev 壳会读取 `~/.hermit-ai-dev/token`，探测失败时回退到 `~/.hermit-ai/token`（Vite 代理可能指向 8787 的 server），首次打开无需粘贴令牌。dev 壳不注册开机自启。
- 退出语义：关窗口只是隐藏到托盘；Cmd+Q / 托盘退出才结束进程。打包版退出、应用内更新或收到 SIGTERM 只退壳并 `detach('quit'|'update')`，不弹忙确认、不停止 server，运行中的会话/任务继续，下次启动或新安装的 App 直接附着到同一 server。dev 壳的 server 归 `pnpm dev` 管，壳通过 Vite 代理每 2 秒缓存一次 `/api/health`，退出时用这份缓存同步弹同一个确认框（默认取消）；`pnpm dev` 的 supervisor 把桌面端退出当作「退出整个 dev 环境」，停掉 server 与 web；启动失败或单实例锁（退出码 2）不会误停。dev 下跳过 supervisor 的 drain——桌面端已经做过退出决定。supervisor 在状态目录下的 `supervisor.json` 记录自己的 pid 和拉起的进程组（含启动时间，防止 pid 复用误杀），`pnpm dev --takeover` 据此接管上一套环境（含 supervisor 已被杀后残留的 Vite）。
- 关闭窗口不退出：继续在托盘运行，手机访问不受影响；托盘菜单提供显示窗口、新建窗口、新会话、键盘快捷键、在浏览器打开、远程连接、开机自启、重启服务、停止本地服务…（仅正式包，dev 不显示）、退出。点「停止本地服务…」会先调用显式停止 API（无 `confirm`）；有活跃会话/任务/终端时返回 busy 并弹确认，列出各自数量，确认后带 `confirm:true` 停止；正在停止时该位置显示禁用的「正在停止本地服务…」；已停止时托盘显示「启动服务」而不是重启/停止。停止成功、停止状态被其他壳或 API 触发（发现匹配的 `server.stop.json`）时，壳进入停止态并弹「启动服务 / 退出」对话框；`second-instance`/`activate` 只唤起窗口不自动拉起，只有用户点「启动服务」、托盘「启动服务」或重启 App（清理陈旧停止标记后）才再次启动。停止失败按稳定原因（busy/身份不可核对/令牌不匹配/超时/信号失败）给出文案与日志路径，不把失败当成已停止。
- 启动失败与恢复：启动失败、卡死回收或启动被取消时，主进程按恢复入口提示错误与日志位置并允许重试；显式停止后的恢复不自动重启，只在用户操作后启动。
- **多窗口**：文件菜单、托盘和 `⌘⇧N` 新建窗口；会话右键菜单或标题栏会话操作菜单的「在新窗口打开」把该会话复制到新窗口。第一个窗口是 primary：关闭只隐藏到托盘，托盘「显示窗口」或 macOS `activate` 复用它；其余窗口关闭即销毁。primary 的尺寸与位置存在 `userData/window.json`，启动时按所在显示器 workArea 夹取；新窗口继承来源窗口尺寸并按 28px 级联，同样夹在来源显示器内。
- **窗口本地 vs 共享**：当前会话、侧栏/右栏/终端是否打开、右栏标签、滚动位置属于窗口（`sessionStorage`）；Dock 角标、草稿、新窗口应继承的默认值属于应用（`localStorage`）。**未读/已读不属于任何窗口**：它存在服务端 `app-state`，所有窗口与设备共用，打开即清除。同一个键名同时承载「窗口 live 值」（`sessionStorage`）与「共享默认值」（`localStorage`），旧数据无需迁移；只有本窗口真正改过的字段才写回默认值，避免新窗口把整份初始状态覆盖回去。共享默认值只在窗口启动时读取一次：已经打开的窗口不会因为另一个窗口改了默认值而跟着变，视图状态本来就不做多端同步。
- **设备级偏好**：语言、外观、显示偏好（工作步骤展示、会话列表运行时图标等）、通知、数字键目标存在设备 store（`web/src/prefs/store.ts`，键 `hermit.prefs.v1`），同一台机器的多个窗口通过 `storage` + `BroadcastChannel` 即时同步，但不跨设备；窗口几何和面板状态仍按上面的窗口规则，不进入设备 store。
- **presence**：每个窗口每 15s 在 `localStorage` 发布 `{sessionId, view, visible, focused, at}`，45s 后过期。隐藏窗口不会把另一个窗口正在读的会话标成未读，后台标签页也不会在另一个标签页处于前台时弹系统通知。聊天 socket 另外通过 `client_state` 上报 `{visible, focused?, sessionId, viewingOnly, capabilities}`：`visible` 控制订阅，`focused` 只控制未读/覆盖判定（需协商 `view_subscription`）；协商后可见失焦仍上报当前 `sessionId` 并带 `focused:false`，切走（隐藏或 `pagehide`）上报 `sessionId:null`；未协商的旧服务端/旧行为下失焦或切走时上报 `sessionId:null`，不发送 `focused`。服务端隐藏的 `view_subscription` 连接跳过高频全局帧，回可见由客户端一次列表 catch-up、tail 重确认与 `run_snapshot` 补齐。旧客户端不带 `sessionId`，服务端会把它当作不在看；旧版客户端也没有已读接口，升级后它看不到新圆点，也不会上报查看状态。
- **原生桥**：`preload.js` 通过 `contextBridge` 只暴露 `hermitDesktop`（`notify`、`openNotificationSettings`、`openWindow`、`reportSession`、`ready`、`setBadge`、`setBackgroundBusy`、`setConnectionKeepalive`、`onKeepaliveTick`、`onResume`、`update`、`whatsNew`、`isPrimaryWindow`、`onOpenSession`、`onCommand`、`pathForFile`、`openLogDirectory`，以及可选的 `appVersion`：preload 通过同步 IPC 读主进程 `app.getVersion()`，旧壳或读取失败时省略；页面只把它随 WS 换票描述上报，不做鉴权），页面其余部分仍是普通 Web 代码；浏览器打开时这些能力自动缺席，功能回退到 Web Notification / `navigator.setAppBadge` / 新标签页。`pathForFile` 只把 Chromium 已经拿到的拖入文件路径交给页面，用于写 `@` 引用；桌面壳本身仍然不读文件。`openLogDirectory()` 走 IPC `hermit:open-log-dir`，由主进程 `shell.openPath(LOG_DIR)` 打开 `~/.hermit-ai/logs`，不接收渲染层传入的路径；主进程或打开失败返回 `false`、不抛异常，旧壳没有该方法时页面隐藏入口。`setBackgroundBusy(true)` 只在有 Hermit 回合正在生成时调用：主进程据此关掉该窗口的后台节流，避免隐藏窗口的流式事件在回到前台时挤成一次爆发；回合结束或页面卸载时恢复默认节流。`setConnectionKeepalive(true)` 与生成状态独立，由聊天连接层在窗口挂载时声明、卸载/重载时撤销；主进程只向已声明且存活的窗口每 10s 发一次带墙钟的 `hermit:keepalive-tick`，渲染层用它检查探测 deadline、attempt deadline、到期退避与心跳，隐藏窗口定时器冻结时仍能推进重连。主进程在 `powerMonitor` 的 `resume`/`unlock-screen` 与窗口 show/restore/focus 时发 `hermit:desktop-resume`，渲染层归一为 `hermit:resume`；桥方法全部可选，旧壳缺失时静默降级为 DOM 事件、渲染定时器与服务端隐藏宽限，旧 Web 不订阅时不产生额外状态。
- **应用更新**：`hermitDesktop.update` 只提供状态快照、检查、下载、安装和状态订阅；feed 地址、下载、校验与退出交接全在主进程，renderer 不能指定 URL 或版本。`hermitDesktop.whatsNew` 只读取当前版本区间的更新内容并推进已读基线，且只接受主窗口调用。rail 在「远程连接」上方显示更新入口，设置 → 关于有同一状态的文案与按钮。状态机、feed 与发版见 [DESKTOP-UPDATE.md](DESKTOP-UPDATE.md)。
- **菜单命令投递**：`loadURL` 完成不等于 renderer 已注册 `onCommand`，所以每个窗口要先发 `hermit:renderer-ready`；在此之前到达的命令按窗口排队，重载/崩溃会清掉旧的 ready 标记。服务启动期间点击的菜单命令也会排队，primary 建好后补发，不会静默丢失。
- **渲染进程崩溃**：`render-process-gone` 先清掉该窗口的 ready 标记，再按最后 URL 换新 token 重载；同一窗口 60 秒内最多自动重载 2 次，之后弹原生对话框（主窗口只有「重新加载」，因为它关闭只是隐藏；其他窗口另有「关闭窗口」）。`clean-exit` 不重载。页面 `unresponsive` 时弹「继续等待 / 重新加载」，选择重新加载会先 `forcefullyCrashRenderer()`，再走同一条崩溃恢复路径。崩溃与无响应事件写 `~/.hermit-ai/logs/desktop.log`（JSON lines，`ts`/`level`/`msg`/`bindings`/`data`，`bindings:{module:'desktop', windowId}`，事件名 `renderer_gone`/`renderer_unresponsive` 等 snake_case；URL 去掉 token；10 MiB × 3 轮转 + 14 天清理，级别由启动时的 `HERMIT_LOG_LEVEL` 的 `desktop` 模块决定、默认 info）；旧纯文本文件在升级后首次单实例启动时改名为 `desktop.log.legacy`，无锁第二实例不迁移也不写日志；macOS 自己的崩溃报告仍在 DiagnosticReports。壳层每分钟采样各窗口渲染进程的工作集与 JS 堆，各窗口并行，读取堆最多等 5 秒（无响应窗口本轮跳过，挂起调用不累积）；只有工作集超过 1.5 GiB 才写 `renderer_memory` 行（同一窗口 10 分钟冷却），崩溃行带最近一次样本；采样只记录，不重载也不结束窗口。`HERMIT_HEAP_SNAPSHOT=1` 时窗口首次超阈值会写堆快照并记 `renderer_heap_snapshot`。
- **原生通知**：main 进程用 Electron `Notification` 发完成/待处理/失败提醒，点击后聚焦窗口并 `hermit:open-session` 跳到对应会话；窗口不在前台时 macOS 弹 Dock、Windows/Linux 闪烁任务栏。renderer 不再自行决定是否打扰：它把事件（稳定 key、kind、标题、正文、是否允许声音/系统）交给 main，main 按 key 原子去重，再按全局焦点和聚焦窗口的会话裁决声音与系统通知；同一会话的通知用稳定的 `id`/`groupId` 替换旧条，不堆叠。没有窗口聚焦时按会话匹配目标窗口。通知正文由 main 侧截断校验，不信任 renderer 的 IPC 形状。Dock 角标由 `hermit:set-badge` 更新，`appId`（`dev.hermitai.hermit`）与 `app.setAppUserModelId` 一致，Windows toast 才能归属到应用。
- **未读与角标**：会话在你不在其中时结束，或外部 CLI / Claude Desktop 的一轮真正结束，服务端在该会话的 `app-state` 写 `unreadAt`；侧栏在该行的运行指示位显示未读圆点（与待处理数、外部等待黄点共用一个状态槽）。隐藏的行不会失去提示：项目收起时圆点画在项目行，展开后只显示 5 条时画在「显示全部」行，置顶 / 项目 / 分区 / 最近活动的分组收起时画在分组标题；聚合按 `waiting` > `unread` 取最高，运行中与排队中不参与（收起项目仍用文件夹橙色呼吸），已可见的行不在祖先行上重复亮。外部 CLI 阻塞在输入/权限提示时显示黄点并计入角标，`dialog open` 只显示状态。右键菜单可手动标记未读/已读。角标数是「待处理会话 ∪ 外部等待会话 ∪ 未读会话」的去重数量，不是请求条数——任一窗口或设备打开该会话即清零。外部等待的清除只针对这一次提示（`waitingAck` 记住 episode）；CLI 状态变化后再次阻塞会重新计入，会话内的「等待你处理」不受影响。外部写入的「已读」只代表 Hermit 客户端读过；用户在终端里是否已经看过，Hermit 无法感知。桌面端写 macOS Dock（`setBadgeCount` + `dock.setBadge`，后者不依赖通知权限，权限被拒也能显示）与 Linux 启动器；**Windows 没有数字角标**（Electron 的 `setBadgeCount` 只有 `linux,darwin` 两个平台），那里靠任务栏闪烁加托盘 tooltip 的计数，浏览器回退 `navigator.setAppBadge`。
- **菜单**：文件菜单提供「新建窗口」「新会话」「设置…」，帮助菜单提供「键盘快捷键」。菜单项故意不带 accelerator：按键统一由 renderer 的快捷键注册表分发（支持用户改绑），菜单 accelerator 会在部分平台上再触发一次。`⌘/` 速查表是快捷键的发现入口。
- 退出与标记：`second-instance` 会唤起已有窗口。壳与服务端各在 `~/.hermit-ai/logs/` 留本轮标记（`desktop-run.json`/`last-run.json`）：正常退出写 `desktop_stopped`（壳，`reason` 为 `quit`/`update`/`stop-service`/`SIGTERM`）/`server_stopped`（服务端）后删除，崩溃、强杀或主进程 `uncaughtException` 写回 `exitReason` 后保留标记，下次启动写 `boot_unclean`/`desktop_previous_exit`。`before-quit`（`server.external` 同步确认与打包版同步返回）或 SIGTERM 都只写一次 `desktop_stopped` 并删标记；退出/更新/显式停止成功后不再等待 server 排空（`detach()` 只解除壳侧等待），停止的排空与 `server_stopped` 由 server 自己或旧版信号回退完成。`server.start()` 失败退出前删除本轮标记（不写 `desktop_stopped`，下次启动不误报），主进程 `uncaughtException` 写回标记后显式退出；没拿到单实例锁的第二实例不迁移旧日志、不读写标记也不写任何日志。shell 与服务端用同一命令行规则识别 Hermit（含 `pnpm start/dev` 的相对入口 `tsx src/index.ts`）；server 启动、桌面壳接管/恢复到 `server.json` 记录的实例、停止与安装脚本都按记录里的 `processStart`（旧格式回退 `startedAt` ±10s 容差 + Hermit 命令行）核对活进程的 `ps -o lstart=`，身份不匹配才按陈旧声明清理，`ps` 无法判断时保守视为存活、不杀不清，身份匹配的存活锁留给 server 按身份判定，pid 复用留下的陈旧文件不阻止启动也不误杀其他存活 Hermit。安装脚本对目标 App 壳只按命令行与路径匹配，不批量按进程名杀。
- 打包后的应用使用 launchd 的 PATH，壳会询问一次登录 shell 拿到完整 PATH（Homebrew/nvm 等）。
- 构建：`pnpm dev`（server + Vite + 开发壳窗口）、`pnpm desktop:dev`（只开开发壳窗口，连已在跑的 Vite）、`pnpm desktop:stage`（把 server 与 `web/dist` 打进可移植 stage；server 自带的 `web/dist` 服务浏览器与手机，桌面窗口的 UI 另由 `Resources/ui` 提供）、`pnpm desktop:dist`（按本机架构打包，构建后校验 `Resources/ui` 与 stage 的 `web/dist` 存在）、`pnpm desktop:dist:arm64` / `pnpm desktop:dist:x64`（指定架构，可在 Apple Silicon 上构建 Intel 包）、`pnpm desktop:dist:all`（两个架构并行，web 与 Electron main 只构建一次；每个架构用独立的 `stage-<arch>` 与 `dist-<arch>`，成功后中间目录自动清理）、`pnpm desktop:dist:fast` / `:arm64:fast` / `:x64:fast` / `:all:fast`（本地验证：不公证、不打 dmg，只出 `Hermit.app`；all 模式把每个架构的 app 放进 `dist/mac-<arch>`）。产物是 electron-builder `dir` 目标，用 Keychain 里的 Developer ID 证书签名（hardened runtime + `build/entitlements.mac.plist`），公证 app 后封装成 `Hermit-<version>-<arch>.dmg`，再签名并公证 dmg。公证凭据优先读 `NOTARY_KEYCHAIN_PROFILE`（notarytool 钥匙串 profile），也支持 Apple ID 或 API Key，配置见 [OPERATIONS.md](OPERATIONS.md) §3；缺证书时退回 ad-hoc，缺凭据时跳过公证（`--no-notarize` 可强制跳过）。
- 日志：`~/.hermit-ai/logs/server.log`；桌面壳的启动里程碑、崩溃/无响应与内存采样在 `~/.hermit-ai/logs/desktop.log`（JSON lines，旧纯文本迁移为 `desktop.log.legacy`）；渲染层事件由 `web/` 上报到 `logs/client.jsonl`；窗口尺寸存在 Electron `userData/window.json`。
- **本地 UI 来源**：打包版窗口加载 App 自带的 `Resources/ui`（打包时由 `web/dist` 复制而来），由主进程用 `session.defaultSession.protocol.handle('http')` 在 `APP_ORIGIN` 同源托管：本地 GET/HEAD 走 UI 目录，`/api`、`/ws`、`/ws/term` 与非 GET/HEAD 经 `net.fetch(..., { bypassCustomProtocolHandlers: true })` 透传给本地 server；WebSocket 升级不经过该 handler。窗口始终打开 `APP_ORIGIN`，页面与 API 同源；server 自带的 `web/dist`（位于 `Resources/stage/web` 与状态目录 runtime 副本）只服务浏览器（托盘「在浏览器打开」）和手机。打包版始终使用 `Resources/ui`，忽略 `HERMIT_DESKTOP_URL` 与 `HERMIT_DESKTOP_UI_DIR`；启动前检查 UI 目录、`index.html` 与 `assets/`，缺失或损坏时写 `ui_bundle_missing`/`ui_bundle_invalid`（error）并弹三语原生错误提示后退出 1，不创建窗口。
- **Vite dev 与本地 UI 模式**：只有未打包且设置了 `HERMIT_DESKTOP_URL` 时才走 Vite dev（`pnpm dev` / `pnpm desktop:dev`），此时不注册 `http` handler，窗口加载 Vite 地址；未打包且未设 `HERMIT_DESKTOP_URL` 时走本地 UI 模式，目录取 `HERMIT_DESKTOP_UI_DIR`（验收用），否则为仓库 `web/dist`，不注入 dev 标记与 dev CSP。两种模式的骨架页、隐藏加载、启动门禁与 preload 接口一致。preload 仅在本地 UI 模式（`servingMode === 'local'`）收到规范化后的 `--hermit-server-origin=<APP_ORIGIN>` 并暴露可选 `window.hermitDesktop.serverOrigin`；Vite dev 不传该参数，Web 回退 `location.origin` 继续走 Vite proxy，旧壳没有该字段同样回退。
- **与旧版本互通**：桌面窗口始终用 App 自带 UI，`/api/meta.capabilities` 缺失（旧 server）按基线 `[]` 处理，基线流程不依赖新能力；旧 App（无本地 UI）连新 server 时窗口由新 server 自带的 `web/dist` 提供（新界面），旧 preload 无 `serverOrigin` 走 `location.origin` 回退，旧请求/WS 字段仍被新 server 接受。完整组合矩阵见 [ARCHITECTURE.md §8](ARCHITECTURE.md#8-客户端)。
- **隔离验收启动**（不碰正式 `~/.hermit-ai`）：用独立 `HERMIT_DESKTOP_HOME`、`HERMIT_DESKTOP_PORT`、`HERMIT_DESKTOP_USER_DATA`，并在 `userData/login-item-setup` 写 `1` 跳过登录项；`HERMIT_DESKTOP_STAGE_DIR` 指向 stage 的 `server/` 目录（可指向一份不含 `web/` 的 stage 副本，验证窗口仍从 `Resources/ui` 加载）。开发壳可运行 `pnpm perf:desktop-run --mode nightly --duration-ms 6000 --home <临时状态目录> --out <报告路径>`，它会自动隔离 home、端口与 userData；打包版可直接以同样环境变量启动 `desktop/dist/mac-arm64/Hermit.app/Contents/MacOS/Hermit`。

## 手机壳

- 触屏窄屏（≤860px 且 `pointer: coarse`）走 `MobileShell`（`web/src/components/mobile/MobileShell.tsx`），不套桌面 rail/标题栏/卡片。底部四个目的地：会话、扩展、用量、设置。
- 会话操作在手机上用底部动作面板：长按会话行或详情页右上角的菜单按钮打开同一个 `.session-sheet`。动作列表与桌面右键菜单共用 `SessionMenu` 的 `sheet` 变体；手机端隐藏「在新窗口打开」和导出菜单，面板用单一背景和发丝分隔，不再套卡片。项目行同样长按打开项目面板，手机端不提供文件管理器动作；面板外壳由 `components/ui/Sheet.tsx` 提供，会话与项目菜单共用下拉关闭、滚动测量和长按后的点击抑制，不再各写一套。
- **文件管理器动作只在桌面壳出现**：项目菜单的打开动作与会话菜单的定位动作都作用于运行 server 的那台主机，浏览器（本机或远程）和手机壳没有理由保证用户看得到那台机器的文件管理器，因此一律不显示。桌面壳按 `hermitDesktop.platform` 选词：macOS 显示「在 Finder 中打开 / 在 Finder 中显示」，Windows 显示「在文件资源管理器中打开 / 在文件资源管理器中显示」，其他平台回退为「在文件管理器中打开 / 在文件管理器中显示」。会话动作调用 `POST /api/sessions/:id/reveal`，由服务端把会话 id 解析为 jsonl 文件后定位，客户端不传路径。
- 会话列表是根页：44px 三栏导航条（左指南针 / 居中标题 / 搜索、加号）、两行式扁平会话行、发丝分隔线；左侧指南针切换到最近活动视图：不显示置顶 / 项目，按正在运行、今天、昨天、最近 7 天分组，超过 7 天不列出，该模式下加号只保留「新会话」；列表行不渲染行尾按钮，操作只由长按触发。每行第一行是标题和时刻，右侧时刻列始终完整显示：当天 `08:12`、昨天 `昨天 08:12`、同年更早 `11月9日`、跨年 `2024年11月9日`，多余宽度归标题并在末尾省略；第二行左侧在 Hermit 发起的会话运行中显示当前执行步骤（与对话内工具行同一口径：Bash 用模型写的描述，其余为「读取 X / 搜索 Y」等），上一步已结束、模型还没开始回下一条消息时显示「等待模型响应」，暂停且有运行中任务时显示「等待后台任务」，任务已结束、等待 CLI 的唤醒回合时显示「继续处理中」，被权限或提问阻塞时显示「等待你处理」；服务端为 live run 派生轻量活动并随列表、增量与详情摘要下发，全局 `session_activity` 帧按会话约 1.2 秒节流去重、终态立即推送；列表第二行以服务端下发的步骤为准（隐藏页、手机列表或其他收不到 run item 流的窗口也能显示当前步骤），本地仅在发送中或旧服务端无活动时回退本地派生，不接收无关会话的全量 item 流。结束后或外部 CLI 会话回退为最近一条消息的纯文本预览（浅色、单行省略），预览由服务端随 `SessionSummary.preview` 下发，取当前分支最新的用户/助手文本并去掉 Markdown 标记。右侧沿用桌面状态槽显示运行中、未读、待处理和外部等待。所有发丝线（对话条目、项目文件夹行）都从文字左边界开始，「显示全部」行不画底边；列表首尾也不加渐变遮罩。加号打开锚定的深色菜单，收纳「新会话」「添加项目」，以及排序方式（手动 / 最近更新）和「新建分区」；宽度按 208px 固定，箭头对齐加号。没有字母头像，也没有列表卡片。
- 双击导航条空白处回到该页滚动顶部（同系统状态栏手势）；按钮、输入框不参与，标题本身算空白区。每页唯一的滚动容器用 `data-mobile-scroll` 标出，标题栏在自身页面范围里找它。
- 列表没有持久选中态：从对话返回会话列表后，原会话不会保留高亮背景或左侧强调条，列表始终是纯导航页。未发送草稿的铅笔在列表页始终显示，包括刚从对话返回的那个会话；只有 composer 真正出现在屏幕上时才隐藏，避免同一个草稿随活动会话切换忽隐忽现。
- 「置顶」、各分区和各项目是同一层级，不再有「项目」分组标题；分区与「置顶」、项目按同一左边界排列，文件夹图标不再额外缩进。项目仍是手风琴：只展开当前项目，进入另一个项目的会话时切换过去；手动收起后保持收起，运行中的会话刷新列表也不会重新展开。手风琴的选择写独立的设备默认值（只记一个展开项目），与桌面的多项目集合分开，重启后保持；置顶与分区的折叠状态和桌面共用设备默认值（本窗口 live 值在 sessionStorage），同样跨重启保持。空分区也保留标题入口。手机上禁用 HTML5 拖拽排序（与长按冲突），项目、置顶会话和分区会话改为在各自的动作面板里「上移 / 下移」；分区自身的重命名、上移、下移和移除在分区标题的「…」菜单里。
- 根页、设置内页和草稿页的标题在中间栏绝对居中（左右栏等宽）；会话详情页保留左侧返回、标题和右侧动作的布局。进入对话时详情页从右向左推入，返回时向右滑出，背后的列表保持原滚动位置。返回过程中（无论头部返回还是系统手势）对话内容一直保留到滑出结束才卸载，不会在动画里闪出草稿页的 Hermit 标识。
- 搜索在手机上是全屏推入页，填满可视视口（`--app-height`），键盘弹出时不会被挡；顶部是 44px 返回箭头加圆角搜索框（放大镜和清空都在框内），不再用「取消」文字。进入和退出复用会话详情的 `mobile-page-in` / `mobile-page-out` 平移。它有自己的历史项，系统返回只关闭搜索，不会离开应用。
- 对话是推入页，隐藏底栏，顶部只留返回、标题、待处理、菜单和工作台；工作台在最右，因此展开与收起时按钮不换位置。新会话草稿页的标题是「新会话」，且不显示工作台（草稿没有可用的辅助面板）。草稿页的品牌行按可视视口 28% 定位；键盘弹起或 composer 因贴图变高时，上边距按「页面高度 − composer 高度 − 品牌行高度」收缩，品牌行跟着上移、停在输入框上方。剩余空间足够时两者都完整可见；空间不足时优先保留 composer，品牌行可被裁切。composer、权限卡、查找条沿用原组件。右栏仍是全屏面板，导航条不再有标题，标签页和加号直接放在导航条里，右侧是同位置的收起按钮，标签条不再显示桌面全屏/收起按钮；展开和收起同样用 `mobile-page-in` / `mobile-page-out` 平移。终端只在工作台里打开，没有底部抽屉；工作台可以同时放多个终端标签。工作台和搜索各有自己的历史项；系统返回先关闭当前面板并回到对话详情，不会把会话一起弹回列表。工作台打开时会收起其他面板。
- 设置是索引页，各分区和远程连接是推入页。手机索引保留通用、外观、通知、系统提示词、归档、诊断、版本与更新和远程连接；快捷键、Claude Code 与 Codex 属于桌面开发者界面，不在手机上出现。分区复用 `web/src/components/settings/*`，手机上不再包卡片：组标题在行外，组内行共用一条分隔线，与索引页同一种列表；主题风格的缩略图一行三张。设置行按语义分型：开关行整行就是开关（44px 热区，点标题也切换），枚举行显示当前值并在手机上点开底部选择面板，导航行动作由整行承担，次要操作收进行尾「…」。索引分割线从文字左侧开始，首尾行不画外框线。远程连接强制只读（`RemoteView phoneView`），只显示「已连接」、访问地址和这台设备；App 里可以「更换服务器」或「退出这台设备」（撤销自己），配对与撤销其他设备只在电脑上。
- 列表根页在推入对话后保持挂载，返回时保留列表滚动位置；对话自己的阅读位置在重新打开时从内存恢复。列表页不算「正在阅读」：对话在背后结束时仍写未读、发提醒，不会被列表上的选中态吞掉。地址栏在根页写 `/`，在对话写 `/session/:id`，远程连接写 `/remote`；设置分区只在历史记录里压一层（URL 仍是 `/settings`），系统返回先回索引。推入页自己的返回按钮替换当前历史项，返回手势不会把用户重新推进刚离开的页面；草稿页同样占一层历史项，系统返回先回会话列表，不会落到扩展或用量；手机搜索同样占一层历史项，由系统返回关闭。
- 底栏四个主界面是兄弟而不是历史栈：左右滑动切换相邻界面，顺序直接来自 `MobileShell` 的 `TABS`（以后增删 tab 不用另写手势），最左 / 最右只做阻尼回弹；四个界面是同一条横向滑轨上的列，相邻页面从滑动的第一帧就跟着手指移动，页面还没加载完也照样参与动画，切过去之后继续显示自己的加载状态。已经显示过（或被滑向）的界面保持挂载，切回时保留列表与滚动位置。切换只替换当前历史项，根页上的系统返回由 popstate 兜底推回当前页，不再跳回会话。弹窗、底部动作面板、图片 / 文件预览和各种下拉菜单共用一个浮层历史守卫（`utils/overlayBack.ts`）：打开时压一层，返回只关闭最上层，并在还有浮层时补回守卫；从界面关闭时自己弹掉守卫，不会把下面的页面一起带走。进入新页面（选会话、切整页视图、打开搜索或工作台）会先收起浮层，守卫不会被压在新页面下面。输入框和横向滚动条上的手势不参与切换。页面滚动容器（`.sidebar-scroll`、`.hm-scroll`、`.mobile-settings-scroll`）设 `touch-action: pan-y pinch-zoom`：它们的 `overflow-y` 会让浏览器把横滑当成双向滚动并取消指针事件，只有行上的手势还不够；纯横向滚动条保持自己的横向手势。

## 浏览器缓存

手机浏览器切后台被系统回收、页面刷新、或从另一台设备回来时，不能重新下载整段对话。

- **IndexedDB 跑在 Worker 里**（`web/src/state/sessionCacheWorker.ts` + `sessionCacheCore.ts`）：主线程只收发消息，不做序列化、不做 IndexedDB 读写。会话列表与最近 10 个会话落盘，上限 80 MB，按最近访问淘汰，超过 30 天视为过期。库名带设备令牌指纹，重新配对或指向另一台 server 不会读到旧数据；私密模式、配额不足、存储被禁用、Worker 起不来时静默退化为「无缓存」（退化为主线程直连同一个 core）。
- **存对象，不存 JSON 字符串**：IndexedDB 原生支持结构化克隆，所以记录里直接放 `SessionDetail`。上一版用 `JSON.stringify` 落盘、`JSON.parse` 读回，那两次全量序列化是纯自找的主线程开销。容量按**这条记录真正保留的数据**称重（`weighValue(detail)`，与解析缓存同一把尺），不是 `summary.size`：一个 38 MB 的文件只加载了末尾两轮时，不该按 38 MB 占预算。单条上限 40 MB，超过就不缓存。
- **不缓存运行态**：写入前剥掉 `running` / `runningSource`。缓存描述的是「当时的样子」，冷启动时把运行态一起画出来会显示一个早已结束的转圈，断网时更是永远停不下来。
- **只存一页，不存整段**：`GET /api/sessions/:id?limit=400&maxBytes=1048576` 返回末尾一页（见下文「会话分页」；手机按 80 条 / 128 KB 请求），缓存写的也是这一页，外加 `before`（下一页的游标）和 `hasMoreBefore`。切回会话时 tail 合入 remembered 窗口、以及按锚点恢复分页加载出的历史窗口，写入 history 分片缓存（`transcript-chunks` / `scheduleCachedTranscript`，`hasMoreBefore && !before` 不写），不写回服务端版本 CAS 的 tail 段。旧版把整段对话塞进 IndexedDB，冷启动要先读几 MB 才画得出第一行。
- **先画后增量校验**：启动或切换会话时先渲染缓存，随后带最后一行的 id 请求 `?after=`，只拿新增的行追加；服务端发现游标已被 compact 掉就回 `reset`，前端才重新取一页。校验**等缓存读完再发**（`paintRef`）：手机上网关先连上、IndexedDB 后读完，抢在前面的 `hello` 会看到空窗口而退化成整页请求。同一游标的并发校验共用一次请求。旧版每次增量合并后把 ETag 置空，于是**每次**打开都要重新下载整段——这正是手机上十几秒的来源。
- **写入时机**：会话详情全量加载和列表全量刷新时立即写入。增量/删除引起的列表重写与 `?after=` 增量合并共用 30 秒合并窗口（首次立即写，末尾补一次定时写），页面转后台或 `pagehide` 时立即冲刷。把整段对话或整份列表交给 Worker 也要克隆一次，每轮都做没有意义。屏幕上只有末尾分片、游标未知时（`hasMoreBefore && !before`）不回写，否则会丢掉游标、把更早的行晾在缓存里。
- **侧栏列表增量同步**：列表请求带 `?compact=1`（详情字段只在打开会话时取）。`sessions_changed` 点名 id 时去抖 120ms 合并为一次 `POST /api/sessions/changes`，同时更新变化的会话行与同一修订的项目列表（增量响应带 `projects` 与 `X-Hermit-Index`），新项目的会话才不会因项目行缺失被筛掉。空 ids、超过 400 个、索引仍在构建（响应头 `building=1`）、请求失败或 400/404/5xx 都退回全量刷新；收到 404/405 后本页后续广播直接走全量刷新，兼容没有该接口的旧服务端，401 进入未授权态。增量合并、本地乐观修改和删除后清空列表 ETag，后续条件 GET 不会用 304 保留过期内存列表；增量响应写缓存时同样不写 ETag。服务端 revision 是列表权威：客户端用 `appliedRevision` 丢弃过期响应并重试，本地乐观修改/删除以 overlay 在新响应上重放直到服务端确认；`hello` 的 revision 回退时重置已应用 revision 与 overlay。`session_activity` 帧直接更新对应行与内存详情摘要，不建本地 overlay，也不清 ETag；活动帧不推进列表 revision，列表或增量响应合并时用请求开始后到达的帧值覆盖响应里的旧活动（包括清空）。
- **顺序与自愈**：Worker 用一条串行队列按 `postMessage` 顺序执行，所以「写入后立刻删除」不会因为异步而颠倒，在途的旧写也不会复活已删除的会话。列表写入另串成一条链（`listWriteChain`）并带缓存 epoch：在途旧写不能覆盖后到的新快照，立即写会取消仍在合并窗口里的旧定时写，令牌切换的清空排在链末尾。删除会话、详情 404 时同步删除缓存条目；浏览器回收了 IndexedDB 但页面还拿着 ETag 时，304 会把内存里的列表/对话重新写回，不需要等下一次 200。`setToken` 变更时（配对、粘贴新令牌、设备被吊销）通过 `onTokenChange` 触发 `clearSessionCache()`，关掉连接再删掉所有 `hermit.cache.v1.*` scope——否则 `deleteDatabase` 一直 blocked，旧令牌的库也会永远留在磁盘上。
- **分片**：一页通常小于 2 MB，是单条记录；更长的窗口（`loadFull`、继续往上翻）仍按约 2 MB 切成多片（`transcript-chunks`）。冷启动先只读最后一片、立刻能画出一屏（`readTranscriptTail`），其余片随后读完合并。分片模式下第一屏的游标不被信任（它描述的是整段），`before` 置空、`hasMoreBefore` 置真，客户端据此重新取一页而不是猜。schema 变化时旧库在 `onupgradeneeded` 里直接清空。
- **内存里再留 8 个**（`web/src/state/sessions.ts` 的 `memoryRef`）：切回刚看过的会话是同步渲染，不走 IndexedDB、也不等网络。8 个是手机上「来回翻几个会话」的实际跨度，再多就只是占内存。
- **每个会话记住自己看到哪儿**（`web/src/state/viewState.ts`）：滚动位置只存在内存里——它属于这一次使用，刷新或重启后每个会话都从最新一行开始；但切换会话、或离开对话页（设置、扩展、用量等）再回来时会回到离开时的那一行。点击通知打开是显式回到最新一行：清掉该会话的记录，不恢复保存的位置。记录的是行锚点而不是像素偏移（`t:`/`i:`/`m:` 与偏移；离屏行是占位高度，折叠或加载旧页后同一个 `scrollTop` 会指向别的内容）；切换回来时锚点不在当前窗口且还有更早历史（`hasMoreBefore`）时不再直接回到最新一行：用临时 `olderAnchor` 保持当前视口，按有界预算（单次 6 页/1200 行，窗口总量 ≤ `WINDOW_ROWS`）从当前游标向前分页加载到锚点后落位；预算耗尽或页失败保留记录与当前窗口，在顶部显示非阻塞提示与「继续加载」，重试从当前游标继续；只有 `hasMoreBefore=false`、404 或 `reset`/分支切换确认锚点不存在时才清掉记录并回到底部。读者滚动、发送、回底或切会话会取消恢复并丢弃在途页；前缀保留型 tail 帧不会取消恢复，`metadataPartial`/缺失 `turns` 造成的整窗替换按新游标重取而不是判定锚点不存在。没有记录时仍从最新一行开始。面板状态是另一回事，见下文「每会话布局」。
- **先画后校验不覆盖更新的数据**：两阶段读取在每次 await 之后都复查「这一轮请求是否已被更晚的响应接管」，是就整段放弃绘制；否则一个慢的缓存读会盖掉刚落地的服务端数据。这段顺序规则在 `web/src/state/cachePaint.ts`，由 `tests/unit/cachePaint.test.ts` 覆盖。
- **静态资源**：`/assets/*` 是内容哈希文件名，服务端回 `immutable` 一年；`index.html` 回 `no-cache`，避免更新后仍加载旧 bundle。静态资源经 `compression` 压缩。

## 会话分页

`GET /api/sessions/:id` 不带参数时仍然返回整段（导出、搜索定位要它），带 `?limit=` 或 `?before=` 时返回一页。规则在 `server/src/http/session-page.ts`，由 `session-page.test.ts` 覆盖：

- **按条数，辅以字节预算**：一条巨大的工具结果可以顶几百行，而客户端只需要一屏。服务端默认 160 条、上限 400 条；客户端按布局请求自己的页大小（桌面 400 条 / 1 MB，手机 80 条 / 128 KB），并用 `maxBytes` 把一页的传输量压在预算内。
- **不切在回合中间**：起点往前退到最近的 prompt（最多退 80 条，防止一个超长回合把限制架空）。
- **游标是 `items[0].id`**：`before` 指「这一行之前的那一页」，末尾页的 `before` 就是下一次向上翻的游标；`hasMoreBefore` 说明还有更早的行。
- **游标没了就 `reset`**：compact、`/rewind`、切分支都会让旧游标失效，此时回 `{items: [], reset: true}`，客户端重新取末尾页而不是把两段不相连的历史拼在一起。
- **客户端向上翻**（`web/src/state/sessions.ts` 的 `loadOlder`）：距顶还有约一屏半时就开始取上一页；页到达后立即 prepend（手指按住或拖滚动条时等抬起），由 `olderAnchor` 的内容坐标校正保持阅读位置，不再等手势停稳。校正以「上次写入的滚动位置」为基准，读者自己滚动的距离先折算进锚点，因此后续占位行测量、图片解码和高亮重排仍会继续补偿，不会把视图拉回插入时的位置。一页取回后如果视口上方仍不足一屏内容（折叠回合会让几百行只占一行），继续取下一页，直到缓冲够或到会话开头；因此一次向上手势可以连续补完，不会在每次停在顶部时重新等一页。加载指示器 200ms 后才淡入，预取不会闪。回到底部前取的页在回底时丢弃；首屏不足一屏时由自动补页消费（`source: 'auto'`），只有读者仍跟随底部时才贴底，已经上滚的读者保持原位。
- **prepend 保持阅读位置**（`web/src/utils/olderAnchor.ts`）：锚点记候选行的内容坐标（`rect.top - 容器 top + scrollTop`），补偿时按靠近视口顶部的顺序取第一个仍存在的行：回合体内的行（`data-timeline-key`）、视口顶部的顶层行、窗口首行、第一条用户消息。回合体外的候选读不到时才往后看——视口下方的行在占位高度未测量时会报出偏小甚至为负的位移。展开的回合以体内的行为准，不是回合头：旧行加入体内时回合头可能不动而正文下移；顶边落在回合首节点时同时记下它和它之后的下一节点，前者会与并入的旧文本合并、键会变，后者仍在。回合容器自身增长为零时不拿这个零当结论；其后位于视口上方的窗口首行、第一条用户消息若也没动，同样不能排除落在它们下方、读者上方的插入，交给高度回退。校正量是行的内容增长减去锚点之后 `scrollTop` 已移动的距离，浏览器 clamp 或列表暂时变短后下一次补偿会补上剩余部分；读者自己的滚动会先折算进锚点的 `scrollTop`，后续补偿跟随读者当前位置，不把视图拉回插入点。插入后由 ResizeObserver 持续补偿，最后一次布局变化后 500ms 释放，3 秒硬释放。
- **跳转与搜索**：`MessageNav` 使用独立的全会话大纲（`GET /api/sessions/:id/outline`，只读活动分支可见用户消息，每页 ≤64 KiB，版本摘要只随用户条目变化），tick 不随已加载窗口增删；切回只加载尾窗也能定位整段会话。目标不在窗口时不再用 `loadFull`：在窗口上方先用 `loadToTarget` 有界向前分页（单次 6 页/1200 行、不超 `WINDOW_ROWS`），预算耗尽或失败保留窗口并提示「继续加载到该消息」；在窗口下方或预算不足时用 `around` 整窗替换（≤`WINDOW_ROWS`、`reset` 时重取大纲并提示目标已不存在，失败保留当前窗口可重试）。查找与导出仍只看已加载窗口，窗口外回退 `loadFull` 不变。导航跳转与查找命中是一次性目的地：停稳前不贴底、不应用旧页，规则见 [`CONVERSATION-INTEGRITY.md`](CONVERSATION-INTEGRITY.md#44-过程显示的三层) 的「滚动区归读者」。
- **侧边提问**：右侧 `/btw` 对话只在读者贴底时跟随最新回答；上滚或选中文字后停在原处，回答继续增长也不把视口拉回底部。

## 面板布局

- **框架随窗口，面板随会话**：主侧栏的宽度与开合、辅助侧栏的宽度是窗口状态，所有会话共用；辅助侧栏的开合 / 最大化 / 标签组、底部终端的开合与高度按会话记（`web/src/state/layout.ts`）。切回会话恢复它自己的右栏与终端，从未调整过的会话沿用最近一次尺寸。
- **只存在本窗口的 `sessionStorage`**：布局不写 `localStorage`，刷新保留，新窗口和应用重启从默认开始。右栏标签组同样按会话键（`rightSidebarKey`）存在 `sessionStorage`；没有 session id 的新会话，其右栏与终端开关暂存在窗口本地的 `__draft__` 条目里。
- **旧数据迁移**：读取会话条目时忽略主侧栏开合 / 宽度和右栏宽度，只保留右栏与终端字段；旧条目因此变空时整条丢弃。基础布局保留最近一次使用的宽度。
- **右侧栏标签按会话分组**（`rightSidebarKey`）：有 session id 时用 session id，草稿会话按项目分（`draft:<project>`）。
- **滚动位置不属于会话**：只存在内存（`viewState.ts`），重启后从最新一行开始。默认打开即贴底；用户手动滚上去再切走（换会话或换 tab），切回来回到那一行。「回到底部」按几何显示：视图下面确实还有内容才出现，折叠掉之后自动消失。

## 会话解析缓存

`~/.claude/projects` 下的 jsonl 只追加，但一次对话可能写到几十 MB。`store.ts` 因此保留最近 8 个会话的解析状态（`ParseState`：items、turn、工具块配对、行号、计数），按**解析后对象的实际大小**计费，预算 128 MB——不是按源文件大小乘系数估算。`weighValue` 遍历 items/turns/工具负载累加字符串与对象开销，不分配内存。`detailCache` 与 `transcriptCache` 指向同一份 items 数组，所以只淘汰 transcript 条目并不释放内存——detail 条目也带同样的重量、按同一个预算各自淘汰，两个缓存加起来的上限是 256 MB。

增量追加只称这一轮真正变多的部分，不会把增量路径变成 O(历史)：新 items、新 turns、索引表新增条目，以及**被回填的既有对象**的差值。最后一项容易漏——追加不只创建新条目：拆成多行的 assistant 消息会往已有 item 上 push 块，tool_result 会写进上一批创建的 tool 块，AskUserQuestion 的答案和 turn 的结束时间同样是就地修改。`touchWeight` 在第一次修改前记下对象当时的重量，消费完再称一次取差值，所以增量得到的总重量与「同一份字节一次性全量解析」完全相等（`incremental-parse.test.ts` 断言）。

- **增量**：文件只增长、上次停在行边界、且开头 256 字节尾部校验一致时，从上次的字节偏移续读，只 `JSON.parse` 新增行并把它们消费进现有状态。不重读、不重放旧行。
- **回退全量**：出现 compact 边界、`/rewind` 或切到兄弟分支（新 leaf 不是当前 leaf 的后代）、文件被截断/重写、末尾没有换行时，走一次完整解析并重建缓存。判断依据是 `last-prompt.leafUuid`、`parentUuid` 链和文件尾部指纹。增量消费会就地修改缓存的 `ParseState`，中途抛错时这条缓存直接丢弃、同一请求内改走全量，避免半更新的状态在下次追加时重复消费。
- **失效**：重命名、删除、分叉等 `invalidateSession` 调用会清掉对应条目；LRU 按数量和称重后的总字节淘汰。
- 实测 8 MB / 772 条 items：首次全量 33 ms，追加一行后增量 <1 ms。
- 回归：`server/src/claude/incremental-parse.test.ts` 断言「追加后的结果 == 同一份字节一次性全量解析」，并覆盖 rewind 与无结尾换行。

## 后台任务

Claude Code 的后台任务（代理、后台 shell、监视）在回合结束后仍持有进程，因此 run 不再随 `result` 关闭：

- **协议**：`background_tasks` 是 level 信号，每次携带这个 run 见过的完整任务快照，条目带 `status`（`running`/`completed`/`failed`/`stopped`）、`toolUseId`、`runId` 和结束摘要；终态任务留在快照里，空数组只表示这个会话没有任务。`turn_pause` 表示回合结束但 run 继续等待，`backgroundTasks` 只算运行中的非 ambient 任务，run 快照带 `paused`。
- **外部会话**：没有 SDK 事件流时，服务端从 transcript 的工具结果和 `<task-notification>` 重建同一份快照；回合进行中完成的任务，通知会被 CLI 折叠成 queued command，这个形态同样结算（同一通知重复到达时保留第一次的结束时间）；会话进程已结束但记录仍写 `running` 时，读取层在响应副本里收敛为 `stopped`，不改写 parser 缓存。
- **暂停 ≠ 工作中**：与 CLI 一致，回合结束后 prompt 就空闲了。输入框正常发送（消息以 steer 进入同一个进程，后台任务不受影响），暂停中不显示停止按钮，避免一次点击把后台任务全部杀掉。服务端 `SessionSummary.running` 仍为 `false`（协议语义不变），客户端会话列表的运行信号统一由 `sessionRunningInList` 派生：有本地 Hermit run 时只看 `runRunningInList`（回合进行中，或 run 仍有运行中的后台任务——包括 Claude 暂停等待唤醒的 run，以及 Codex 回合结束后仍由已结束 run 作为清册保管者持有的后台终端；只保留的已结束无任务 run 不压过 `control`）；没有本地 run 时看统一 `control` 的运行相位（`background/running`、`external/running`、`external/background` 为运行中，等待/已结束未释放/空闲占用不算，外部 SDK 回合已结束的残留 busy 校正为非运行；CLI job 已 `done` 但仍有活跃后台任务时服务端仍归 `background/running`，任务清空后才算已结束未释放；对这类 job 点停止会经 `claude rm` 移除该已退出 job 并终止后台任务，不必等任务自然清空）。运行中的行显示转圈、归入最近活动视图的「正在运行」、收起项目头的文件夹呼吸；等待黄点与未读点仍由既有字段决定。重连与快照同样以服务端任务清单为准：`status: 'idle'` 不再把仍在运行的任务结算为停止，`turn_end` 之后的 `background_tasks` 也会保留下来。桌面悬停会话行立即弹出信息卡，显示单行标题（过长省略）、相对时间、最多两行正文（运行中优先显示当前回复或当前步骤，否则回落到最近消息预览）、项目名（不含路径）与状态（`运行中 · 等待 N 个后台任务` / `运行中 · 另有 N 个后台任务` / `等你处理` / `未读` / `空闲`）；手机不弹卡片，第二行仍显示「等待后台任务」。右栏「后台任务」和标题栏的运行中胶囊（手机是辅助侧栏按钮角标）继续表示还有进程活着。
- **唤醒**：后台任务自然结束（`completed` / `failed`）会唤醒 CLI 生成一个回合；后台命令到时限被 CLI 终止（`task_updated` 的 `patch.status=killed`，随后结算的通知仍报 `stopped`）同样会开唤醒回合，但面板停止、模型自己的 `TaskStop` 与 resume 重放的 `worker_restart` 不算，中断也不排除之后 CLI 自己的终止。Monitor 到期虽然由 CLI 结算成 `stopped`，它仍会为到期开一个回合，所以按通知的 `tool_use_id` 对应到 `Monitor` 调用后也算唤醒义务（`tool_use_id` 缺失时按 tracker 记下的任务类型回退；面板停止、模型自己的 `TaskStop` 与 resume 重放的 `worker_restart` 不算；中断只切当前回合，不影响之后的到期回合）。其余 `stopped`（用户停任务或整轮中断导致的停止）不产生唤醒回合。监视事件本身直接以回合进入消息流，不靠任务结算。SDK 默认把这类回合走子代理文本通道，必须开 `forwardSubagentText: true` 才会进入消息流；真正的子代理流量仍带 `parent_tool_use_id`，被过滤掉，不会混进主对话。唤醒回合开始前 CLI 可能先做饭前工作（大会话自动压缩实测 43s–205s）且不出任何消息帧，run 在第一个真实帧到达前保持暂停、进程不退出；会话列表此时显示「继续处理中」。
- **停止语义**：UI 的停止只 `interrupt` 当前回合（声明 `perTaskStopAffordance: true`，后台任务存活）；排队消息替换、删除会话、关机才走硬 abort。逐任务停止走 `stop_task`；暂停中的 run 在最后一个任务被停掉后约 3s 收尾，回合仍在进行时则等回合结束自然收尾。
- **计时器**：中断后 5s 看门狗（CLI 没响应才硬停）；最后一个任务自然结束（`completed` / `failed`）、被 CLI 终止（`task_updated.patch.status=killed`）或 Monitor 到期后欠一次唤醒回合，run 保持打开直到该回合开始，15 分钟无进展才兜底释放，释放时若没有更早的失败，`turn_end` 以 `wake_timeout` 报告唤醒回合没有来；最后一个任务以其他 `stopped` 结束（用户逐项停止，或整轮中断把任务结算掉）不产生唤醒回合，用 3s 静默收尾。
- **UI**：辅助侧栏只有一页「后台任务」，把子代理、后台 shell、监视和工作流合并成一个列表，列表本身不带标题行；`local_agent` 同时出现在任务与子代理两处数据里，按 task id 去重成一个对象。分「运行中」「已结束」两段，行保留类别图标、状态标记、标签、用时和操作（用时与标签同字号），不重复 Token、工具次数、摘要，也不再放类型 chip。命令/监视行点击在列表内展开成一张卡片：`$` 开头的实际命令加输出尾部，卡片与行同宽、共用一块背景，只有可点击的行在悬停时加深；再次点击收起。子代理有自己的对话，点击进入详情页（只有详情页保留返回与标题栏；内容跟着列表版本自动刷新，不再单独放刷新按钮）。从对话里的活动行点击时，任务会打开侧栏并直接展开该卡片，子代理则直接进入详情。⌘⌥T（Windows/Linux 为 Ctrl+Alt+T）打开后台任务面板。
- **输出**：`GET /api/sessions/:id/tasks/:taskId/output` 返回 `TaskOutput`（`output`、`totalBytes`、`truncated`、`source`）。运行中优先问 SDK `get_task_output`，最多取 8 KiB；结束时记住 `<task-notification>.output_file`，由服务端读取末尾 16 KiB，因此 run 清理后仍可查看。内存登记表只覆盖本进程见过的任务；服务端重启后从会话 JSONL 里回查该 task 的 `<output-file>` 或启动结果，所以历史输出不受服务端运行时长限制；回查只接受本会话 `<sessionId>/tasks/*.output` 的路径，行内被引用的其它通知不参与匹配；会话 id 变化（如 `/clear` 后重建）时旧任务输出可能显示「输出不可用」。命令来自启动它的工具调用（`task_started.tool_use_id`，或启动结果里的 task id），实时任务和外部会话都能显示同一行 `$ command`，超长命令截到 8 KiB。展开的卡片在运行中每 3s 重读尾部，只在读者没有向上翻时跟到底部；被截断时在输出上方固定一行「……较早的输出已丢弃……」；外部会话、CLI 已删掉文件或行里没有输出路径时显示「输出不可用」。
- **对话流**：`Task`/`Agent`、进入后台的 `Bash` 和 `Monitor` 调用渲染成同一种可点击过程行（类别图标、标签、用时，运行中或异常时才带状态词，展开箭头），运行中的行在回合折叠时仍然可见。点击行内展开启动提示、命令或输出尾部；展开区提供打开右栏「后台任务」的入口：后台任务直接展开对应的命令卡，子代理进入详情。已结束且没有对应记录的调用保持普通工具卡，不生成死链。
- **标题栏触发器**：任务运行中，标题文字右侧紧贴显示转圈标记和数量的小胶囊（手机端是辅助侧栏按钮右上角的数量角标），点击直接打开右栏「后台任务」页，不再有浮层或任务清单；运行期间一直显示，只含「后台任务」标签时再点一次收起右侧栏。其他标签不另带运行状态点。触发器只随运行中的任务出现，结束后历史留在后台任务面板，不变成常驻角标。
- **health**：`activeRuns` 是全部未结束的 run（含等待唤醒回合的），桌面退出、应用内更新与安装脚本据此确认——那个 run 可能正在自动压缩，杀掉就丢了唤醒回合；`drainableRuns` 只算退出会丢工作的 run（进行中的回合，或暂停且仍有运行中任务），dev supervisor 的 drain 用它，等待唤醒的 run 可跨重启留给下次 `--resume`；`activeTasks` 不含 ambient。关机路径（`abortAllAndWait`）仍等所有未结束的 run。

### Codex 线程终端

Codex 的后台任务是 app-server 的线程级终端，复用同一份「后台任务」面板与 `background_tasks` 契约，但来源和执行语义不同：

- **清册**：运行时不发任务变更通知，驱动侧每 2 秒读 `thread/backgroundTerminals/list`（`processId` 作 task id、`itemId` 作 `toolUseId`、命令作标签），把离开列表的终端结算为 `completed`；停止走 `thread/backgroundTerminals/terminate`，确认成功标 `stopped`。线程终端没有可读的命令输出，输出入口如实返回不可用。`process/*` 是连接级独立进程，与线程终端不互通，Hermit 不启动这类进程，因此不接入。
- **回合结束**：`turn/completed` 结束回合（run 标为 ended 且 `paused: false`，没有唤醒回合）；仍有运行中的终端时，连接继续作为清册保管者轮询 `thread/backgroundTerminals/list`，直到最后一个终端结算后才进入空闲回收。`turn_end` 会清掉客户端的后台任务数，驱动随即在 `turn_end` 之后重发当前 `background_tasks`，列表和悬停卡据此继续显示「运行中 · 等待 N 个后台任务」；重连快照保留仍在运行的终端，不因 run 已结束而结算。
- **重连清册**：服务端把每个会话最近一次清册写到应用状态目录的 `task-inventory/<sessionId>.json`（不进 transcript），重启后 `GET /api/sessions/:id/tasks` 返回上次清单。有活的 run 时先问运行时；问不到时 `running` 记录标为 `unknown`，会话详情带 `tasksStale`，面板注明「可能已结束，以运行时为准」。新 run 开始时，上一份清册里仍在 running 的记录结算为 `stopped`。

## 相关环境变量

| 变量 | 说明 |
| --- | --- |
| `HERMIT_DESKTOP_HOME` / `HERMIT_DESKTOP_PORT` | 桌面壳的隔离验收用状态目录与端口 |
| `HERMIT_DESKTOP_DEV_HOME` / `HERMIT_DESKTOP_DEV_PORT` | dev 壳读取令牌与托盘端口的位置（默认 `~/.hermit-ai-dev` / 8788）；`pnpm dev` 同时把 `HERMIT_DESKTOP_HOME` 指到 dev 状态目录，桌面壳日志与运行标记不写正式 `~/.hermit-ai` |
| `HERMIT_DESKTOP_URL` | 未打包开发壳加载的 Vite 地址（`pnpm dev` 按实际 `HERMIT_WEB_PORT` 传入，默认 `http://localhost:5173`）；设置后不注册本地 UI handler，打包版忽略 |
| `HERMIT_DESKTOP_UI_DIR` | 未打包本地 UI 模式的 UI 目录覆盖（默认仓库 `web/dist`）；打包版忽略，固定读 `Resources/ui` |
| `HERMIT_NO_DESKTOP` | `pnpm dev` 设为 `1` 时不拉起桌面窗口 |
| `HERMIT_DESKTOP_APP_PATH` | 仅安装脚本使用的隔离验收目标 App 路径（等价 `--app-path`，须在 `/Applications` 外）；存在 `HERMIT_DESKTOP_*` 隔离变量时必须显式指定目标 |
| `HERMIT_DESKTOP_STAGE_DIR` | 隔离验收时指向 stage 的 `server/` 目录（验收旧 server 或本地 UI 组合）；安装隔离模式会原样传给新壳 |
| `HERMIT_DESKTOP_APP_NAME` | 覆盖应用名（进而决定默认 userData 目录）；隔离验收用于分开单实例锁 |

其余变量见 [OPERATIONS.md](OPERATIONS.md#1-环境变量)。
