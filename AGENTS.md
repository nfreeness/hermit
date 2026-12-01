# 项目规则

给 Claude Code 做任务工作台：CLI 有的能力按原语义 UI 化，不造第二套 harness。改变执行、会话、权限语义的功能以 CLI 实际行为为准；不改这些语义的工作台能力必须复用现有执行、会话与权限模型。

外部贡献者入口见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 命令

- 全量：`pnpm verify`（格式 + 类型 + 单测 + server 测试 + web 构建）
- 常用：`pnpm check`、`pnpm test:unit`、`pnpm test:server`；单包检查用 `pnpm -C <pkg> typecheck`。
- 单文件单测与 e2e 见 `docs/DEVELOPMENT.md` §3；i18n 命令见「文案与多语言」。
- 合并进 main：`pnpm merge:main`（按改动范围对分支跑 CI，绿了才 ff 合并；走 PR 时以必需检查为准）。
- 改了 CSS 必须 `pnpm build`。

## 优先级

1. **语义**：以 CLI 实际行为为准（resume、权限、slash 命令、jsonl）。不确定就查官方文档，不自己发明；能力对照与已知差异见 `docs/CLI-PARITY.md`。
2. **实现**：优先官方 `@anthropic-ai/claude-agent-sdk`；SDK 没暴露的能力再走 CLI / stream-json。
3. **冲突**：代码与测试 > `docs/` 当前行为 > 本文件 > 个人偏好；文档与代码冲突时以代码为准，并在同一次改动里修正文档。

## 不变量

- 服务端单点执行，WebSocket 广播；广播只含会话与运行状态，视图状态（终端、布局、当前会话、滚动）留在窗口本地。
- 终端在服务端执行，归创建它的窗口独占；关 tab 即终止。
- `~/.claude/projects` 默认只读，唯一例外是用户主动触发的原生重命名/删除；应用状态放 `~/.hermit-ai`。
- 颜色 token 唯一事实源是 `web/tokens/*.json`；组件只消费语义变量，主题 family × mode 的浅深色同时实现。
- 不把令牌、证书或 `.env` 写进提交；漏洞报告走私密渠道，见 [SECURITY.md](SECURITY.md)。

## 文案与多语言

用户可见文案走 `t` 宏，zh-CN 是源语言；增删改后跑 `pnpm -C web exec lingui extract` 与 `pnpm -C web check:i18n`，补齐 `web/src/locales/{zh-CN,en,zh-TW}.po`。服务端错误带稳定 code，由前端翻译；原生壳三套资源同步改。步骤见 `docs/COPY.md` §12–§13。

## 平台分层

浏览器、macOS 桌面 App、iOS/Android App 共用同一份 `web/`；手机布局是 Web 的响应式分支，不是第二套前端。执行与协议在 `server/`、`packages/protocol`；`web/` 承载业务 UI、状态与样式，桌面布局走 `AppShell`、手机布局走 `MobileShell`；`desktop/` 只补 macOS 窗口、托盘、通知与角标；`app/ios/`、`app/android/` 只补浏览器做不到的能力，不复制 UI。布局只按 `MOBILE_QUERY` 分支，原生能力只按 `window.hermitMobile` 检测，不按 UA 分叉。

改动的落点与验证矩阵见 `docs/ARCHITECTURE.md#9-平台分层`；改桥契约时同时改 `web/src/mobile.ts`、两端原生壳与 `docs/MOBILE-APP.md`。

## 工作流

1. 改完就地验证：跑 `pnpm verify`；只改单包时用对应包的检查，纯文档改动至少检查链接与格式。影响交互、布局或可视结果的 UI 改动按 `docs/VERIFY.md` 实际操作并留证据。验证跟着改动走，不留给提交。
2. 「提交」只做提交：看清改动范围、按逻辑拆分、写 `type(scope): 中文描述`；不改代码、不补验证，合并、推送、修问题只在明确要求时做。改动没有验证证据时在汇报里写明「未验证」。
3. 同一次提交更新受影响文档，归属见「文档」。

`scripts/verify-gate.mjs` 兜底（Claude Code 由 `.claude/settings.json` 调用，其他 agent 可走 `--host generic`）：Stop 拦代码改动后的未验证，`git commit` 拦不符合 `type(scope): 中文描述` 的信息和密钥文件；`docs/` 与 `tmp/` 不在 Stop 检查范围。

## UI

控件只有一套，基础控件在 `web/src/components/ui/`；浮层契约在 `web/src/styles/menus.css`。页面只做布局与组合；出现新的交互形态时先补基础控件，再在页面使用；不重复声明边框、背景、focus。

做界面前先定信息结构：先回答第一眼的主操作，按用户要做的决定组织信息，让结构自己说明用途。规则见 `docs/CSS-ARCHITECTURE.md` §0，文案见 `docs/COPY.md`。

## 文档

一条事实只有一个家：当前行为写 `docs/`，决定理由写 `docs/decisions/`，计划、调研、审查记录与验收证据放 `tmp/`（已 ignore）。改代码导致文档失真时同一次提交一起改；分层、读取与维护规则见 [`docs/README.md`](docs/README.md)。
