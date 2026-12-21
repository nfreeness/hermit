# 远程访问

`pnpm start` 默认只监听 `127.0.0.1`，本机之外连不上。远程访问要显式开启：

```bash
HERMIT_REMOTE=1 pnpm start
```

桌面 App 总是这样启动。开启后仍然只接受**本机与 Tailscale 网段**的连接，其他来源在鉴权之前就被拒绝；需要局域网直连时用 `HERMIT_ALLOWED_SOURCES=192.168.1.0/24` 把网段加进白名单。

**所有** `/api` 与 WebSocket 请求都必须鉴权，本机也不例外。首次访问用 `?token=<令牌>` 交接，浏览器会保存并在之后用 `Authorization: Bearer` 带上；WebSocket 升级先在同一个 Bearer 下换一次性 ticket（60 秒、用后即焚），长期令牌不出现在 socket URL 里。

## 1. 配对一台手机

电脑上打开 Hermit → 左侧主菜单的「远程连接」→ 配对设备，页面会显示一个 5 分钟有效、只能用一次的二维码。手机装 [Tailscale](https://tailscale.com) 并登录同一账号后扫码，配对页会用这个码换取**这台手机自己的令牌**——之后它出现在设备列表里，可以单独撤销，不影响其他设备。二维码里没有长期令牌，截图过期即作废。公网入口开启时（4.1）二维码还带一次性 secret，必须扫描完整二维码。

iOS / Android App 用同一个二维码：打开 App → 连接页「扫码配对」，也可以在扫码页从相册选一张二维码图片。App 不再支持手输地址或 6 位码；配对由原生 `POST /api/pair` 完成，令牌存 Keystore / Keychain 后直接进入 `${origin}/`。浏览器打开二维码链接仍能配对（`/pair` 页面）；没有相机时裸 `/pair` 可手动输入电脑上显示的 6 位码，公网入口开启时仍需扫码。App 内的配对/令牌流程见 [MOBILE-APP.md](MOBILE-APP.md)。

远程连接页只有三层：

1. **连接状态**：一行说明其他设备现在能不能打开、地址是什么；打不开时只给当前状态对应的一个动作（安装 Tailscale、在终端跑一次 `tailscale serve`）。
2. **已配对设备**：按在线优先排列，行内显示在线状态或最近在线时间；「配对设备」在弹窗里出示配对码，配对成功后弹窗关闭并定位到新设备。
3. **网络详情**：Tailscale 状态、MagicDNS 与地址、HTTPS 探测结果；宽屏常驻右栏，窄屏放在列表下方，始终展开。「重新检测」在它的标题旁。

「重新检测」会跳过一分钟探测缓存，失败时保留上一次结果；页面处于不可达或仅 HTTP 时，在可见状态下每 12 秒重探一次，所以装完 Tailscale 或跑完 `serve` 不必手动刷新。手机端从 **设置 → 远程连接** 进入，只显示「这台设备」「已连接」和这台电脑的首选访问地址，App 里另有「更换服务器」与「退出这台设备」（撤销自己的配对，不影响电脑和其他设备）；配对和撤销其他设备都只在电脑上做。

配对设备与远程入口可以打开 **设置 → 诊断** 查看日志级别、状态与日志列表（只读），但看不到「开启诊断日志」与「导出诊断包」按钮，并显示「仅运行 Hermit 的本机所有者可操作」；对应接口对非本机 owner 返回 403 `local_only`。移动端 WebView 也不显示导出按钮。

### 手机端保活与恢复

手机锁屏后系统会冻结页面、暂停后台网络，厂商的省电策略还可能回收 VPN。要让解锁后打开 Hermit 就能看到最新状态：

- 在系统 VPN 设置里给 Tailscale 打开「始终开启 VPN」，但不要打开「阻止无 VPN 的连接」；同时把 Tailscale 加入电池优化白名单，允许自启动和后台活动，并打开「休眠时保持网络连接」。
- 页面回到前台（`visibilitychange`、`focus`、`pageshow`、`online`）时，如果主连接（聊天 WebSocket）超过 5 秒没收到服务端消息，它会发一次探活 ping；2.5 秒没有 pong 就重建连接。没有 socket 时立即重连，重试上限 5 秒。终端连接是独立的单例，走自己的重连逻辑。
- 重连后的 `hello` 会带回运行中的 run、待批准/待回答和队列，客户端随即刷新会话列表。未读状态由服务端持久化、跨设备一致，所以不需要电脑端页面一直开着。
- 如果厂商仍会回收 VPN，或者手机同时要跑别的 VPN，可以在前面加一个不依赖 tailnet 的公网 HTTPS 入口（见第 4 节）。

协议与安全细节见 [DEVICE-TOKENS.md](DEVICE-TOKENS.md)。

## 2. HTTPS（推荐）

`tailscale serve` 用受信证书代理到本机，页面才会进入 secure context（可安装、可离线缓存）：

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8787
tailscale serve status
# 关闭：
tailscale serve --https=443 off
```

需要先在 Tailscale 管理台开启 MagicDNS 与 HTTPS Certificates。远程连接页会显示探测结果；Hermit 只展示命令，不会自己修改 serve 配置。serve 名称与 MagicDNS 不一致时，可用 `HERMIT_HTTPS_ORIGIN=https://<name>` 指定。这个值会原样进二维码，请写 ASCII/punycode 主机名（非 ASCII 域名不被手机壳接受）；IPv6 地址写成规范小写并带方括号，例如 `https://[fd7a:115c:a1e0::1]`，大写、前导零或省略压缩段的形式会被拒绝。

在管理台给设备改名后，已有的 serve 规则仍指向旧主机名（规则以创建时的 MagicDNS 名称为键，不会跟随改名），需要重新执行一次上面的命令；旧规则可以忽略，或执行 `tailscale serve reset` 清掉。远程连接页会识别这种情况并提示旧名称。

## 3. HTTP 兜底

没有 HTTPS 时，手机 App 仍可扫码配对：连接页接受 Debug 构建的 HTTP 地址，扫码后原生配对会直接访问该 origin。浏览器兜底可以打开 `http://<tailscale-ip>:8787/pair?code=...`（二维码里的完整链接）。同一 Wi-Fi 下要直连局域网 IP，需要先把该网段加进 `HERMIT_ALLOWED_SOURCES`。

HTTP 不是安全上下文，安装/离线缓存不可用；收发消息、批准和终端不受影响。**局域网 HTTP 下配对内容不加密**，同一网络的人可以截获配对码和随后签发的令牌——这种场景建议先用 `tailscale serve` 开 HTTPS。

## 4. 反向代理与公网

不要把 8787 直接暴露到公网；需要公网访问时用 Tailscale Funnel（见 4.1），或在前面加 HTTPS 反向代理，并用 `HERMIT_ALLOWED_ORIGINS` 显式配置可信 Origin。

WebSocket（`/ws`、`/ws/term`）和 REST 都会校验 Origin 与鉴权（REST 用 `Authorization: Bearer`，WebSocket 用一次性 ticket）。反向代理必须：

- 保留 `Origin` 和 `Host`；
- 允许 WebSocket upgrade；
- 让 `X-Forwarded-For` **追加**真实客户端地址（nginx 的 `$proxy_add_x_forwarded_for`、Vite 的 `xfwd` 都是追加语义），不能原样透传客户端自带的值。Hermit 只采信最后一段，因为它才是代理亲眼看到的地址。

### 4.1 公网入口（Tailscale Funnel）

Funnel 把同一个 `tailscale serve` 入口发布到公网，TLS 仍在节点上终止；Tailscale 的中继只看到密文和元数据。它不需要在手机上常开 VPN，适合「偶尔从外面打开一次」。

```bash
tailscale funnel --bg --https=443 http://127.0.0.1:8787
tailscale funnel status
# 关闭：
tailscale funnel --https=443 off
```

管理台需要先开启 Funnel；443 的公开主机名就是这台机器的 MagicDNS 名，8443 / 10000 也可用。Hermit 通过 `tailscale serve status --json` 判断公网入口，只展示命令，不修改配置。

公网入口开启期间：

- 远程连接页显示「公网入口已配置」，二维码使用公网地址；
- **配对必须扫码**。二维码里的 `k` 是 128 位一次性 secret；`POST /api/pair` 缺 secret 返回 `pair_secret_required`，secret 错误与普通无效码同样回答，且不消耗单码尝试次数。6 位码不能单独使用，否则任何人都能猜十次把主人的码作废；
- 探测失败时按「公网入口仍开启」处理（fail-closed）；例外是 CLI 明确报告连不上本机 daemon，且本机已经没有 tailnet 接口——此时没有 daemon 能服务 Funnel，按未开启处理。其余失败仍保持开启；
- 在 Mac 上用 `https://<MagicDNS 名>` 打开会被当成远程（该 Host 与 Funnel 443 共用）。本机请改用 `http://localhost:8787` 或桌面 App；令牌输入页会给出提示。

除了 Funnel，也可以用 `HERMIT_PUBLIC_ORIGINS=https://hermit.example.com` 声明其他 HTTPS 公网入口（逗号分隔，只接受 https，不接受 path/query/userinfo）。这类反代同样必须保留 `Host` 并追加 `X-Forwarded-For`；声明后同样进入「必须扫码」模式。

## 5. dev 实例

`pnpm dev` 的 server 与正式版一样可以远程访问：`HERMIT_REMOTE=1` 由脚本固定打开（来源仍限本机与 Tailscale 网段，且每个请求都要令牌）。两个实例要同时提供 HTTPS 时，正式版占用 443，dev 用第二个端口：

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:8788
HERMIT_HTTPS_ORIGIN=https://<MagicDNS 名>:8443 pnpm dev
```

`HERMIT_HTTPS_ORIGIN` 会进 Origin 白名单并按它的端口放行，所以远程连接页会把 dev 的地址显示为 `https://<MagicDNS 名>:8443`。

8443 代理的是 server 的 8788，而不是 Vite 的 5173：手机拿到的是 `web/dist` 构建产物，`pnpm dev` 的 Vite 热更新只服务桌面窗口。设置 `HERMIT_HTTPS_ORIGIN` 时（`hmdev` alias 会设置）或从 linked worktree 启动时，dev supervisor 会额外启动 `web/build:watch`，改完 `web/src` 后自动重建 `dist`，直接访问 server 端口的页面刷新即可看到；主仓库的 localhost 流程只用 Vite 热更新，不会多跑一个构建进程。watcher 只做 token 生成和 `vite build --watch`，不含类型检查与构建前检查。token 源文件（`web/tokens/*.json`）只在 watcher 启动时生成一次，改 token 后仍需重新启动 dev。`/assets` 下的文件名带哈希，SPA 壳明确 `no-cache`，所以不需要清浏览器缓存。

dev 状态目录是 `~/.hermit-ai-dev`，令牌在 `~/.hermit-ai-dev/token`；dev 使用独立数据目录，需要另指时见 [OPERATIONS.md](OPERATIONS.md) 的 `HERMIT_DATA_DIR`。
