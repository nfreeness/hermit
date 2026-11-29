# Hermit

**简体中文** | [English](README.en.md)

**Claude Code 的任务工作台。**

Claude Code 负责执行，你负责全局：项目、会话、文件、Git、终端和用量都在一处，浏览器、桌面和手机看到同一份实时状态。任务层在 v0.2 开发中；上线后，做到哪、卡在哪、下一步会自动回到任务上。

浏览器只负责显示和输入，会话由跑在电脑上的一个 Node 进程通过官方 `@anthropic-ai/claude-agent-sdk` 执行，所以手机、浏览器和桌面应用看到的是同一份实时会话。

不造第二套 harness：执行、会话、权限语义以 Claude Code 为准（resume、权限、计划、`/goal`、slash 命令、jsonl）；工作台自身的呈现、组织与跨端能力可以补，但复用同一套执行与会话模型。

<p align="center">
  <a href="docs/assets/demo.mp4"><img src="docs/assets/demo.gif" alt="Hermit 演示：项目、会话、任务卡、变更、终端、技能、用量与实时执行" width="880"></a>
</p>

<p align="center"><sub>演示为 1.4× 速度；<a href="docs/assets/demo.mp4">观看完整视频（1080p）</a></sub></p>

本项目是非官方项目，与 Anthropic 没有隶属或背书关系；Claude Code 由 Anthropic 提供。

## 功能

- **会话**：添加本地项目、浏览 `~/.claude/projects`、新建/继续、全局搜索、置顶、归档、重命名、删除、分叉；项目内拖拽排序，手动 / 最近更新两种排序跨设备同步；置顶与自定义分区；会话标签页支持浏览器式后退 / 前进。
- **对话**：流式文本、思考过程、工具调用与结果、TodoWrite 任务卡、子代理、后台任务、图片、复制回复、耗时/花费；回合过程按三档展开、工具输出头尾折叠、失败工具显示状态胶囊、消息导航条。
- **输入**：`@` 引用会话、项目文件和文件夹；`/` 打开技能与命令面板；手动压缩 `/compact`。
- **交互模式**：普通 / 计划 / 目标；计划批准卡；原生 `/goal` 状态条；权限档位与 CLI 一致，权限模式由服务端保存。
- **工作区**：左侧主菜单 + 项目树 + 聊天 + 右侧工作台 + 底部真实 PTY 终端；面板可拖拽，尺寸、开关与侧栏折叠状态持久化，标题栏统一放会话与面板操作。
- **右栏**：只读文件浏览与预览、只读 Git 状态/diff、子代理、后台任务；正文文件引用可在应用内预览并定位到行。
- **扩展、用量与远程**：插件 / 技能 / Hooks / MCP 面板（全局、内置与项目分组）；按项目与时间聚合的用量分析；外部 CLI 与 Claude Desktop 会话状态；远程连接与设备配对。
- **多端**：浏览器 / PWA、macOS 桌面 App（Electron 薄壳）、iOS App、Android App；手机与桌面共用同一份 Web UI，服务端单点执行，WebSocket 广播，多端实时。
- **主题**：graphite / clay 两套家族 × 浅色 / 深色 / 跟随系统。
- **导出**：会话导出为 Markdown 或 HTML。

## 路线图

- **v0.1 执行工作台**：项目、会话、权限、终端、扩展、用量与多端，现已可用。
- **v0.2 任务工作台**：任务、项目阶段、任务与会话关联、由执行事实派生的进度，开发中。

## 下载

macOS 安装包（Apple Silicon / Intel）在 [Releases](https://github.com/nfreeness/hermit/releases/latest) 下载；iOS 与 Android 目前从源码构建（见下）。

## 快速开始

环境：Node.js 22.19+（Node 24 / 26 已验证）、pnpm、已安装并登录 Claude Code CLI（终端里 `claude` 能直接用）。

```bash
pnpm install
pnpm dev            # server :8788 + Vite :5173 + 桌面窗口
```

`pnpm dev` 使用独立状态目录 `~/.hermit-ai-dev`，首次打开的令牌在 `~/.hermit-ai-dev/token`。无窗口环境（CI、SSH）用 `HERMIT_NO_DESKTOP=1 pnpm dev`。

生产构建并启动：`pnpm start`（默认 http://localhost:8787，令牌在 `~/.hermit-ai/token`）。

原生手机壳：`pnpm app:android:install`（Android）、`pnpm app:ios`（iOS）；它们加载 server 的 Web UI，只补扫码、令牌、返回、系统栏等浏览器做不了的部分。实现、命令与桥契约见 [docs/MOBILE-APP.md](docs/MOBILE-APP.md)。

开发细节、测试与桌面打包见 [开发与测试](docs/DEVELOPMENT.md)；手机/外网访问见 [远程访问](docs/REMOTE-ACCESS.md)。

## 技术架构

```
浏览器 / 桌面壳 / 手机
        │  WebSocket /ws、/ws/term + REST /api
        ▼
   Node 服务端（唯一执行点）
   ├─ agent/     RunManager、Claude Agent SDK、后台任务
   ├─ claude/    jsonl 解析、会话操作、能力与扩展、Claude 设置
   ├─ costs/     费用索引（SQLite 账本）、定价与聚合
   ├─ http/      项目 / 会话 / 附件 / 文件 / Git API、鉴权
   ├─ read-model/ 会话投影、后台解析与对账
   ├─ terminal/  node-pty 池与 /ws/term
   ├─ state/     设备、配对、审计、应用状态
   └─ ws/        广播、快照、心跳
        │
        ├─ ~/.claude/projects/<项目>/<会话>.jsonl   与 CLI 共用，默认只读
        └─ ~/.hermit-ai/                            应用状态
```

- **服务端单点执行**：所有已授权客户端看到同一条运行流，不做轮询。
- **不造第二套 harness**：优先官方 SDK；SDK 没暴露的能力才走 CLI / stream-json。
- **会话文件只读**：`~/.claude/projects` 默认只读，唯一例外是用户主动触发的 Claude Code 原生重命名/删除。
- **状态外置**：置顶、归档、模型、上下文等放在 `~/.hermit-ai`，不改 jsonl。

完整模块、协议与数据流见 [架构说明](docs/ARCHITECTURE.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [贡献指南](CONTRIBUTING.md) | 环境、验证命令、代码约定、提交规范与 PR 流程 |
| [安全策略](SECURITY.md) | 漏洞报告渠道、支持范围与响应方式 |
| [架构说明](docs/ARCHITECTURE.md) | 进程模型、模块、协议、数据流 |
| [安全模型](docs/SECURITY.md) | 鉴权、来源白名单、终端与文件边界 |
| [使用说明](docs/USAGE.md) | 界面、会话操作、快捷键、通知 |
| [远程访问](docs/REMOTE-ACCESS.md) | 手机、Tailscale、HTTPS、配对 |
| [手机 App](docs/MOBILE-APP.md) | iOS/Android 原生壳、桥、配对、系统栏 |
| [配置与运维](docs/OPERATIONS.md) | 环境变量、数据目录、构建、排错 |
| [开发与测试](docs/DEVELOPMENT.md) | 脚本、测试、调试与代码约定 |
| [样式与主题](docs/CSS-ARCHITECTURE.md) | token、层叠、组件规范 |
| [桌面与远程实现](docs/DESKTOP-REMOTE.md) | Electron 壳、缓存、分页、后台任务 |
| [设备令牌](docs/DEVICE-TOKENS.md) | 配对码、多设备钥匙、撤销 |
| [会话视图](docs/CONVERSATION-INTEGRITY.md) | jsonl 视图解析、显示链、计划折叠 |
| [费用统计](docs/COSTS.md) | 用量来源、账本、定价与聚合 |
| [CLI 能力对照](docs/CLI-PARITY.md) | 每项能力与 CLI 的对应关系与已知差异 |
| [桌面更新](docs/DESKTOP-UPDATE.md) | 更新状态机、清单与发布资产 |

文档索引与维护规则见 [docs/README.md](docs/README.md)。

## 已知限制

- 不做账号系统、云端中转、第三方 CLI 适配，也不做内置代码编辑器。
- 不内置浏览器面板；重新引入前先定执行架构。
- 终端默认使用登录 shell；Windows 未验证。
- 桌面应用产出 macOS arm64 与 x64 两个 dmg；Windows/Linux 未验证。
- 已中断 run 中尚未写入 jsonl 的片段不做持久化；刷新后以磁盘记录为准。

## 贡献

欢迎 issue 和 PR。开始之前读 [贡献指南](CONTRIBUTING.md)：环境、验证命令（`pnpm verify`）、代码约定和提交规范都在里面。CI 在 ubuntu 与 macos 上跑格式、类型、单测、server 测试和 web 构建，并有独立的 e2e job（沙箱自带确定性语料），同时校验 i18n catalog 与 PR 标题格式。

安全漏洞不要开公开 issue，按 [安全策略](SECURITY.md) 的私密渠道报告。

## 许可证

本项目以 MIT 许可证发布，见 [LICENSE](LICENSE)。第三方组件与 Claude Code 二进制仍受各自的许可证约束，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

桌面发布包内置的 Claude Code 二进制保持 Anthropic 发布时的原样与签名。使用 Claude Code 受 [Anthropic 的条款](https://code.claude.com/docs/en/legal-and-compliance)约束；每个使用者需用自己的 Anthropic 凭据认证，Hermit 不代付、不转售、不中介 Claude 使用。
