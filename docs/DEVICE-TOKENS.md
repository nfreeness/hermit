# 设备令牌与配对码

## 1. 第一性原理

**资产**：这台机器上「以运行 Hermit 的用户身份执行命令」的能力。它由 Claude Code 的工具执行、服务端终端 PTY、写 Claude 设置合成。

**共享令牌的问题**：一个 192 位随机串存在 `~/.hermit-ai/token`（0600），复制到每台客户端时：

| 性质 | 后果 |
| --- | --- |
| P1 权威不可分割 | 持有即主人；无法按设备限权，也不需要（手机本来就要写代码） |
| P2 丢失是全局的 | 撤销只能全员重置，丢一台设备等于踢掉所有设备 |
| P3 无法归因 | 连接只记地址，看到陌生连接不知道是谁 |
| P4 交付即泄漏面 | 长期凭据随二维码/链接走，截图、投屏、转发一次就永久泄漏 |

**边界**：只解决 P2/P3/P4，不动 P1——**不分割执行权威，只分割钥匙**。唯一例外是钥匙管理：生成配对码、列出设备和轮换本机令牌只接受「本机 + 本机令牌」（`isOwnerRequest`），防止已泄漏的设备钥匙给自己铸造继任者；解除设备配对时主人可解除任意设备，已配对设备只能解除自己（`mayRevokeDevice`，内部是 `isOwnerRequest || isSelfDeviceRequest`），也就是手机上的「退出这台设备」。

**模型**：一把锁，多把钥匙。本机（Electron、本机浏览器）用 `token` 文件里的主人钥匙；其他设备通过配对码换取自己的钥匙，彼此独立。每把钥匙权威仍然完整，但泄漏半径、归因、交付方式都变了。停止本地服务（`POST /api/server/stop`）是例外之一：只接受本机来源 + 主人令牌 header，不接受设备令牌、`?token=` 或远程来源，配对设备返回 403 `local_owner_required`。

**明确不做**：账号系统、每请求签名、按设备的权限 scope、云端身份。设备钥匙仍是 bearer token——它解决「丢一把钥匙不必换整把锁」，不是「钥匙被偷了还能挡住」。

## 2. 威胁模型

防：

1. 长期凭据随二维码/链接/截图外泄（P4）→ 短时、一次性配对码。
2. 单台设备丢失导致全员重置（P2）→ 每设备独立撤销。
3. 陌生连接无法辨认（P3）→ 设备列表 + 最后在线 + 审计带设备 id。
4. 远程设备自己铸造新钥匙 → 配对码只能在本机生成。

不防（写进 README，不假装）：有效钥匙持有者执行命令（那是功能本身）；本机磁盘被读（`token` 与 `devices.json` 都是 0600）；浏览器 localStorage 被 XSS 读走。

## 3. 数据模型

`<STATE_DIR>/devices.json`（0600，原子写）：

```json
{ "version": 1, "devices": [{ "id": "dev_7f3a2c", "label": "iPhone · Safari", "hash": "<sha256(token) hex>", "createdAt": "...", "lastSeenAt": "..." }] }
```

- **不放 `config.json`**：凭据必须各实例独立，不随 `HERMIT_DATA_DIR` 移动；`STATE_DIR` 天然分开。
- **只存哈希**：令牌 192 位随机，sha256 足够，不需要慢 KDF；明文只出现在签发响应里。
- **本机令牌没有远程开关**：非本机来源出示它一律 401，其他设备只能靠配对。
- **配对设备与主人同权**：能聊天、开终端、改 Claude 设置、读写项目外文件。钥匙管理里只有「撤销自己」对配对设备开放（退出后回到未连接状态）；生成配对码、设备列表、轮换和撤销其他设备仍只接受 `isOwnerRequest`。
- 文件损坏 → **fail closed**：设备表为空，已配对设备全部失效；本机令牌仍有效。**暂时读不到**（`EMFILE`/`EACCES`）不算损坏：鉴权回答 503 而不是 401，否则 Web 端会把「暂时读不到」当成钥匙已撤销，一次 fd 压力就让所有设备永久掉线。
- 设备数上限 50，**满了拒绝新配对**，不淘汰旧记录。

## 4. 协议

「仅本机」一律指 **`isOwnerRequest`：本机来源 + 主人令牌**，不是单纯的 IP 判定。

| 方法 | 路径 | 鉴权 | 作用 |
| --- | --- | --- | --- |
| `POST` | `/api/pair` | 无令牌；来源 + Host（浏览器另校验 Origin）；公网模式另需 secret | `{code, secret?}` → `{token, device:{id,label}}` |
| `POST` | `/api/devices/pair-code` | 主人 | 生成配对码 `{code, secret, secretRequired, formatted, expiresAt}` |
| `DELETE` | `/api/devices/pair-code` | 主人 | 作废当前配对码 |
| `GET` | `/api/devices` | 主人 | 设备列表 + 在线状态 + 来源与身份 |
| `GET` | `/api/devices/self` | 任意钥匙 | 自己那一行 |
| `PATCH` | `/api/devices/:id` | 主人 | 改标签 `{label}` |
| `DELETE` | `/api/devices/:id` | 主人，或该设备自己 | 撤销：断连接、中止其 run、杀它开的终端 |
| `POST` | `/api/token/rotate` | 主人 | 只轮换主人钥匙，已配对设备不受影响 |
| `POST` | `/api/server/stop` | 本机主人（仅 header 令牌） | 显式停止服务；忙碌无 `confirm:true` 返回 409 `server_busy`，排空中 503 `server_draining` |

配对码：6 位数字，**同时只存在一个**，5 分钟过期，**一码一用**，只存内存。**格式错误不计入尝试次数**；**格式正确但猜错**累计 10 次作废该码；每个来源地址每分钟 10 次限流，只计格式正确的猜测。

响应一律同一状态码和同一句话「配对码无效或已过期」，不区分不存在/过期/已用/猜错/被限流。失败写审计，但按来源每分钟最多一条（含 secret 缺失/错误）。设备数已满的 409 只在**配对码验证通过之后**返回，且不烧码。

**公网模式**（Funnel 开启或 `HERMIT_PUBLIC_ORIGINS` 非空）：配对码同时生成 128 位 `secret`（`randomBytes(16).toString('base64url')`），二维码为 `${origin}/pair?code=NNNNNN&k=<secret>`。`POST /api/pair` 缺 secret 回答 400 `pair_secret_required`；secret 缺失/格式非法/错误都不消耗单码尝试次数，也不计入每来源限流，只有 secret 正确后的 code 猜测才计数。secret 与 code 同生命周期：5 分钟、一次性、随码清除。状态是 fail-closed，探测失败按开启处理；CLI 明确连不上本机 daemon 且本机已无 tailnet 接口时视为未开启。关闭 Funnel 后下一次成功探测自动退回 6 位码流程。

## 5. 服务端落点

鉴权与设备解析在 `http/auth.ts`（`isOwnerRequest` 区分主人钥匙与配对设备；`sourceAllowedForRequest` 处理公网隧道）；设备表与配对码在 `state/devices.ts`、`state/pairing.ts`；公网入口状态在 `state/public-access.ts`，探测在 `remote/probe.ts` 与 `http/remote.ts`；撤销编排在 `index.ts`（删钥匙 → 断连接 → 中止 run → 杀终端）；连接记录、审计与终端归属在 `state/connections.ts`、`ws/hub.ts`、`terminal/`。

## 6. 客户端与 UX

**远程连接页**（左侧主菜单）按「用户此刻要做什么」排序：

1. **连接状态**：一句话说明其他设备能不能打开 + 地址；打不开时只给当前状态对应的一个动作；Tailscale 已登录时给 `tailscale serve` 命令。
2. **配对设备**：顶部按钮打开弹窗，显示二维码、6 位配对码、倒计时与「换一个」。二维码内容为 `<origin>/pair?code=...&k=...`；secret 随配对码一起签发，公网入口开启时必须带它。6 位码供没有相机的浏览器手动输入，公网入口开启时不能单独使用。配对成功后弹窗以动效关闭并定位、闪烁新设备行，5 分钟到点显示「已过期」。二维码生成失败时提示重新生成，或手动输入配对码。
3. **已配对设备**（随 `devices_changed` 实时更新）：标签（可改名）、`在线`/`后台`/`最近在线 N 分钟前`、来源与身份、创建时间、撤销（二次确认）。`在线` 是「socket 在且页面在前台」，`后台` 是「socket 在但页面不在前台」；浏览器在 `onopen` 和 `visibilitychange` 时发 `client_state { visible }`。
4. **身份**分三级：tailnet 对端名 + OS > 来源地址 > User-Agent。UA 只在前两级都为空时补；UA 与 tailnet 冲突以 tailnet 为准；用户改过名字就保留名字。
5. **网络详情**：HTTP 兜底、Tailscale 状态、MagicDNS 与地址、HTTPS 探测、公网入口（已开启 / 无法检测 / 未开启，附 Funnel 命令）；标题在卡片外，宽屏常驻右栏、窄屏放在列表下方，始终展开；「重新检测」在标题旁。配对设备看不到。
6. **配对设备**只看到「这台设备」「已连接」和首选访问地址。App 里多两个动作：「更换服务器」回原生连接页，「退出这台设备」撤销自己的配对；App 随后回原生连接页重新扫码，浏览器回 `/pair`。撤销其他设备仍在电脑上。

**被拦截的页面（`TokenGate`）** 按来源分三种：桌面壳提示重启并给 `cat ~/.hermit-ai/token`；本机浏览器主路径是粘贴本机令牌，不显示配对入口；其他设备主路径是用手机 App 扫码，浏览器可点「用配对码连接」进入 `/pair` 手输 6 位码，或粘贴已有令牌。`/api/local` 还返回 `publicMode`：公网入口开启时，用 Mac 上的 MagicDNS 地址打开会被当成远程，页面提示改用 `http://localhost:<port>`。

**手机 App 的配对**由原生完成：扫码后 `POST /api/pair` 换令牌，写 Keystore / Keychain，再加载 `${origin}/`；原生存储失败时令牌只留在进程内存里，由 WebView 的桥在下一次 `saveToken` 重试写入，不再放进 URL。WebView 加载时以原生存储为权威，重配同一台服务器后旧 localStorage 令牌不会继续生效。移动桥 `loadToken`/`saveToken`/`clearToken` 的 origin 参数统一取 `web/src/serverBase.ts` 的 `serverOrigin()`（当前无覆盖字段即 `location.origin`，后续手机本地 UI 可显式提供）；桥契约本片不变。**浏览器配对页 `/pair`** 作兜底：带 `?code=`（含 `k`）的链接自动提交并写 localStorage；裸 `/pair` 提供 6 位码输入框；带裸 `code` 且浏览器已有令牌时先确认再替换。成功显示「已连接 · iPhone · Safari」→ 存令牌 → 跳 `/`；失败按稳定 code 提示，`pair_code_invalid` 要求重新生成，`pair_secret_required` 说明公网入口开启时 6 位码不能单独使用；`device_limit` 可在解除设备后重试；读完 query 立即 `replaceState`，`code` 和 `k` 都不留在地址栏。

**桌面端**不变：窗口加载 `127.0.0.1`（`APP_ORIGIN`，本地 UI 模式 preload 暴露可选 `serverOrigin` 供 Web 相对 URL 解析），继续用主人钥匙；主人钥匙不是可撤销设备，设备列表没有它的行。

## 7. 迁移与兼容

- `token` 文件照旧；其他机器必须重新配对，旧 `?token=` 链接在非本机来源一律 401。
- `?token=`、`?code=` 与 `?k=` 都由前端读取后立刻从 URL 抹掉。
- 没有公网入口时协议兼容旧的 `{code}` 请求；旧的 `?code=` 链接继续可用。开启公网入口后必须用带 `k` 的新二维码，旧链接会得到 `pair_secret_required`。
- 回滚：删掉 `devices.json` 等于撤销所有设备；本机令牌不受影响。

## 8. 测试

单元覆盖设备表增删改查、哈希不落明文、损坏文件 fail-closed，以及配对码过期/一码一用/错误上限/限流、公网 secret 缺失/错误不烧码；服务端覆盖配对成功、撤销后 401 且连接关闭、非主人调用管理接口 403、`/api/pair` 的来源/Host/Origin 约束、公网模式 `pair_secret_required`、探测失败仍签发带 secret 的码；手工走一遍「生成码 → 配对 → 出现在列表 → 撤销 → 断连」。

## 9. 已知边界

- **run / PTY 归属不是租户**：归属只决定撤销时停哪些 run、丢哪些排队消息；不做按设备资源隔离，协议里不带该字段。
- **URL 里的令牌**已从图片和 WebSocket 中去掉：图片用按附件 id 或文件 realpath/大小/mtime 签名的 URL（密钥由令牌派生，轮换即失效），WebSocket 用一次性 ticket。配对链接 `?token=` 仍是一次性交接，前端读完立即从地址栏抹掉；浏览器和旧版原生壳仍走这条路，新原生壳改为进程内暂存。新壳里 `?token=` 仍优先于 Keystore/Keychain 副本，所以点开一条同源的 `/?token=…` 链接会替换本机令牌（自伤 DoS，不泄露给第三方），后续可用桥能力位关闭。
- **`HERMIT_TOKEN` 环境下不能轮换**是既有行为；设备撤销不受影响。
- **dev 状态目录**：只要以 `HERMIT_OWNER=dev` 启动（`pnpm dev`、`dev:fast`、`pnpm -C server dev` 都如此），实例状态就落在 `~/.hermit-ai-dev`；只有显式设置 `HERMIT_STATE_DIR` 才会共用实例状态。设备表跟着 `STATE_DIR` 走，这里不额外加 owner 校验。
- 改名接口只返回脱敏视图；设备 id 生成时重试到唯一；配对限流按最近使用淘汰；开发壳的 `devToken()` 在无响应时重试（最长 10 秒）。
