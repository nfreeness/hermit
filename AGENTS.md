# 项目规则

本地优先的 AI 工作台：任务是主线，执行交给可插拔的 agent 运行时。每个运行时按自己的原生语义工作；Hermit 不实现 agent 运行时，也不自己做 bot。改变执行、会话、权限语义的功能以对应运行时的实际行为为准；不改这些语义的工作台与任务能力必须复用现有执行、会话与权限模型。

外部贡献者入口见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 命令

- 全量：`pnpm verify`（格式 + 文档链接 + CSS 未引用 + 死代码 + 类型 + 单测 + server 测试 + web 构建）
- 常用：`pnpm check`、`pnpm check:docs`、`pnpm test:unit`、`pnpm test:server`；单包检查用 `pnpm -C <pkg> typecheck`（web 用 `pnpm -C web exec tsc --noEmit`）。
- 单文件单测与 e2e 见 `docs/DEVELOPMENT.md` §3；i18n 命令见「文案与多语言」。
- 合并：按 [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md#合并与验证分档) 选档，用对应的 `pnpm merge:local` / `merge:ci` / `merge:main`。
- 改了 CSS 必须 `pnpm build`。
- 改了代码必须跑 `pnpm check`（Biome 格式与 lint；`pnpm -C web build` 不含它）。

## 优先级

1. **语义**：以对应运行时的实际行为为准（Claude Code 的 resume、权限、slash 命令、jsonl；Codex 的连接与回合协议）。不确定就查该运行时的官方文档，不自己发明；能力对照与已知差异见 `docs/CLI-PARITY.md`。
2. **实现**：每个运行时优先使用它自己的官方 SDK 或原生连接；Hermit 只通过运行时契约统一驱动，不为某个运行时造特殊旁路。
3. **冲突**：代码与测试 > `docs/` 当前行为 > 本文件 > 个人偏好；文档与代码冲突时以代码为准，并在同一次改动里修正文档。

## 设计倾向

- **先问该不该有**：扩展或改造现有模块前，先确认它是否应该存在；目标、约束、用户体验优先于现有实现和旧规则。
- **复用优先**：新增前先说明现有组件、协议或机制为什么不够，不另起一套。
- **规则只约束新增与修改的代码**：不借统一形式做全仓重构；旧代码由本任务触碰，或与本次改动有关联且确有必要时才动。
- **不制造共享追加点**：一项内容一个文件；顺序、计数和清单尽量派生，不靠多处同时维护同一个列表或计数器。

## 分支与合并

- `main` 只做集成，始终干净，只接受 `--ff-only` 合并；不直接在 main 改代码或提交。
- 会提交的改动在动手前从 base 开分支，命名 `type/slug`；分支落后就 rebase 它的 base，不把 base merge 进功能分支。
- 保持线性历史与原子提交序列，不出现 merge commit；交付或合并前把中间尝试、WIP / fixup 等按逻辑压缩整理。PR 的 squash 规则见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 不变量

- 用户可感知的核心体验承诺与模块基线见 [`docs/EXPERIENCE.md`](docs/EXPERIENCE.md)；破坏其中不变量按回归处理。
- 服务端单点执行，WebSocket 广播；广播含会话、运行状态与任务状态，视图状态（终端、布局、当前会话、滚动）留在窗口本地。
- 终端在服务端执行，归创建它的窗口独占；关 tab 即终止。
- 各运行时的会话存储默认只读（如 `~/.claude/projects`），唯一例外是用户主动触发的该运行时原生重命名/删除。
- 任务、提案、证据与调度记录是 Hermit 自己的数据，放 `~/.hermit-ai`；不改写任何运行时的 transcript。
- AI 行为（bot、任务跟进、汇报、整理）由用户选择的已接入运行时执行；Hermit 只提供任务状态、事件、调度与权限，不实现自己的 agent 循环。
- 颜色 token 唯一事实源是 `web/tokens/*.json`；组件只消费语义变量，主题 family × mode 的浅深色同时实现。
- 不把令牌、证书或 `.env` 写进提交；漏洞报告走私密渠道，见 [SECURITY.md](SECURITY.md)。
- 新增或修改会产生状态变化、用户/外部动作、失败或拒绝、后台调度或权限判定的行为时，同步补结构化日志，能回答「谁、何时、对什么、结果或原因」；不记消息正文、内容负载和高频流式数据。写法与脱敏边界见 [`docs/OPERATIONS.md`](docs/OPERATIONS.md#日志)。

## 高危操作

- 不写正式状态（`~/.hermit-ai`），不手动改运行时存储（`~/.claude`、`~/.codex`）；验证用隔离状态目录或 e2e 语料，见 [`docs/VERIFY.md`](docs/VERIFY.md)。
- 不按进程名批量杀进程，不抢其他会话正在跑的 dev 端口或状态目录；先读实例的 `instance.json` 确认 pid 与目录。
- `pnpm desktop:install` 只退出并替换旧壳，不停止 server，运行中的会话/任务/终端继续（无需先停会话）；不要手工删除已安装 App。发布与公证见 [`docs/OPERATIONS.md`](docs/OPERATIONS.md)。
- 真实模型回合会消耗用户账号额度：任务书一次列全必须真实跑的路径与回合次数上限，按 [`docs/VERIFY.md`](docs/VERIFY.md#真实模型回合) 执行；隔离语料、回放、app-server 探针和纯 UI / 主题 / 语言检查不算，不应省略。

## 文案与多语言

用户可见文案走 `t` 宏，zh-CN 是源语言；增删改后跑 `pnpm -C web exec lingui extract` 与 `pnpm -C web check:i18n`，补齐 `web/src/locales/{zh-CN,en,zh-TW}.po`。服务端错误带稳定 code，由前端翻译；原生壳三套资源同步改。步骤见 `docs/COPY.md` §12–§13。

## 平台分层

浏览器、macOS 桌面 App、iOS/Android App 共用同一份 `web/`；手机布局是 Web 的响应式分支，不是第二套前端。执行与协议在 `server/`、`packages/protocol`；`web/` 承载业务 UI、状态与样式，桌面布局走 `AppShell`、手机布局走 `MobileShell`；`desktop/` 只补 macOS 窗口、托盘、通知与角标；`app/ios/`、`app/android/` 只补浏览器做不到的能力，不复制 UI。布局只按 `MOBILE_QUERY` 分支，原生能力只按 `window.hermitMobile` 检测，不按 UA 分叉。

改动的落点与验证矩阵见 `docs/ARCHITECTURE.md#9-平台分层`；改桥契约时同时改 `web/src/mobile.ts`、两端原生壳与 `docs/MOBILE-APP.md`。

## 工作流

1. 动手前按改动面查 [`docs/README.md`](docs/README.md) 的读者入口，并按 [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md#合并与验证分档) 选档。bug / 行为改动先做 5 行问题定性（≤5 行写进任务或分析即可）：用户期望什么；第一处做错的层在哪（从真实入口复现，不按报告转述）；是单点错误还是共享模型 / 不变量被破坏；有哪些同类表现或入口；修法落在哪一层。纯文案、样式、文档改动从简。对照 [`docs/EXPERIENCE.md`](docs/EXPERIENCE.md) 判断破坏的是哪条核心体验不变量；同一根因在多个入口出现时先修共享层，不逐症状打补丁。修根因并补最低层回归测试，不要只修报告的单个症状。完成前按 [`docs/REVIEW.md`](docs/REVIEW.md) 自审 diff，涉及多端、运行时或已有数据时过一遍 [`docs/VERIFY.md`](docs/VERIFY.md) 的横切清单。
2. 实现与验证按 [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md#合并与验证分档) 选档；`pnpm verify` 是 CI/全量检查，不要求每次改动都跑。交互、布局、可视结果以及语义 / 运行时改动的验证按 [`docs/VERIFY.md`](docs/VERIFY.md) 实际操作并留证据；删除或替换文件、导出、组件、CSS 类后跑 `pnpm deadcode`，本次改动产生的未使用项同一次清理。验证跟着改动走，不留给提交。
3. 「提交」只做提交：看清改动范围、按逻辑拆分、写 `type(scope): 中文描述`；不改代码、不补验证，合并、推送、修问题只在明确要求时做。改动没有验证证据时在汇报里写明「未验证」。
4. 同一次提交更新受影响文档：只更新受影响的契约（行为、不变量、状态机、权限、日志事件、性能预算、操作步骤）；实现细节和过程不写进 `docs/`。能机检的规则落脚本或 CI；规则与任务冲突时明确提出，不默默绕过。

`scripts/verify-gate.mjs` 仅作本地 Stop 提醒（Claude Code 由 `.claude/settings.json` 调用，其他 agent 可走 `--host generic`）：检查代码改动后是否运行过验证，`docs/` 与 `tmp/` 不在范围；不做 shell / Git 命令静态拦截。

## UI

控件只有一套，基础控件在 `web/src/components/ui/`；浮层契约在 `web/src/styles/menus.css`。页面只做布局与组合；出现新的交互形态时先补基础控件，再在页面使用；不重复声明边框、背景、focus。

做界面前先定信息结构：先回答第一眼的主操作，按用户要做的决定组织信息，让结构自己说明用途。规则见 `docs/CSS-ARCHITECTURE.md` §0，文案见 `docs/COPY.md`。

## 文档

一条事实只有一个家：当前行为写 `docs/`，决定理由写 `docs/decisions/`，计划、调研、审查记录、复盘教训与验收证据放 `tmp/`（已 ignore）。改代码导致文档失真时同一次提交一起改；分层、读取、写作与维护规则见 [`docs/README.md`](docs/README.md)。

本文只留跨任务高代价、读代码看不出来的规则。复盘教训不整段搬进常驻文档；同类问题第二次出现时，优先补成检查（`verify`、CI 或测试），guard 放在对应工作会经过的检查里；能机检的不写进本文。规则与任务冲突时明确提出，不默默绕过。
