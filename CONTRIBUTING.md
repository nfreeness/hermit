# 贡献指南

Hermit 是本地优先的 AI 工作台：任务是主线，执行交给可插拔的 agent 运行时（已接入 Claude Code 与 Codex）。浏览器、桌面壳和手机 App 共用同一份 Web UI，会话由一个跑在本机的 Node 进程通过各运行时的官方 SDK 或原生连接执行；任务层在 v0.2 开发中。

项目的核心约束是**不造第二套 harness**：执行、会话、权限、slash 命令和 jsonl 语义以对应运行时的实际行为为准。工作台可以补充呈现、组织和跨端能力，但不能另起一套执行模型。

本项目是非官方项目，与 Anthropic、OpenAI 均没有隶属或背书关系。

## 开始之前

按顺序读这几份，能避免大多数返工：

1. [README](README.md)：项目是什么、怎么跑起来。
2. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：进程模型、模块、协议与数据流。
3. [docs/SECURITY.md](docs/SECURITY.md)：鉴权、来源白名单、终端与文件边界。
4. [AGENTS.md](AGENTS.md)：长期不变量、命令与工作流。虽然它面向 AI 助手，但里面的不变量同样是代码评审的标准。
5. [docs/VERIFY.md](docs/VERIFY.md)：改动验收的证据要求与横切清单。

## 环境

- Node.js 24.24+（仓库根目录的 `.node-version` 是 CI 使用的版本，与 Electron 内置 Node 对齐；CI 另跑 Node 26 兼容任务）
- pnpm 10（`packageManager` 字段固定了版本，Corepack 会自动选择）
- 至少安装并登录一个已接入的运行时（Claude Code CLI 或 Codex），终端里能直接运行
- macOS 或 Linux；Windows 的 PTY 支持尚未验证

## 开发

```bash
pnpm install
pnpm dev          # server :8788 + Vite :5173 + 桌面窗口
HERMIT_NO_DESKTOP=1 pnpm dev   # 无窗口环境
```

开发实例使用独立状态目录 `~/.hermit-ai-dev`，不会读写正式数据。需要另指数据目录时显式设置 `HERMIT_DATA_DIR`。

同一状态目录与端口只能有一套 dev 环境。启动时发现残留会拒绝启动；`pnpm dev --takeover` 会先停掉旧的 dev 环境。细节见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 验证

提交前跑全量检查：

```bash
pnpm verify
```

它依次执行：Biome 检查 → 文档链接检查 → CSS 未引用检查 → deadcode（knip）→ 四个包的类型检查 → 单元测试 → server 测试 → web 构建（含 token、形状、滚动条、i18n 检查）→ 发布构建剥离检查。CI 在 ubuntu 与 macos 上跑同一组命令，并另跑 e2e 与 PR 标题校验。CI 会按改动范围选择检查：只改文档时只跑格式与文档链接检查，改到 server 才跑 server 测试，改到 web 或协议才跑全量 e2e；完整规则见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#3-测试)。

只改了某一块时，可以用更快的单包命令：

```bash
pnpm check                       # Biome 格式与 lint
pnpm check:docs                  # Markdown 相对链接与标题锚点
pnpm check:css                   # CSS 未引用选择器/变量
pnpm deadcode                    # 未使用的文件、导出与依赖
pnpm typecheck                   # server + web + desktop + tests 类型检查
pnpm test:unit                   # 纯逻辑单测
pnpm test:server                 # server 内与实现同目录的测试
pnpm -C web exec tsc --noEmit    # 只检查 web
pnpm build                       # 只构建 web
```

三个额外约定：

- **UI 改动要实际运行**。dev 开着且热更新生效时直接点一遍受影响的交互；没开，或改的是不热更新的部分，再启动/重启 dev。确认布局与浅深色都正常；只跑 typecheck 不算验证。
- **e2e 自带语料**。`pnpm test:e2e` 在沙箱里生成确定的会话（`tests/e2e/corpus.ts`），不读本机 `~/.claude`，干净检出与 CI 跑同一批断言。报告里不应出现新的 `test.skip`；需要新形状就在语料里造。
- **e2e 失败先找根因**。本地 `pnpm test:e2e` 不重试，比 CI 更严；不要用加长等待、重试或 skip 把用例变绿。CI 的一次重试只吸收偶发，重试后才通过的用例会被记为 flake，仍需按根因修。见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#3-测试)。

### 使用其他 agent

自动门禁只在 Claude Code 里生效：`.claude/settings.json` 挂了 Stop（回合结束检查未验证的代码改动）和 PreToolUse（提交前检查提交信息与密钥）。其他 agent 不会自动触发这两项，**改动完成后要自己跑 `pnpm verify`**，不要留到提交时。

需要自动化时，直接调用门禁的中立事件协议。回合结束传本轮改动和命令结果（`ok` 必须显式为 `true` 才算验证成功）：

```bash
node scripts/verify-gate.mjs --host generic <<'JSON'
{"event":"turn_end","cwd":"/path/to/Hermit","edits":[{"path":"server/src/x.ts"}],"commands":[{"command":"pnpm verify","ok":true}]}
JSON
```

提交前传命令本身：

```bash
node scripts/verify-gate.mjs --host generic <<'JSON'
{"event":"before_command","cwd":"/path/to/Hermit","command":"git commit -m \"fix(server): 修复示例\""}
JSON
```

输出是 `{"action":"none"|"warn"|"block","message":"..."}`，由调用方决定是否阻断。仓库只维护这套协议，不内置具体 agent 的配置。

桌面打包和代码签名不属于 PR 验证范围。需要用你自己的 Apple 账号出 dmg 时，见
[配置与运维](docs/OPERATIONS.md#3-构建与安装) 的「用自己的 Apple 账号打包」；没有账号时
用 `pnpm desktop:dist:fast` 出本机可用的 ad-hoc 构建。

## 代码约定

- **协议先改 `packages/protocol`**，再同步 server 与 web；不要两端各写一份类型。
- **服务端单点执行**：所有已授权客户端看到同一条运行流，不做轮询；视图状态留在窗口本地。
- **运行时存储默认只读**（如 `~/.claude/projects`、`~/.codex`），唯一例外是用户主动触发的该运行时原生重命名/删除。应用状态放 `~/.hermit-ai`。
- **文案走 `t` 宏**，zh-CN 是源语言。改完运行 `pnpm -C web exec lingui extract`，补齐 `web/src/locales/{zh-CN,en,zh-TW}.po`，再跑 `pnpm check:i18n`。原生壳的三套资源同步改。见 [docs/COPY.md](docs/COPY.md)。
- **颜色 token 的唯一事实源是 `web/tokens/*.json`**，组件只消费语义变量。见 [docs/CSS-ARCHITECTURE.md](docs/CSS-ARCHITECTURE.md)。
- **平台分层**：浏览器、桌面 App、手机 App 共用 `web/`；手机布局按 `MOBILE_QUERY` 分支，原生能力按 `window.hermitMobile` 检测，不按 UA 或系统在 Web 里分叉。见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#9-平台分层)。
- **测试位置**：纯逻辑放 `tests/unit/`；与实现耦合的放 `server/src/**/*.test.ts`；跨进程或 UI 走 `tests/e2e/`。

## 提交规范

提交信息采用「英文 Conventional 前缀 + 中文描述」：

```
feat(server): 支持会话分叉后继承父会话模型
fix(web): 修复窄屏下右栏拖拽失效
docs: 补充远程访问的 Tailscale 前置条件
refactor(claude): 统一 jsonl 解析的错误码
test: 覆盖计划折叠的边界
chore: 升级 Node 类型定义
```

- 类型用 `feat` / `fix` / `docs` / `refactor` / `test` / `chore` / `perf` / `build` / `ci` / `style` / `revert`。
- 描述与正文用中文；标识符、版本号和专有名词保留原文。
- 一个提交只做一件逻辑上的事。格式化、重命名、功能改动分开提交，方便 review 和回滚。
- 不在提交里放令牌、证书、`.env` 或本机路径。
- 外部贡献者可以用英文写提交和 PR。合并时维护者使用 squash，把 PR 标题改成符合上述格式的中文标题，保证 `main` 的历史语言统一。
- squash 是 PR 的合并方式：外部 PR 一律 squash，维护者自己的分支走 PR 时也一样，PR 标题成为 `main` 上的提交信息。只有分支内有多个需要单独 review 或单独 revert 的原子提交时，才在本地 `--ff-only` 合并保留序列。两种方式下 `main` 都是线性历史，不出现 merge commit。

## 提交 PR

1. Fork 仓库，从 `main` 拉一个描述用途的分支（如 `fix/mobile-safe-area`）。
2. 小步提交，按上面的规范写提交信息。
3. 跑 `pnpm verify`；UI 改动附上截图或录屏。
4. 按 PR 模板填写：改了什么、为什么、验证过什么、是否影响协议/执行/权限语义。
5. PR 标题写成 `type(scope): 描述`，与提交信息同一格式。CI 的 `pr-title` 只校验类型与前缀；描述可以用英文，合并时维护者会统一成中文。
6. CI 变绿后再请求 review。

涉及协议、写路径、会话解析、鉴权或跨模块改动时，在 PR 描述里写清影响面和回滚方式。维护者可能会用独立 session 复查这类改动，这是项目的既定流程，不是对你的不信任。

## 提交 Issue

- **Bug**：用 Bug 模板，附版本、操作系统、运行方式、`/api/health` 输出和相关日志尾部。日志里如果有令牌，先删掉。
- **功能**：用功能模板，说明使用场景，以及它是否会改变执行、会话或权限语义。前者是工作台能力，后者需要先对齐 CLI 的实际行为。
- **安全漏洞**：不要开公开 issue，走 [SECURITY.md](SECURITY.md) 里的私密渠道。

## 文档

- `AGENTS.md` 只放长期不变量、命令与工作流；能从代码读出来的不写。
- `docs/` 写当前实现与规范，不写历史。
- 计划、调研和审查记录放 `tmp/`（已 gitignore，不提交）。
- 改代码导致文档失真时，同一次提交里一起改，至少保证链接不失效。索引与分层见 [docs/README.md](docs/README.md)。

## 许可

向本项目提交代码即表示你同意以 [MIT](LICENSE) 许可证发布你的贡献。
