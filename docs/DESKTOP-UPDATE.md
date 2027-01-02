# 桌面应用更新

桌面壳的自动更新：应用启动后在后台检查 GitHub Releases，发现新版本时在主侧栏底栏右侧
（「设置」对面）出现一个更新按钮。下载由用户触发，不静默下载；下载完成后主窗口弹出安装
确认，重启后展示自上次运行以来的更新内容。

## 状态与交互

`desktop/electron/updatePolicy.ts` 定义唯一的展示状态：

| phase | 主侧栏底栏 | 关于页 | 按钮 |
| --- | --- | --- | --- |
| `idle` | 隐藏 | 检查是否有新版本 | 检查更新 |
| `checking` | 隐藏 | 正在检查更新… | 检查中…（禁用） |
| `available` | 强调色圆点 | 发现新版本 vX | 下载更新 |
| `downloading` | 进度环 + N% | 正在下载更新… N% | 下载中…（禁用） |
| `verifying` | 进度环满圈 | 正在校验更新文件… | 校验中…（禁用） |
| `ready` | 成功色圆点 | vX 已下载，重启后生效 | 重启并更新（主按钮） |
| `installing` | 保持入口，无徽标 | 正在重启以完成更新… | 正在重启…（禁用） |
| `error` | 错误色圆点 | 按稳定错误码翻译 | 重试 / 重试下载 / 重试安装 |

- 主侧栏底栏的更新按钮只在 `available`、`downloading`、`verifying`、`installing`、`ready` 或 `error` 时出现；`idle` 和 `checking` 不占位。
- 下载完成不等于可安装：`electron-updater` 先校验归档，之后才进入 `ready`。进度到 100%
  仍显示「正在校验」。
- 自动检查失败保持安静（回到 `idle`，按 30 分钟起、最长 2 小时的退避重试）；只有用户主动
  检查失败才显示红色入口。
- 发现新版本后，后台轮询不会替换已有的下载或下载完成的包；只有用户再次主动检查才会。
- 版本比较是严格 semver，只向前更新；`allowDowngrade` 关闭，预发布版本不会覆盖正式版。

## 下载完成后的安装提示

下载与校验结束进入 `ready` 后，主窗口自动弹出确认窗，不需要用户再去找侧栏更新按钮：

- 确认窗只有「稍后」和「重启并更新」。文案声明只重启应用，运行中的会话和任务会继续；
  安装时不再额外弹「有任务在运行」的确认框。打包版普通退出（Cmd+Q、菜单退出）同样只退壳，
  不停 server；dev 壳的退出确认仍由 `pnpm dev` 的 server 归属规则处理。
- 「稍后」只关闭窗口；侧栏更新按钮与关于页的「重启并更新」重新打开同一窗。弹窗不会自动消失，
  窗口被隐藏到托盘再回来仍在。
- 只有主窗口弹；副窗口的侧栏更新按钮仍可点击，点击后同样打开该窗口自己的确认窗，不打断它当前
  内容。浏览器、手机与不带更新桥的旧壳没有这个入口。
- `ready` 不跨进程：退出应用但不安装时，下次启动重新检查并重新下载。
- 下载完成后后台轮询不会替换已就绪的包；用户此时重启安装的是已下载版本，重启后按该版本
  展示更新内容。再次主动检查才会改指向更新的版本。

## 安装与退出

安装由主进程负责，renderer 只能请求，不能指定 URL 或版本：

1. 置 `quitting` / `updateQuitting` 守卫，不调用 `server.stop()`；退出交接在 `before-quit` 中只 `server.detach('update')` 并写 `desktop_stopped(reason:'update')`，server 与运行中的会话/任务保持运行。
2. `autoUpdater.quitAndInstall(true, true)` 交给 Squirrel.Mac；成功后新 App 启动并附着到同一 server。新 App 并行准备自身 runtime（含便携 Node 运行时与构建目录；旧 Electron-only runtime 兼容读取），不立即重启；若自身 runtime 比运行中的 server 新则登记待切换（`runtime/upgrade.json` 的 `pending`），主窗口加载后发一次待切换通知，托盘提供「立即切换到新版本…」/重试。空闲时协调器自动切换，用户显式停止优先（保留 pending、不起新服务）；切换失败回滚旧服务（跨类型时可按旧布局 `launcher` 用 Electron 回退启动），回滚失败保留旧 runtime 与数据并弹不阻塞主进程的错误框（「启动服务」/「退出」）并保留重试/降级路径。旧 Electron runtime 与当前 portable node runtime 并存时，安装脚本只在运行中 server 的 `runtimeLauncher` 为 `electron` 或缺失时保留旧 App 备份；成功后旧 build 在保护外按宽限由 GC 回收。新旧 server 共享同一状态目录，任务数据不丢。
3. 安装同步抛错时恢复守卫并返回 `error`，server 未被触碰；Squirrel 在 `quitAndInstall()` 返回后才报告的异步失败经 `updater.reportError()` 落到 `installing → error`，同时释放守卫，用户可直接重试安装。取消/稍后不改 server 状态。回滚安装到较旧 App 时不会自动降级正在运行的较新 server；只有用户显式点托盘「降级到此版本…」且无待切换时才切回本 App 版本。

打包版要求应用位于 `/Applications`；从其他位置启动时先提示移动，不尝试原地替换。旧版本首次自动更新时仍可能走旧逻辑先停 server；升级到带 detach 的版本后，后续自动更新才只重启应用。

监督模式（`HERMIT_SUPERVISOR` 启用）下这几条语义不变，但作用对象是整个监督栈：打包壳仍经 `launchCommand` 以 `--role=supervisor` 拉起，默认未设 `HERMIT_SUPERVISOR` 时仍回退旧单进程；新壳附着、健康检查与停止标记核对都以 Supervisor 的 `server.json`/`/api/health` 为准，退出、应用内更新与 SIGTERM 仍只 `detach`，Supervisor 与 API 及其中的会话/任务继续运行。整栈停止（显式停止、升级切换 stop、信号回退）由 Supervisor 协调：先排空并停止 API 子进程，再退出自身并写停止标记与 `server.stop.json`；壳看到匹配标记进入停止态，不自动重启。旧壳 0.2.4 不识别 Supervisor 角色，只把它当普通 server 附着与停止；当确认没有已附着的 0.2.4 旧壳在线时，升级切换路径可用 `intent:'switch'` 停止旧栈，随后新壳以自身运行时为锚点拉起 Supervisor，锚点引导与旧壳在线时的普通停止边界见 [DESKTOP-REMOTE.md](DESKTOP-REMOTE.md#进程生命周期) 与 [OPERATIONS.md](OPERATIONS.md#监督模式supervisor-与-api)。P2a 只验证 Supervisor 入口、附着、停止与旧壳边界，完整的自动更新切换流程与旧壳锚点引导归后续阶段（P3）。

角色布局开关（`HERMIT_ROLE_LAYOUT`，F4a）打开时，stage/归档/安装/升级会写出发布锚点（旧布局 + `.hermit-release.json`）与 `runtime/api|web|runner`、`runtime/roles/{deps,node}`；`upgrade.json` 仍只写单段锚点 `runtimeDir` 与既有字段（`buildKey=releaseBuildKey`），schema 不增，Supervisor/协调器切换与角色目录采用归后续阶段；旧版壳读写这些已知字段保持兼容。角色目录不写入 `upgrade.json`（只保留单段 `runtimeDir` 锚点与既有字段）；`upgrade.json` 仍由桌面/CLI 协调器写、Supervisor 只读，`activeRelease`/`rollbackTarget` 只从上一轮 `runtime/supervisor.json` 沿用、不写新字段，P2b 的 `api.rollbackTarget` 不写入、清空或切流（归 P3）。回滚配对保护依赖 `runtime/.locks/gc.lock`：目标有效且 F4a 开时 Supervisor 启动即长期持有该锁，防止 F4a 角色布局 GC 回收回滚锚点；该保护只对新 GC 生效，旧 0.2.4 GC 不识别 `rollbackTarget`，活锁时跳过，Supervisor 被 SIGKILL 留下死锁或正常释放锁后会回收并删除仅由 `rollbackTarget` 保护的锚点（残余窗口见 [OPERATIONS.md](OPERATIONS.md#旧运行时回收gc)）。升级/回滚前确认没有 0.2.4 旧壳或旧 CLI 在线。

## 更新内容

重启进入新版本后，主窗口自动展示 `(lastSeenVersion, currentVersion]` 区间内每个版本的
变更；跨过多个版本时按版本从新到旧聚合，PATCH 版本也展示。

- 内容来自随包发布的 `CHANGELOG.md`（`extraResources` → `Contents/Resources/CHANGELOG.md`），
  离线可用，且与真正安装的二进制一致；不读 Release notes，也不额外维护 notes JSON。
- 解析 Keep a Changelog 的 `## [x.y.z] - date` 段落；`[Unreleased]` 与空段落跳过。版本比较
  与更新检查共用 `updatePolicy.ts` 的严格 semver。
- 基线 `lastSeenVersion` 存在 `~/.hermit-ai/update-state.json`，由主进程读写，窗口本地不
  持久化。用户关闭弹窗时写入当前版本；区间为空或 changelog 不可读时也推进基线，避免每次
  启动重复读取。
- 首次安装（无状态文件）只写入当前版本作为基线，不弹窗。
- 只有主窗口请求；副窗口既不展示也不推进基线。
- 发版时必须为当前版本写 `CHANGELOG.md` 段落，否则升级后没有内容可展示，且基线已经推进，
  之后补写也不会再弹。段落由人审阅后写入，`pnpm release` 只生成草稿；`--continue` 遇到缺
  段落或空段落会拒绝提交。

## Feed

公开仓库的 Releases 是唯一更新源：

```text
https://github.com/<owner>/<repo>/releases/latest/download/latest-mac.yml
https://github.com/<owner>/<repo>/releases/download/v<version>/Hermit-<version>-<arch>-mac.zip
https://github.com/<owner>/<repo>/releases/download/v<version>/Hermit-<version>-<arch>-mac.zip.blockmap
```

- `desktop/update-feed.mjs` 是仓库与 feed 基址的唯一事实源；`desktop/app-update.yml` 随应用
  签名发布，`dist.mjs` 在打包前校验两者一致。
- 清单本身从稳定的 `latest/download/latest-mac.yml` 读取；清单里的 `files[].url` 是带版本的
  绝对地址。electron-updater 通过「把新版本替换成旧版本」定位旧 blockmap，只有路径带版本
  时结果才会落在旧 Release 目录；相对文件名会回到 latest 前缀，差分下载退化为全量。
- 清单由 `desktop/scripts/update-manifest.mjs` 合并两个架构的元数据生成。
- 归档文件名必须含架构：`MacUpdater` 用文件名里的 `arm64` 区分 Apple Silicon 与 Intel。
- 第一个安装的版本没有本地缓存，第一次更新是全量下载；之后 electron-updater 优先用缓存
  的 blockmap，缓存缺失时按带版本的路径向旧 Release 取 blockmap，走差分下载。

## 发版

版本号仍由根 `package.json` 决定；发布流程（校验、构建、打 tag、上传）见
[OPERATIONS.md §5](OPERATIONS.md#5-版本与发版)。下面只说明更新链路依赖的产物。

`pnpm release` 不再自动补 CHANGELOG 段落：准备阶段缺少时只按提交生成草稿到 `tmp/`，最终段落
由人审阅后写进 `CHANGELOG.md`，`--continue` 才发现缺段落或空段落并拒绝提交。段落随应用打包，
是重启后「更新内容」的唯一来源，也是 Release 说明的来源；缺少段落时升级后不展示内容，且
基线会推进到新版本。

构建产物在 `desktop/dist/`：

- `Hermit-<version>-arm64.dmg` / `Hermit-<version>-x64.dmg`：给人下载安装。
- `Hermit-<version>-arm64-mac.zip` / `Hermit-<version>-x64-mac.zip`：Squirrel.Mac 的更新包。
- 对应 `.blockmap`：差分下载用。
- `latest-mac.yml`：两个架构合并后的更新清单。
- `SHA256SUMS.txt`：两份 dmg、两份 zip 与 `latest-mac.yml` 的 sha256，发版时自动生成并上传；
  供手动下载和包管理器核对，自动更新不读它。

zip 在 app 完成签名与公证（staple）之后生成，所以解压后的应用带着公证票据；不要改成让
electron-builder 预先打 zip，否则会发布未 staple 的副本。

两个架构的 zip 都必须上传；缺一个时另一个架构的客户端会拿不到可用文件（清单生成会打印
警告）。`latest/download/` 只在 Release 勾选 latest 后指向它。旧的 Release 不要删除：差分
下载要从旧 tag 取 blockmap。

## 本机验收

只验证界面与状态流转时，未打包的 dev 壳支持固定 fixture：

```bash
HERMIT_UPDATE_MOCK=available pnpm desktop:dev   # 发现新版本
HERMIT_UPDATE_MOCK=ready     pnpm desktop:dev   # 直接可重启
HERMIT_UPDATE_MOCK=error     pnpm desktop:dev   # 检查失败
```

mock 只在 `app.isPackaged === false` 时生效；打包版即使误带环境变量也不会进入这个分支。
未打包的壳不参与真实更新，`HERMIT_UPDATE_URL` 对它无效，会直接停在 `idle`。

重启后的「更新内容」在未打包壳里直接读仓库根的 `CHANGELOG.md`。用隔离的状态目录验收，
不会碰到真实的 `~/.hermit-ai`：

```bash
HERMIT_DESKTOP_HOME=/tmp/hermit-whatsnew pnpm desktop:dev          # 首装：只写基线，不弹窗
# 退出后把基线改成更旧的版本，再启动：
printf '{"lastSeenVersion":"0.0.1"}\n' > /tmp/hermit-whatsnew/update-state.json
HERMIT_DESKTOP_HOME=/tmp/hermit-whatsnew pnpm desktop:dev          # 应弹出 0.1.0 的更新内容
```

关闭弹窗后 `update-state.json` 的 `lastSeenVersion` 应变为当前版本；再次启动不再展示。

需要走真实的检查、下载与安装时，用打包版加本地静态 feed。先安装版本 N，再把版本 N+1
构建到本地 feed（不安装 N+1）：

```bash
pnpm desktop:dist:arm64 && pnpm desktop:install   # 先装 N
pnpm version:set 0.2.1 && pnpm desktop:dist:arm64 # 构建 N+1
rm -rf /tmp/hermit-feed && mkdir -p /tmp/hermit-feed
cp desktop/dist/update-mac-*.json desktop/dist/Hermit-*-mac.zip* /tmp/hermit-feed/
node desktop/scripts/update-manifest.mjs --dist=/tmp/hermit-feed --asset-base=http://127.0.0.1:8799/
python3 -m http.server 8799 --directory /tmp/hermit-feed
HERMIT_UPDATE_URL=http://127.0.0.1:8799/ /Applications/Hermit.app/Contents/MacOS/Hermit
```

`--asset-base` 把清单里的 `files[].url` 改写成同一个本地地址；默认仍是 GitHub Release。
`HERMIT_UPDATE_URL` 只接受 HTTPS，或回环地址上的 HTTP；其他明文地址会被忽略并写入
`~/.hermit-ai/logs/updater.log`。安装要求 App 位于「应用程序」，且 N 与 N+1 由同一个
Developer ID 证书签名；没有证书时只能验证到下载与校验完成，安装会在 Squirrel 校验签名时失败。
验收完记得把版本号改回去。

隔离验收（不碰正式 `~/.hermit-ai` 与 `/Applications/Hermit.app`）用临时 `--app-path` 安装 App，并传
`HERMIT_DESKTOP_HOME` / `HERMIT_DESKTOP_PORT` / `HERMIT_DESKTOP_USER_DATA` 等隔离变量启动旧壳；
更新安装前后核对 `server.json` 的 `serverPid` 不变、`desktop.log` 的 `server_attach(mode:'adopted', serverPort, appVersion)` 与 `desktop_stopped(reason:'update'|'quit')`。真实 Squirrel 替换需要可用的 feed 与签名一致的 N/N+1，无法在隔离目录复现时在报告写明未验证项。

## 安全边界

- 更新检查、下载、安装全部在主进程；renderer 的 IPC 只接受 `get / check / download /
  install` 四个更新动作，并经过 `trustedSender`。更新内容只接受 `whats-new-get` /
  `whats-new-dismiss`，还要求调用方是主窗口。
- 归档由 electron-updater 校验 `sha512`；应用本身由 Developer ID 签名并公证。
- 不信任清单里的任意 URL：feed 基址来自签名内的 `app-update.yml`，临时覆盖只允许 HTTPS 或
  回环 HTTP。
- 检查失败与安装失败使用稳定错误码（`UpdateErrorCode`），文案在 `web/src/i18n/desktop-update.ts`
  翻译；服务端错误码同一模式。

## 文件

| 文件 | 职责 |
| --- | --- |
| `desktop/electron/updatePolicy.ts` | 状态、错误分类、semver、进度与重试的纯策略 |
| `desktop/electron/updateCoordinator.ts` | 状态机、单飞、generation 防陈旧、广播 |
| `desktop/electron/updater.ts` | electron-updater 适配器、feed 解析、日志 |
| `desktop/electron/updateMock.ts` | 未打包 dev 壳的固定状态 |
| `desktop/electron/whatsNew.ts` | changelog 解析、区间选择、基线读写 |
| `desktop/electron/main.ts` | 安装/退出交接、IPC、主窗口判定、更新内容缓存 |
| `web/src/state/desktopUpdate.ts` | renderer 快照与动作 |
| `web/src/state/updatePrompt.ts` | 安装确认窗的窗口本地开关 |
| `web/src/components/UpdateReadyDialog.tsx` | 下载完成后的安装确认 |
| `web/src/components/WhatsNewDialog.tsx` | 重启后的更新内容 |
| `web/src/i18n/desktop-update.ts` | 侧栏更新按钮提示、关于页描述与按钮文案 |
| `desktop/scripts/dist.mjs` | notarize 后生成 zip 与 blockmap |
| `desktop/scripts/update-manifest.mjs` | 合并 `latest-mac.yml` |

## 限制

- 目前只有 macOS 桌面壳有更新；Windows / Linux 未验证。
- 应用必须位于 `/Applications` 才能安装。
- 旧无 `node/` 的 Electron runtime 兼容运行与回滚，但系统服务托管只用于 portable node runtime；回滚/降级到 Electron-only layout 由桌面壳直接启动（服务托管需等下次升级回 node runtime），CLI 显式切换返回 `service_target_incompatible`。旧 App 回滚安装后旧壳按原有方式忽略新字段并使用 Electron 启动。
- 首个版本之后的第一次更新是全量下载；差分下载从第二次更新开始生效。
- ad-hoc 签名的本地构建仍会显示更新入口；安装会在 Squirrel 校验签名时失败。公开版本必须用
  同一个 Developer ID 证书签名。
