# 会话列表的后台任务运行信号与悬停卡

Status: accepted (2026-12-20)
这不是现状依据；当前行为见 [DESKTOP-REMOTE.md § 后台任务](../DESKTOP-REMOTE.md#后台任务) 与 [USAGE.md § 2. 会话](../USAGE.md#2-会话)。

## 问题

回合因后台任务暂停后，run 仍由 CLI 持有并且任务还在跑，但桌面会话列表把它当空闲：行不转圈，收起项目不呼吸，最近活动视图也不归入「正在运行」。手机列表此前能看到「等待后台任务」的第二行，桌面列表却完全看不出区别；反过来，回合本身在跑和暂停等后台任务的会话，需要用户切换上下文时能分辨清楚。Codex 的后台终端还会在回合结束后由已结束的 run 作为清册保管者继续持有（`turn_end` 时 `ended=true`，终端仍在跑），这同样属于「会话还有后台任务在跑」。服务端 `SessionSummary.running` 的协议语义（回合在跑、暂停不算）同时被输入框与外部客户端依赖，不能直接改成暂停即 running。

## 决定

- **协议不变，列表运行信号在客户端派生**：`runRunningInList` 返回 `backgroundTasks > 0 || (!ended && !paused)`。会话行的转圈、项目头呼吸与分组注意力统一使用这个信号；暂停且已无活任务（只等 CLI 唤醒回合）或已结束且无活任务仍按空闲显示。`SessionSummary.running` 仍表示回合进行中。
- **已结束但仍有活后台任务的 run 保留任务信号**：Codex `turn_end` 后在驱动器里立即重发当前 `background_tasks`（否则客户端 `turn_end` 会把任务清零并一直显示空闲）；服务端重连快照不再因 `endedAt` 把仍被句柄持有的运行中终端改成 `stopped`，客户端快照回放与合并也不再在 `status: 'idle'` 时结算任务。`useSessionRunSignal` 对已结束 run 继续返回后台任务数，`activeTurn` 为 false。
- **每行只显示一个运行信号，不额外加计数徽章或灰/实色区分**：暂停等后台任务与回合进行中都显示同一个转圈。桌面悬停整行（会话行和项目行）弹出大信息卡（键盘聚焦也可打开，Escape 关闭）：同一列表首张卡等待 800ms，已显示过卡片后移到同列表另一行立即替换；指针可移入卡片阅读或滚动，离开 200ms 后关闭；点击行/操作按钮、右键打开行菜单、拖拽或重命名时立即关闭，拖拽松手后不因浏览器补发的指针事件自动重弹。卡片优先在行右侧；右侧放不下时才翻到行左侧，垂直方向只在视口内上下平移（列表底部时卡片上移、不盖住行），超高时内部滚动。会话卡显示完整标题、项目名（仅名称和文件夹图标，不含路径）、相对时间与状态行：`等你处理`、`运行中`、`未读`、`空闲`四档，优先级沿用行状态；有活后台任务时在 `运行中` / `等你处理` 后追加 `· 等待 N 个后台任务`（暂停等任务）或 `· 另有 N 个后台任务`（回合进行中且另有任务）。项目卡显示项目名、`N 个会话`（与侧栏项目组可见会话数一致，不含置顶、归档和移入分区的会话）、分隔线与 home 缩写路径（`/api/meta` 的 home 前缀显示为 `~`，非 POSIX 或不在 home 下保持原路径）。卡片层级低于菜单与 tooltip。
- **基础控件与复用**：`components/ui/HoverCard.tsx` 是通用悬停卡基础控件（portal、floating-ui 定位、`role="tooltip"`、`aria-describedby` 挂到行内主触发控件、延时/宽限/分组/禁用/键盘/清理逻辑），`HoverCardGroupProvider` 通过 Context 共享列表首显等待而不增加 DOM 包装；页面只提供内容。会话卡内容是 `SessionHoverCard` + 纯函数 `sessionCardStatus`；项目卡内容是 `ProjectHoverCard`，路径缩写用 `utils/projectPaths.ts` 的 `abbreviateHome`，home 从 `state/serverHome.ts` 读取 `/api/meta`。相对时间逻辑从 `device-format.ts` 移到 `utils/time.ts` 的 `formatRelativeTime`，设备页与会话卡共用。
- **手机不弹卡**：手机布局保持两行行结构，只共享运行信号（转圈）；第二行仍由既有活动文案显示「等待后台任务」，不增加悬停卡。
- **状态订阅按行粒度**：`useSessionRunSignal` 复用 run-session 索引与 run meta 通道，只订阅该行 run 的元数据，流式 token 不会为了悬停卡重渲染整列。

## 考虑过的方案

- **把 `SessionSummary.running` 改成暂停也算运行**：会改变协议语义、输入框空闲判断和外部消费者对暂停 run 的理解；只影响展示层的需求不应改协议，否决。
- **在行内加后台任务数量徽章或用实色/灰色区分两种运行**：状态墙更杂，行内空间也挤；单个运行信号加悬停详情足够回答问题，否决。
- **悬停转圈图标才提示**：图标热区小、可发现性差，且用户需要在整行上了解标题/项目/用时；改为悬停整行弹信息卡，否决。
- **把已结束 run 统一视为空闲**：Claude 暂停的 run 未结束但可显示，Codex 回合结束后的后台终端在已结束 run 名下；统一按 `ended` 过滤会漏掉 Codex 仍在运行的后台任务。改为由运行中的后台任务数决定，否决旧规则。
- **沿用普通 `Tip` 小气泡**：只能一行文字，放不下完整标题、项目、相对时间与分档状态；新增多行 `HoverCard` 基础控件，否决扩展 `Tip`。
- **全部平台都加悬停卡**：触屏无法悬停，手机已有两行摘要；只在桌面壳（`!page`）挂卡片，否决手机加卡。

## 代价

- 回合进行中与暂停等后台任务在列表上都只是同一个转圈；只有悬停卡能分辨「等待任务」还是「另有任务」，不看卡片时会混淆。手机没有悬停卡，仍需靠第二行文案区分。
- 桌面行悬停时既有交互仍会用置顶/归档按钮替换状态槽，转圈暂时隐藏；这是原有交互，卡片在稍后延时后补充状态。
- 相对时间按客户端/服务端时钟差计算，`formatRelativeTime` 的分钟/小时/天分档依赖 `serverNowMs`；跨时区以服务器时间为准。
- 新增 `HoverCard` 基础控件与卡片 CSS，增加了一份需要保持可访问性（tooltip 语义、键盘焦点、Escape）的交互代码。
- 「已结束」不再等价于「没有活任务」：重连快照与列表派生都必须以任务清单中的 `running` 条目为准，后续新增运行时若沿用已结束 run 保管后台工作，需要同样在 `turn_end` 后发布当前任务并在重新连接时保留。

## 验证

- 单测：`tests/unit/session-list-running.test.ts`（运行信号边界、状态文案与优先级）、`tests/unit/session-list-time.test.ts`（相对时间分档、非法/未来时间）、`tests/unit/hover-card.test.ts`（800ms 首显、同组即时替换、200ms 宽限与 100ms 淡出、移入卡片/重新进入取消关闭、减弱动效、键盘焦点、禁用与重新启用、点击/Escape 立即关闭并清悬停、分组列表/卡片指针交接）、`tests/unit/project-paths.test.ts` 的 `abbreviateHome`（home 本身、子路径、相似前缀、根、空值与非 POSIX）；`pnpm test:unit` 全量 1461 项通过。
- 沙箱 e2e：`tests/e2e/session-hover-card.spec.ts`（通过代理 WebSocket 注入暂停+任务、进行中+任务、暂停无任务、已结束但仍有后台任务四行；断言转圈、卡片内容/宽度/位置/可交互、`aria-describedby` 随卡片开关挂载与移除、实时 `background_tasks` 更新把等待数从 1 变 2 并回落到空闲、已结束 run 的终端结算后回到空闲、深色主题、键盘焦点/Escape、英文单复数、右键打开菜单立即关闭卡片且菜单关闭后不重弹，以及手机布局有转圈且会话/项目行都不弹卡）；`tests/e2e/project-hover-card.spec.ts`（项目卡可见会话数不含置顶/归档/分区、home 缩写路径、800ms 首显与同组即时替换、可移入卡片、点击关闭、项目操作 tip 与菜单层级高于卡片、重命名禁用、真实项目拖拽松手后不自动重弹、底部视口内完整显示并保持右侧水平位置、只垂直上移、短视口长非 home 路径换行与内部滚动、`/api/meta` 失败回退完整路径、深色主题与英文单复数/0 sessions、正常动效替换不残留两张卡）；隔离沙箱不读写真实 `~/.claude`，9 项通过；受影响的既有侧栏 e2e（features、sidebar-motion、sidebar-virtual、project-menu、session-drag、sidebar-rename-alignment、attention、mobile-sidebar-alignment）81 项通过、11 项跳过。
- server：`server/src/codex/driver/runner.hard-abort.test.ts` 覆盖 `turn_end` 后重发运行中终端的 `background_tasks`，`server/src/agent/run-manager.test.ts` 覆盖已结束 run 仍有活任务时快照保留 running 并在无活任务后收敛为 stopped；`pnpm verify`（格式、文档链接、CSS、死代码、类型、单测 1461 项、server 测试 2733 项通过/1 项跳过、web 构建与 release 包校验）通过。
- 实际运行输出：`pnpm verify` 通过；浏览器验证截图在 `artifacts/session-card-light.png`、`artifacts/session-card-dark.png`、`artifacts/session-card-phone.png`、`artifacts/project-card-light.png`、`artifacts/project-card-dark.png`。
- 真实运行时：隔离 dev 实例中，真实 Claude Code 2.1.353 用 Bash `run_in_background` 产生 `sleep 120`，`/api/sessions/:id/tasks` 返回运行中，悬停卡显示「运行中 · 等待 1 个后台任务」且行有转圈，任务结束后回空闲（`artifacts/real-claude-paused-light.png`）；真实 Codex 0.178.0 用 `exec_command` 产生后台终端，首轮暴露 `turn_end` 后 `ended=true` 导致列表误显示空闲，修复后复验：`/api/sessions/:id/tasks` 运行中、`summary.running=false` / `turnEnded=true` 时行有转圈、悬停卡显示「运行中 · 等待 1 个后台任务」，运行中刷新页面重连后状态保持，终端结束后转圈消失并显示「空闲」（`artifacts/real-codex-background-task.png`、`artifacts/real-codex-background-task-reload.png`）。
- 未覆盖：未在 macOS 桌面原生壳和 iOS/Android 原生壳上单独运行。

后续：侧栏运行信号与统一 `control` 的合流见 [2026-12-26-sidebar-running-from-control.md](2026-12-26-sidebar-running-from-control.md)。
