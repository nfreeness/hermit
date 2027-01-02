# 手机 App

手机 App 是 server 提供的那份 web 的原生薄壳，不打包第二套 UI。壳只补浏览器做不了的部分：扫码配对、按 origin 的令牌存储、返回、回前台探活、文件选择、外链和系统栏安全区。远程 UI 仍随 server 更新。本片手机仍从 server 加载 UI，不改 `HermitMobileBridge` 契约或两端原生壳；`web/src/serverBase.ts` 只读取可选的 `hermitMobile.serverOrigin`（存在且合法才用），当前壳没有该字段，回退 `location.origin`。

Android 与 iOS 都已有可用构建，两端共用 `web/src/mobile.ts` 的桥契约。

正式版和 dev 版是两个独立 App（`dev.hermitai.hermit` / `dev.hermitai.hermit.dev`），可以同时安装：名称、图标和服务器约定都不同，和桌面壳的 Hermit / Hermit Dev 一致。两端 App 都只是 server 下发 web 的薄壳，不打包第二套 UI。

## 0. 职责边界

- **共用 Web**（`web/`）：业务界面、状态、样式和手机壳 `MobileShell`。iOS/Android 加载的是 server 下发的同一份 `web/dist`，手机浏览器与原生 App 共用这套布局。
- **原生壳**（`app/ios`、`app/android`）：只补浏览器做不到的能力，见第 4 节；不复制页面、列表、表单或业务逻辑。
- **协议兼容**：手机换取的是 server 下发的同一份 Web，Web 更新随 server 生效。独立前端接入 server 时，增量列表（`compact=1` + `POST /api/sessions/changes`）与按会话流（`client_state.viewingOnly` + 处理 `run_snapshot`）是可选协议：不使用时仍拿完整列表与全部帧。`hello`/`run_snapshot` 的 run 快照回放内容按帧预算有界，裁剪时带可选 `truncated: true`；旧客户端忽略未知字段仍可连接，完整活动状态通过 `run_resync` 获取。
- **macOS 桌面壳**（`desktop/`）：窗口、托盘、通知、角标与本地 server 生命周期，和手机壳无关。
- **server**（`server/`）：执行、会话、权限和广播；原生壳不直接跑 Claude。

改一处功能时的落点：

1. 界面、状态、交互 → `web/`。
2. 手机布局差异 → `MobileShell` + `mobile-shell.css`；不要为 iOS/Android 各写一套。
3. 相机、钥匙串、系统返回、回前台、文件选择、安全区、状态栏主题 → 桥 + `app/ios` / `app/android`。
4. 只有 macOS 窗口/托盘/通知/角标 → `desktop/`。
5. 桥契约变更 → 同时改 `web/src/mobile.ts`、两端原生实现和本文第 4 节。

## 1. 工程与命令

```
app/android/
  gradle.mjs                  # 补齐 JAVA_HOME / ANDROID_HOME 后跑 gradlew
  app/src/main/java/com/hermit/app/
    MainActivity.kt           # WebView、桥、导航、返回、resume、文件选择、insets/IME
    ConnectActivity.kt        # 原生未连接页：扫码 / 重试 / 原生配对
    ScannerActivity.kt        # CameraX + ZXing（含相册兜底）
    QrAnalyzer.kt
    SecureStore.kt            # profiles + Keystore 令牌
    ServerCheck.kt            # /api/pair 与 /api/local、origin 与配对链接解析
    Ui.kt                     # edge-to-edge、安全区、基础控件样式
  app/src/main/res/
    values/strings.xml        # 原生文案（zh-CN，默认回退）
    values-en/strings.xml     # 英文
    values-b+zh+Hant/strings.xml # 繁体中文（zh-TW / zh-HK）
app/ios/
  project.yml                 # XcodeGen spec；Hermit.xcodeproj 是生成物，不入库
  Info.plist                  # 相机/局域网用途、启动画面、iPad 方向
  Sources/
    AppDelegate.swift         # AppDelegate + AppRouter（Connect / WebView 根切换）
    WebViewController.swift   # WKWebView、桥、导航、resume、文件选择、insets
    ConnectViewController.swift # 原生未连接页：扫码 / 重试 / 原生配对
    ScannerViewController.swift # AVFoundation（含相册兜底）
    SecureStore.swift         # profiles + Keychain 令牌
    ServerCheck.swift         # /api/pair 与 /api/local、origin 与配对链接解析
    Ui.swift                  # 颜色与基础控件
  UITests/HermitUITests.swift # 真机连接与扫码冒烟（XCUITest）
  Resources/Assets.xcassets   # AppIcon、启动图、logo
  Resources/{en,zh-Hans,zh-Hant}.lproj/
    Localizable.strings       # 原生文案；InfoPlist.strings 放权限说明

```

```bash
pnpm app:android          # assembleProdDebug
pnpm app:android:dev      # assembleDevDebug
pnpm app:android:install  # installProdDebug（adb 设备需已连接）
pnpm app:android:dev:install
pnpm app:apk              # 两个已签名 Release APK，收集到 artifacts/mobile/
pnpm app:apk:prod
pnpm app:apk:dev

pnpm app:ios:gen          # xcodegen generate
pnpm app:ios              # 正式版真机 Debug 构建（自动签名）
pnpm app:ios:dev          # dev 版真机 Debug 构建
pnpm app:ios:ipa          # 两个 Development 签名 .ipa（artifacts/mobile/）
pnpm app:ios:ipa:prod
pnpm app:ios:ipa:dev
pnpm app:ios:sim          # 模拟器构建（无签名）
pnpm app:ios:sim:dev
```

`gradle.mjs` 在未设置 `JAVA_HOME` / `ANDROID_HOME` 时回退到 `/usr/libexec/java_home -v 21`、Homebrew JDK 和常见 SDK 路径。Android 构建需要 JDK 21 和 Android SDK Platform 37（AGP 9.5.1、compileSdk 37）。Release 用本机 `app/android/keystore.properties`（已 gitignore）签名；文件不存在时产物保持未签名，外部贡献者仍可编译。两个 flavor 的产物在 `app/build/outputs/apk/{prod,dev}/release/`，`collect-apks.mjs` 负责复制到 `artifacts/mobile/`。

iOS 需要 XcodeGen 2.46+；bundle id 为 `dev.hermitai.hermit` / `dev.hermitai.hermit.dev`。`Hermit.xcodeproj` 由 `pnpm app:ios:gen` 生成，不提交。Team ID 不写入仓库：`app/ios/build.mjs` 依次从 `DEVELOPMENT_TEAM`、已生成工程和本机 Apple Development 证书推导，再传给 `xcodebuild`。真机安装可用 Xcode，或 `xcrun devicectl device install app --device <UDID> <Hermit.app>`。UITests 需要先在设备上允许 UI Automation（首次要输入设备密码）。

### 图标与启动画面

三端共用一套几何，基准是 `desktop/build/icon.png`：H 的宽 51.6%、高 62.3%，横条宽 16.75%、间隙 18.1%，中心色块 17.7% × 17.0%，都相对 tile（或满画布）计算。圆角由各系统决定：Android 交给 launcher mask，iOS 由系统裁圆角，桌面版自己画。改图标时以这组比例为准，不要只在某一端微调间距。

Dev 版沿用桌面 `desktop/assets/dock-dev.png` 的橙色 DEV 横条，不另画一套：iOS 用 `AppIconDev.appiconset`，连接页 logo 用 `LogoDarkDev`；Android 在 `app/src/dev/res/` 覆盖 legacy 方图/圆图、adaptive foreground、`ic_brand_mark` 和 `ic_splash_icon`。adaptive foreground 把整个 dev tile 缩进 72dp 安全区，H 的比例与正式版一致；DEV 横条随 tile 一起落在安全区内，避免被圆形 mask 裁掉。

- Android 自适应图标：`mipmap-anydpi-v26/ic_launcher.xml`，background 是满画布的 `#2b2a27`，foreground 的 H 按上面比例落在 **72dp 可见区**（108dp 画布减去四周 18dp），不贴上下边缘；另外提供 monochrome 层，支持 Android 13+ 主题图标。
- 不在 foreground 里预渲染圆角牌、边框或阴影；形状交给 launcher 的 mask。legacy/round PNG 用同一比例重新生成（方图圆角 22%，round 为圆形），只作为老 launcher 的回退。
- `Theme.Hermit.Starting`：pre-31 用 `windowBackground` 的 layer-list（纸色 + 96dp 品牌 mark）；API 31+ 的 `windowSplashScreenAnimatedIcon` 用 `ic_splash_icon`，把 108dp 的品牌 mark 绕中心缩到 1/3。系统按 288dp 渲染该层，1/3 正好得到 88.9dp 的圆角牌面。不要设 `windowSplashScreenIconBackgroundColor`：AOSP 画成 160dp 圆形，华为画成同尺寸方形，那个方块曾经就是开屏第一帧；不设时图标按 192dp 圆形可见区裁切，远大于这块牌面。
- iOS `AppIcon` 是 1024 全画布：深色 `#2b2a27` + 纸色 H + salmon 中心，无 alpha；不预渲染圆角牌或黑色外框，圆角由系统裁。
- iOS 启动图 `LaunchLogo` 是不透明纸色 `#f2f2ed` 背景 + 深色圆角 tile + H，尺寸 96/192/288；Connect 页的 `LogoDark` 反过来是纸色 tile、H 镂空、外部透明。两者都用同一套 tile / H 比例。
- 系统 splash 之后的 App 内 splash 不再显示 logo：只有居中的 `Hermit` 字样，窗口出现即开始 200ms 淡入并上移 6dp，避免名字动画与 `pageReady` 的整层淡出叠在一起。系统 splash 淡出时 logo 随之消失、名字出现，同一块 logo 不会在两屏重复。Android 叠在 WebView 上，iOS 由 `WebViewController.buildSplash()` 叠在 WKWebView 上；WebView 背景都是纸色，避免加载期间黑屏。
- iOS 的 `UILaunchScreen` 把 `LaunchLogo` 放在屏幕中心；App 内 splash 只把 `Hermit` 字样约束到容器中心，不再放 logo。
- 网页首次 React 提交后（`main.tsx` 用 `flushSync` 渲染，再等两帧）调用桥的 `pageReady`，原生收到后 220ms 淡出；6 秒兜底，加载失败立即隐藏。
- 状态栏/导航栏图标初始为深色（纸色背景），web 主题确定后由 `setTheme` 切换。

## 1.1 原生文案与语言

原生壳只负责浏览器做不到的界面（未连接页、扫码、错误层、系统对话框），这些文案跟**系统语言**走，不读 Web 设置里的界面语言，也不走 `hermit:set-locale`；进入 WebView 后的界面语言仍由 `detectLocale()` 决定。

Web 设置里的语言、外观、详细程度、通知和数字键目标都是**设备级**（`localStorage`，每个 origin 独立），手机和桌面互不影响；原生壳文案的语言与 Web 界面语言也互相独立。通知能力按 Web 的实际投递路径检测：当前桥没有 `notify`，因此手机设置页不显示「系统通知」，测试按钮只播放提示音，不申请浏览器权限。`notificationCapability()` 以桥方法为判据；增加 `notify` 时必须同时把 `notifyEvent` / `sendTestNotification` 接到该桥，只加桥方法不会改变设置页。服务端切换仍是单 server：Android 重新配对会清理其他 profile 与令牌，iOS 保留记录但 Web 没有切换入口。

- 语言集合与 Web 一致：en / zh-CN（源语言，也是其他语言的默认回退）/ zh-TW。
- Android：文案在 `app/src/main/res/values/strings.xml`（zh-CN），`values-en/`、`values-b+zh+Hant/` 各一份；Kotlin 里不写中文字面量，参数用 `getString(R.string.x, arg)`。新增文案必须同时补三个文件。繁体用 BCP 47 限定符覆盖 zh-TW 与 zh-HK/zh-MO，`values-zh-rTW` 匹配不到香港设备。
- iOS：文案在 `Resources/{en,zh-Hans,zh-Hant}.lproj/Localizable.strings`，权限说明在各自的 `InfoPlist.strings`；Swift 里统一 `NSLocalizedString("key", comment:)`。`project.yml` 的 `developmentLanguage` 是 zh-Hans，XcodeGen 会把 `.lproj` 打成 variant group。
- 繁体按台湾用语（伺服器、專案、工作階段、終端機、裝置、資料夾、權杖），不做简繁机械转换。
- UITest 用 `connect.scan`、`connect.retry`、`scanner.close`、`scanner.library` 等 accessibility identifier 定位控件，不按当前语言下的标题查找；模拟器语言可以任意切换。

## 2. 连接与配对

1. 启动主 WebView。没有 active profile、或 active profile 没有令牌时，转到原生连接页（Android `ConnectActivity`，iOS `ConnectViewController`）：只有扫码按钮；连接失败且可重试时出现「重试」。不再提供地址输入或配对码输入。
2. 扫码读取 `${origin}/pair?code=NNNNNN`；公网入口开启时链接还带 `k=<secret>`。两端 `parsePairTarget` 都要求严格的 6 位 ASCII 数字和 base64url secret。相册选择是扫码的兜底（Android ZXing 解码图片，iOS CoreImage `CIDetector`），识别失败留在扫码页提示。
3. 原生直接 `POST /api/pair` 换令牌，不再加载 web 的 `/pair` 页面：正式版 Release 只接受 HTTPS 且只连 443 入口；dev 版（含 Release）接受 HTTPS 和局域网 HTTP，不限端口；Debug 构建始终允许 HTTP。新 MagicDNS 首次 403 会重试一次。超时、网络错误和 5xx 显示「重试」；`pair_code_invalid`、`pair_secret_required`、`device_limit` 提示重新扫码；其余错误码由客户端按稳定 code 本地化，不显示服务端原文。
4. 配对成功：原生把令牌写 Keystore / Keychain，profile 标为 paired 并设为 active，然后加载 `${origin}/`。原生存储失败时，令牌暂存在进程内存里，WebView 首次 `loadToken` 会拿到它，下一次 `saveToken` 再重试写入；新壳不再把令牌放进 URL。`?token=` 仍供浏览器和旧壳使用，且优先级最高。冷启动不再经过 `/pair`。即使配对进行中用户取消，返回的成功结果也会先写入原生存储（服务端已创建设备并作废配对码），只跳过导航。
5. 冷启动：document-start 注入桥（WebView 不支持时退回 page-start）→ `main.tsx` 在原生壳中先等桥最多 2 秒 → 本次加载没有 `?token=` 时 `loadToken(serverOrigin())`（无覆盖字段时即 `location.origin`）→ `setToken` 覆盖 localStorage → 正常渲染 App。URL 上的 `?token=` 在任何 await 之前被摘掉，并优先于原生副本：旧壳在 Keystore 失败时只有 URL 里带着新令牌。原生存储是权威，重配同一台服务器后旧令牌不会继续生效。不使用 `?token=` 时不清除原生令牌。
6. Web 的 `/pair` 只服务浏览器：打开带 code 的链接时自动提交并写 localStorage；裸 `/pair` 提供 6 位码输入框；带裸 code 且浏览器已有令牌时先确认再替换。4002（设备撤销）时主 socket 在 App 里打开原生连接页、浏览器回到 `/pair`；终端 socket 两条路径都回 `/pair`；`setToken('')` 会同步清掉原生令牌。
7. 退出这台设备后手机没有令牌，下一次冷启动回到原生连接页，必须重新扫码。当前 UI 只保留一台服务器，换服务器即替换，成功配对后旧 profile 和令牌会被删除。

## 3. 令牌与 profile

- profile 列表：Android 在 `SharedPreferences`，iOS 在 `UserDefaults`（键 `servers`）。两端 JSON 形状一致。
- 令牌单独按 origin 存：Android 用 Keystore 的 AES-256-GCM（密钥不可导出）；iOS 用 Keychain generic password，service 由当前 bundle id 加 `.token` 派生、account 为 origin、`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`。
- Android `allowBackup=false`；iOS 令牌不进 iCloud Keychain（`ThisDeviceOnly`）。
- 一个 origin 一条令牌；切换服务器只注入 active profile 的令牌。当前 UI 只暴露一台服务器：Android `saveToken` 成功后会删除其他 profile 和令牌；iOS 不删，历史记录保留但 Web 没有切换入口。迁移遇到归一后相同的 origin 时保留第一个 profile，合并 `active`/`paired`/`label`；规范键上已有的令牌优先，只有规范键为空时才从第一个持令牌的重复项复制。

## 4. 桥契约

网页通过 `window.hermitMobile` 能力检测；没有桥时所有适配都是 no-op，浏览器/PWA 行为不变。

桥方法：`loadToken`、`saveToken`、`clearToken`、`listServers`、`setActiveServer`、`removeServer`、`openConnect`、`openExternal`、`scanPairingCode`、`setTheme`、`pageReady`、`onResume`、`ping`。`setTheme(dark, background)` 的 `dark` 取实际表面基调 `data-theme-tone`（不是 light/dark 模式），`background` 是页面当前的 `--bg` 解析色；Android 壳用它绘制 WebView 背后的底色，iOS 只使用 `dark`。契约在家族 CSS 就位后随 `hermit:appearance` 再次同步。

安全边界：

- 桥脚本只在主框架安装（`window.top === window`），document-start 只对 active origin 生效。
- Android：`HermitNative` 的 Java 对象对所有 frame 可见，因此每次调用都带一个只存在于主框架脚本里的随机 secret；跨域 iframe 拿不到它。
- iOS：`WKUserScript` 在 document-start 只注入主框架，脚本自己校验 `location.origin`；`WKScriptMessageHandler` 再校验 `message.frameInfo.isMainFrame`、`WKSecurityOrigin`、secret 和当前页面 URL。注意 WebKit 对默认端口（443/80）的 `securityOrigin.port` 报 0，判定时要把它当作默认端口。
- 原生对每个方法校验当前主页面 origin 必须是 active profile origin；`loadToken` 还要求请求的 origin 与 active origin 一致。
- origin 进入壳前统一成 WHATWG 规范形：scheme/host 小写、默认端口（443/80）去掉、IPv4 必须是严格四段、数字尾标签与 `%`/非 ASCII 拒绝；IPv6 必须已是规范形，存储和加载带方括号，比较用去方括号的规范形。不能只依赖 `URL.host`/`Uri.getHost()`：Foundation 不归一 IPv6，Android 的宽松解析会把裸 IPv6 拆成别的主机。启动时先归一旧 profile 并搬移令牌键，归一等价但写法不同的 origin 会合并。
- Android 的外部 Intent 不能指定 URL：导出的启动 Activity 只认布尔 `EXTRA_RELOAD`；带该值的 Intent（任意应用均可发送）最多触发一次「重读 active profile 并加载 `$origin/`」，不带则不触发加载，也不会采用 Intent 里的任何地址。
- iOS 的 message handler 用弱引用代理挂到 `WKUserContentController`，避免 `userContentController` 强引用 controller、换服务器后旧 WebView 不释放。
- 不新增 `onBack`。返回由原生 `canGoBack()` / `goBack()`（Android）或 `allowsBackForwardNavigationGestures`（iOS）触发现有的 history/popstate。Android 换服务器时清空 WebView 历史，否则返回会载入旧 origin 的页面并被拦截恢复逻辑反复重载。

## 5. Web 适配

- `web/src/mobile.ts`：桥类型、能力检测、令牌镜像、原生 Connect、主题同步。
- `main.tsx`：先摘掉 URL 上的 `?token=`（在任何 await 之前），原生壳按 UA 判定后等桥最多 2 秒，用一次等待到的桥取原生令牌；URL 令牌优先，其次原生副本。首帧前 `flushSync` 提交首棵 React 树后调 `pageReady`；安装 `hermit:appearance` → `setTheme`。
- `api.ts`：`setToken` 成功/清空时同步原生，覆盖配对、粘贴令牌、撤销三条路径。
- `PairPage`：浏览器兜底页。带 `code` 的链接（含 `k`）自动提交并写 localStorage；裸 `/pair` 提供 6 位码输入框。App 不会加载这个页面，App 的配对由原生 `ServerCheck.pair` 完成。
- `TokenGate`：App 模式显示扫码入口，调原生 `openConnect`；浏览器远程模式提示用手机 App 扫码，不再显示配对入口。
- `PhonePanel`：App 模式下增加「更换服务器」（进入同一个原生未连接页）和「退出这台设备」（撤销自己的配对令牌，随后 App 回原生连接页、浏览器回 `/pair`）。退出只影响本机：服务端 `mayRevokeDevice` 只允许配对设备删除自己的 id，删除其他设备仍是主人操作。先清 localStorage 与原生令牌（等待 Keychain/Keystore 删除完成再跳转，避免冷启动把已撤销的令牌恢复回来）；请求失败时关闭确认框，把错误显示在卡片里。
- `ws.ts` / `useTerminalSocket.ts`：主聊天连接由共享 `connectionController` 驱动，监听原生 `hermit:resume`（与桌面壳归一化唤醒同一事件），每次恢复立即单飞探活 `ping{t}`，只有匹配的 `pong` 确认存活，2.5s deadline 到期替换 socket；断线期间输入框仍可写，动作入口不发帧并给反馈，状态条复用桌面同一组件；服务端对隐藏连接给 5 分钟有界宽限，隐藏即非 viewer/未读语义不变。终端 socket 只接归一化 `hermit:resume` 唤醒，保留自己的 5 秒 ping 探活，不重构协议。换票时自动发送 `clientDescriptor()`（每标签页 `clientId`、`app` 与桌面壳可选的 `appVersion`；App 模式经移动桥识别 `ios`/`android`，桥带 `appVersion` 时一并上报），只用于服务端连接日志，移动桥契约不变。
- **远端界面更新**：手机 App 在启动、回前台（`hermit:resume` / visibilitychange）、`pageshow`/`online` 和主 socket 重连时，用 `fetch('/index.html', { cache: 'no-store' })` 比较服务端与当前页面的 `/assets/*` 集合——比较整个资源集合而不是入口 JS，CSS-only 重建也能发现。发现不同后弹一次 toast，带「刷新」；关掉后设置页的「刷新页面」行显示「有新版本」。刷新就是 `location.reload()`。只在原生壳里启用：浏览器有自己的刷新入口，桌面壳的 Web 随 App 打包；检查是事件驱动，没有轮询。
- `components/ui/Dialog.tsx`：遮罩与面板 `createPortal` 到 `document.body`。手机壳的四页在同一条 `translate3d` 滑轨上，留在原树的 `position: fixed` 会以滑轨列为包含块，弹窗被推到屏幕外。
- server `describeUserAgent`：识别 UA 末尾的 `HermitApp/<version>`；配对和每次连接都从**完整** UA 解析出 `platform` / `browser` 存进设备记录，列表只读这两个字段。落盘的 `userAgent` 只为诊断而截断，不能当身份来源——安卓 WebView 的 UA 恰好会在 160 字符处切掉末尾的 app 标识。

## 6. 标题栏、挖孔屏与安全区

- `MainActivity` 使用 edge-to-edge：`setDecorFitsSystemWindows(false)`，状态栏/导航栏透明，`layoutInDisplayCutoutMode=shortEdges`。
- iOS 的 `WKWebView` 也贴满窗口，`env(safe-area-inset-*)` 本身就有值（iPad 横屏实测 24/0/25/0）；两端仍把 `safeAreaInsets` 换算成 CSS px 写入 `--hermit-inset-*`，由 CSS 取 max，保证 WebView 不给 env 时也不压系统栏。
- 原生把 `systemBars ∪ displayCutout` 换算成 CSS px，写入 `--hermit-inset-top/right/bottom/left`；旋转、分屏、键盘引起变化时重新注入。
- CSS 只消费语义变量 `--safe-top/right/bottom/left`，定义在 `web/src/styles/tokens.css`：
  `max(env(safe-area-inset-*), var(--hermit-inset-*))`。浏览器 PWA 继续走 `env()`，Android WebView 即使 `env()` 为 0 也能避开挖孔和手势条。
- 标题栏高度、抽屉顶部、底部 dock、composer 都因此自动让出系统栏区域；原生页（Connect/Scanner）用 `Ui.padForSystemBars`（iOS 用 safe area 约束）自己加边距。
- 键盘：Android 11+ 的 IME inset 是动画的，`onApplyWindowInsets` 只看得到终态（动画一开始就会派发一次终态值）。`MainActivity` 用 `WindowInsetsAnimationCompat.Callback`，按方向分别处理。展开时布局保持「键盘收起」状态，只在 `onEnd` 和 transform 清零同一帧原子写入终态，逐帧把贴底的会话正文（`.messages` 距底 ≤2px 才选中）与底部 dock（`.chat-bottom`、`.mobile-tabbar`）按同一进度向上平移。收起相反：壳把子节点裁剪在 `--app-view-height` 内，布局若仍是「键盘展开」的高度，下移的图层会被裁掉、露出页面底色（白块），所以第一帧就把布局原子切到终态（`--hermit-ime`、`--hermit-inset-*`），同时给两组图层等量反向 offset 保持画面不变，再逐帧把 offset 收回 0；贴底正文在切换时把 `scrollTop` 跟到新的最大值。原生只给标准组算一个位移量：`(终态高度 − 当前高度) − (safeStart − safeEnd)`。正文的底部留白就是 dock 自身高度（`--chat-dock-height`），提交时两者一起减掉导航条 padding，所以标准两组必须等量平移，否则提交帧最后一条消息会跳一个导航条高度；`composer` 卡片底边因此全程贴着键盘，开、关两个方向的提交帧都不跳。新建会话页是第三组：品牌行在不可滚动的 `.messages` 内，composer 紧随其后在正常流里，二者的终点由 28% 可视高度与 composer 高度决定，不是键盘高度。注入脚本在动画第一帧把目标 `--app-view-height`、`--chat-pane-height`、`--chat-dock-height` 临时写在 `.messages` 上，让 CSS 公式只在 pane 内算出目标 padding，用 `offsetTop` 量出布局位移后恢复；正式布局仍只在提交帧写 `--hermit-ime`。这一组按同一 fraction 从当前 offset 插值到测得的位移，草稿页的 `.chat-bottom` 同时从标准 dock 组排除，避免被平移两次；反向动画从当前 offset 起步。原生发帧的去重键同时包含 offset 和 fraction，fraction 变化时也会发。动画开始时那次终态派发只记进 `imeTarget`；若动画被取消、`onEnd` 没来，1.2 秒的兜底定时器用 `getRootWindowInsets` 的终态提交。非贴底正文刻意不平移：布局变化不移动用户正在读的位置，平移反而会在提交时跳。提交后页面高度取 `--app-view-height = min(visual viewport, 100dvh - --hermit-ime)`，`--hermit-inset-bottom` 在键盘可见时为 0。壳把页面 `--bg` 设为 `root`/WebView 的背景，任何一帧露出的都是页面底色。因为 WebView 不随键盘变矮，`position: fixed` 的面板要自己按 `--app-view-height` 收口（composer popover、slash 面板、工作台 sheet、通用 modal 遮罩）。`ConnectActivity` 没有输入框，不需要为 IME 预留空间（`includeIme = false`）；两者都不写厂商分支。
- 主题切换：Android 通过 `setTheme` 切状态栏/导航栏图标深浅；iOS 通过 `setTheme` 切 `preferredStatusBarStyle`，避免浅色标题栏上出现白色图标。
- 跟随系统（Android）：WebView 的 `prefers-color-scheme` 取自 Activity 主题的 `isLightTheme`，不是系统设置本身。`Theme.Hermit` 因此是 day/night 资源（`values` 用 `Theme.Material.Light`，`values-night` 用 `Theme.Material`，含 `-v28` 两份）；`MainActivity.onConfigurationChanged` 在 uiMode 变化时先重新 `setTheme` 再交给框架分发，WebView 收到新的 isLightTheme 后媒体查询立即翻转，页面不用刷新。iOS 的 `WKWebView` 直接跟随 trait collection，无需同样处理。

## 7. 能力与限制

当前能力：

- 硬件返回（Android）：先 `goBack()`，根页二次返回退出；iOS 用 `allowsBackForwardNavigationGestures` 的边缘返回，触发同一套 history/popstate。
- 回前台：派发 `hermit:resume`，主 socket 与终端 socket 各自探活。
- 外链：非 active origin 的 http/https/mailto/tel 交给系统；`target=_blank` 不开第二个 WebView（同 origin 在当前 WebView 打开）。
- 文件选择：Android `WebChromeClient.onShowFileChooser` + `ActivityResultContracts`；iOS `WKUIDelegate.runOpenPanelWith` + `UIDocumentPickerViewController`。两端都支持 multiple。
- 下载：交给系统浏览器打开（iOS 按主 frame 的 `Content-Disposition: attachment` 取消导航并交给系统）。web 的 blob 导出（会话导出、图片另存为）在 App 内暂不落地。
- 扫码：Android CameraX + ZXing，不依赖 Google Play services；iOS AVFoundation `AVCaptureMetadataOutput`。
- 退出配对：设置 → 远程连接 →「退出这台设备」，二次确认后 `DELETE /api/devices/:id`（服务端只放行设备自己），清 localStorage 与 Keychain/Keystore，回 `/pair`；服务端同时以 4002 关闭这条 socket。
- 启动画面：系统 splash 显示圆角 logo，App 内 splash 只居中显示 `Hermit` 字样；名字在首帧后淡入，web `pageReady` 后整层 220ms 淡出，6 秒兜底；加载失败立即隐藏。
- 加载失败：原生错误层，可重试或更换服务器。
- 渲染进程崩溃（Android）：WebView renderer 是独立进程，内存耗尽等情况下会自行退出；没有客户端接管时 Chromium 会终止整个 App。壳在 `WebViewClient.onRenderProcessGone` 返回 `true`，丢弃旧 WebView（死掉的 renderer 不能复用），重建实例并重载当前页面 URL（含 `history.pushState` 切换的会话页）。60 秒内两次自动重启后仍崩溃就不再重载，错误层显示「页面渲染进程多次崩溃」，由「重试」驱动下一次加载。
- UA：两端末尾追加 `HermitApp/0.1.0`；server 在截断前解析，列表显示「Android · Hermit App」「iPad · Hermit App」。
- 文本选择工具栏（Android）：选中的文字被页面更新移除、滑出视口或随手机壳切到另一页后，系统浮动工具栏不会自行消失。壳在 `HermitWebView.startActionMode` 里记下 ActionMode，用 400ms 的选区探针检查可见性（横向与纵向视口都算，输入框自己的选区除外），连续两轮失效后 `finish()`。只覆盖主框架；iOS 的 WKWebView 没有这套系统工具栏。
- 页面缩放：两端 WebView 都关闭缩放。手机壳固定在视口上，页面一旦被放大，header 和底部 dock 会被推出屏幕，而且没有恢复手势。Android 设 `setSupportZoom(false)` 并关掉内置缩放控件；iOS 关 `scrollView.pinchGestureRecognizer` 并把 `minimumZoomScale`/`maximumZoomScale` 锁在 1（`viewport` 的 `user-scalable=no` 在 iOS 10+ 不生效）。页面加载完成和 Android `onConfigurationChanged` 时读一次 `visualViewport.scale`，偏离 1 记日志（Android `HermitWeb`，iOS `[Hermit]`），用来确认是否还有别的缩放来源。

已知缺口：

- Android WebView renderer 仍可能因长会话页面内存占用过高而 OOM（12 GB 机型实测单 renderer PSS 约 500 MB）；壳只负责崩溃后恢复。页面级内存控制已做一部分：跟随底部时消息窗口限 2000 行（活跃回合仍在渲染的行不裁，窗口可能临时超出，run 释放后立即重裁）、向上翻页回填、会话解析缓存按行数淘汰、代码高亮按字符预算；图片懒加载尚未做。
- iOS 文件选择依赖 `runOpenPanelWith`，只在 iOS 18.4+ 存在；17–18.3 的 `<input type=file>` 仍不会弹选择器。
- 应用内下载保存、分享、触觉、常亮、多服务器管理 UI。
- 锁屏/后台推送。
- iPad/大屏横屏仍走 web 的 `MOBILE_QUERY` 规则（横屏 1194px 会落到桌面布局）。

## 8. 验证状态

已实际验证：

- Android 14 模拟器与 Android 12 真机（HUAWEI ALN-AL00，WebView 114）：正式版/dev 版并存、扫码与相册兜底、网络失败重试、冷启动恢复令牌、键盘 inset 动画、图标与启动画面、挖孔屏安全区、会话/对话/返回/外链/文件选择、UA 识别、文本选择工具栏。
- Android 14 模拟器：用 DevTools `Page.crash` 连续触发 renderer 崩溃，确认 App 进程不退出、WebView 重建并重载；同分钟内第三次崩溃显示错误层，「重试」可恢复。
- Android 12 真机（HUAWEI ALN-AL00）：WebView 禁用缩放后，用 DevTools `Emulation.setPageScaleFactor` 强制 `visualViewport.scale=1.2`，旋转屏幕触发 `onConfigurationChanged`，`HermitWeb` 记到 `page scale 1.2`；恢复后页面显示正常。
- iOS 18.7.2（iPad Pro 11-inch）：Debug/Release 模拟器与真机签名构建、dev 版模拟器启动、XCUITest 扫码页冒烟、Keychain 冷启动恢复、桥方法往返、安全区与 UA。
- iPad 模拟器（iOS 26.3）：图标与启动图、退出配对、手机弹窗挂载。

未验证：

- iOS 真机完整配对流程；iOS 17–18.3 的 `<input type=file>`（依赖 iOS 18.4+ 的 `runOpenPanelWith`）。
- 真实二维码识别、Android 13+ 主题图标切换、Android 应用内下载保存、iOS 文件选择器与边缘返回的真实触摸。

## 9. 弱网与 WebView 预算

浏览器可自动化的弱网/长列表/断网恢复预算由 `pnpm perf:mobile --check --mode ci` 覆盖（脚本 `scripts/perf-mobile.mjs`，隔离沙箱 + Playwright Chromium 390x844、`isMobile`、`hasTouch`、`reducedMotion: reduce`，经本机代理施加 CDP 慢 3G：延迟 200ms、下行 60KB/s、上行 20KB/s）：

- 首屏：加载时间、传输字节、请求数、重复 API 请求、`/api/sessions` 与 `/api/sessions/changes` 次数、WebSocket 数；预算要求重复请求 0、列表 1 次、增量 0 次、WebSocket 1 个（首屏不额外建 `/ws/term` 或重复 `/api/ws-ticket`）。
- 长会话（`tests/e2e/corpus.ts` 的 `scroll` 分页会话）：DOM 节点上界 3500、JS 堆上界 160 MiB、无横向溢出。
- 断网再恢复：校验 `online` 事件后自动重连并补收帧、壳层保持可见，恢复时间上界 12s。

真机/模拟器 WebView 的进程内存与 OOM 不在 Playwright 可采集范围，需手动测量（本阶段未在真机复测，以下为可复现步骤）：

- **Android（adb）**：安装并启动 App，用 `adb shell dumpsys meminfo <package>`（或 `adb shell am dumpheap` 配合 DevTools）查看 WebView renderer 的 PSS；长会话滚动、断网重连时重复采样；`adb logcat -s chromium HermitWeb` 查看 `page scale`、renderer 崩溃与重建日志。`onRenderProcessGone` 自动重建逻辑见第 7 节。
- **iOS（Xcode Instruments）**：用 Instruments 的 Allocations / VM Tracker 附加到 App 的 `WebContent` 进程，打开分页长会话并滚动，记录峰值内存；用网络链接调节器（Network Link Conditioner）模拟弱网/断网后恢复，确认页面重连。
- 原生壳的启动画面、键盘 inset、安全区与桥行为仍按第 8 节在真机/模拟器验证；自动化弱网门禁只覆盖 Web 层（`MobileShell` 与共用 `web/`），不替代真机 WebView 测量。
