<div align="center">

<a href="https://github.com/nfreeness/hermit"><img src="docs/assets/icon.png" width="112" alt="Hermit"></a>

# Hermit

### 本地优先的 AI 工作台

**任务、会话、项目、文件、Git、终端和用量，一处掌握。**<br>
浏览器、桌面和手机看到同一份实时状态；任务做到哪、卡在哪、下一步都回到任务上。<br>
执行交给可插拔的 agent 运行时：Claude Code 和 Codex 已接入，更多在接入中。

[![Release](https://img.shields.io/github/v/release/nfreeness/hermit?label=release&color=111111)](https://github.com/nfreeness/hermit/releases/latest) [![License](https://img.shields.io/badge/license-MIT-111111)](LICENSE)<br>
![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white) ![iOS](https://img.shields.io/badge/iOS-000000?logo=apple&logoColor=white) ![Android](https://img.shields.io/badge/Android-3DDC84?logo=android&logoColor=white) ![Web](https://img.shields.io/badge/Web-4285F4?logo=googlechrome&logoColor=white)

**[下载](https://github.com/nfreeness/hermit/releases/latest)** &nbsp;·&nbsp; **[快速开始](#快速开始)** &nbsp;·&nbsp; **[文档](docs/README.md)** &nbsp;·&nbsp; **[贡献](#贡献)** &nbsp;·&nbsp; **简体中文** · [English](README.en.md)

<br>

<a href="docs/assets/demo.mp4"><img src="docs/assets/demo.gif" width="800" alt="Hermit：项目、双运行时、变更、终端、插件、用量与手机审批"></a>

</div>

<br>

## Hermit 适合你吗？

同一个项目里，会话越开越多；同一台电脑上，项目越做越多。你想知道的不是“有哪些会话”，而是“现在该做什么、哪件事卡住了、下一步是什么”。Hermit 把这些放在会话之上：

- **任务是一等对象**：任务可以先没有会话，也可以关联多个会话；看板是承诺层，会话是执行证据。任务层正在开发中。
- **更换运行时不用换工作台**：Claude Code 和 Codex 都接进来，新建会话时选一个；一个会话从创建起绑定一个运行时，界面按它实际声明能力收窄。
- **一处看全局**：项目、会话、文件、Git、终端、扩展、用量和远程访问都在同一个工作区，手机、浏览器和桌面共用一份状态。
- **执行留在你的电脑上**：服务端单点执行，浏览器只负责显示和输入；会话记录仍归各自运行时，Hermit 不改写。

如果你只需要一个 CLI 的图形界面，不需要任务、全局视图或多端，Hermit 可能偏重。

## 快速开始

**1 · 安装。** 从 [Releases](https://github.com/nfreeness/hermit/releases/latest) 下载 macOS 安装包（Apple Silicon / Intel），或从源码运行：

```bash
pnpm install
pnpm dev            # server :8788 + Vite :5173 + 桌面窗口
```

`pnpm dev` 使用独立状态目录 `~/.hermit-ai-dev`，首次打开的令牌在 `~/.hermit-ai-dev/token`。无窗口环境（CI、SSH）用 `HERMIT_NO_DESKTOP=1 pnpm dev`。

**2 · 添加项目。** 打开应用，在侧栏添加一个本地目录。会话记录从各运行时自己的存储里读，项目按目录归并。

**3 · 新建会话，选运行时。** 选 Claude Code 或 Codex，开始第一轮。每个运行时的权限、计划、编译、slash 命令按它自己的语义工作。

环境：Node.js 24.24（仅 24.x，与 Electron 内置 Node 对齐；版本见 `.node-version`）、pnpm、至少一个已接入的运行时（Claude Code CLI 或 Codex），并在终端里能直接使用。生产构建用 `pnpm start`（默认 http://localhost:8787，令牌在 `~/.hermit-ai/token`）。

原生手机壳：`pnpm app:android:install`（Android）、`pnpm app:ios`（iOS）；它们加载 server 的 Web UI，只补扫码、令牌、返回、系统栏等浏览器做不了的部分。实现与桥契约见 [手机 App](docs/MOBILE-APP.md)。

## 功能

### 任务（开发中）

看板、收件箱、任务详情，以及从任务开始会话。任务可以没有会话，也可以关联多个会话；进度由执行事实派生，不靠手工拖状态。任务、提案和证据是 Hermit 自己的数据，放在 `~/.hermit-ai`，不写进任何运行时的会话记录。

任务跟进、汇报和整理也由你选择的已接入运行时执行；Hermit 只提供任务状态、事件、调度和上下文，不自建 bot 或 agent 循环。

### 运行时

新建会话时选择 Claude Code 或 Codex。一个会话从创建起绑定一个运行时，不中途切换；切换运行时是新建会话。每个运行时按自己的能力收窄界面，不假装都支持。

Hermit 不实现自己的 agent 运行时：执行、会话和权限语义以对应运行时自己的行为为准。新增运行时需要实现 Hermit 的运行时契约并自行提供读侧，不是改一个配置项。

### 会话与工作区

添加本地项目、浏览各运行时的会话记录、新建/继续、全局搜索、置顶、归档、重命名、删除、分叉；项目内拖拽排序，手动 / 最近更新两种排序跨设备同步。对话支持流式文本、思考过程、工具调用与结果、TodoWrite 待办、子代理、后台任务、图片、耗时/花费和复制回复。

工作区是左侧主菜单 + 项目树 + 聊天 + 右侧工作台 + 底部真实 PTY 终端；面板可拖拽，尺寸、开关与侧栏折叠状态持久化。右栏提供只读文件浏览与预览、只读 Git 状态/diff、子代理和后台任务；正文里的文件引用可以在应用内预览并定位到行。

### 输入与交互

`@` 引用会话、项目文件和文件夹；`/` 打开技能与命令面板；手动压缩 `/compact`。普通 / 计划 / 目标三种模式，计划批准卡、原生 `/goal` 状态条，权限档位与运行时一致，模式由服务端保存。

### 多端

浏览器 / PWA、macOS 桌面 App（Electron 薄壳）、iOS App、Android App 共用同一份 Web UI。服务端单点执行，WebSocket 广播；会话、运行状态和任务状态在各端一致，终端、布局、当前会话和滚动位置留在窗口本地。

### 扩展、用量与远程

插件 / 技能 / Hooks / MCP 面板，按全局、内置与项目分组；按项目与时间聚合的用量分析；外部 CLI 与桌面会话状态；远程连接与设备配对。

## 技术架构

```
浏览器 / 桌面壳 / 手机
        │  WebSocket /ws、/ws/term + REST /api
        ▼
   Node 服务端（唯一执行点）
   ├─ agent/      RunManager、运行时注册表、后台任务
   ├─ claude/     Claude Code 读侧、能力、扩展与设置
   ├─ codex/      Codex 连接与读侧
   ├─ costs/      费用索引（SQLite 账本）、定价与聚合
   ├─ http/       项目 / 会话 / 附件 / 文件 / Git API、鉴权
   ├─ read-model/ 会话投影、后台解析与对账
   ├─ terminal/   node-pty 池与 /ws/term
   ├─ state/      设备、配对、审计、应用状态
   └─ ws/         广播、快照、心跳
        │
        ├─ 各运行时的会话存储（默认只读，与对应 CLI 共用）
        └─ ~/.hermit-ai/   应用状态、任务、提案与证据
```

- **服务端单点执行**：所有已授权客户端看到同一条运行流，不做轮询。
- **不造第二套 harness**：不自己实现 agent 运行时；每个运行时按自己的原生协议执行，Hermit 只做统一驱动、呈现与组织。
- **运行时存储只读**：各运行时的会话文件默认只读，唯一例外是用户主动触发的该运行时原生重命名/删除。
- **状态外置**：置顶、归档、模型、上下文等放在 `~/.hermit-ai`；任务、提案与证据也属于 Hermit 自己的数据，不改写任何运行时的 transcript。

完整模块、协议与数据流见 [架构说明](docs/ARCHITECTURE.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [贡献指南](CONTRIBUTING.md) | 环境、验证命令、代码约定、提交规范与 PR 流程 |
| [架构说明](docs/ARCHITECTURE.md) | 进程模型、模块、协议、数据流 |
| [使用说明](docs/USAGE.md) | 界面、会话操作、快捷键、通知 |
| [远程访问](docs/REMOTE-ACCESS.md) | 手机、Tailscale、HTTPS、配对 |
| [手机 App](docs/MOBILE-APP.md) | iOS/Android 原生壳、桥、配对、系统栏 |
| [配置与运维](docs/OPERATIONS.md) | 环境变量、数据目录、构建、排错 |
| [开发与测试](docs/DEVELOPMENT.md) | 脚本、测试、调试与代码约定 |
| [样式与主题](docs/CSS-ARCHITECTURE.md) | token、层叠、组件规范 |
| [会话视图](docs/CONVERSATION-INTEGRITY.md) | 会话记录视图解析、显示链、计划折叠 |
| [费用统计](docs/COSTS.md) | 用量来源、账本、定价与聚合 |
| [运行时能力对照](docs/CLI-PARITY.md) | 每项能力与各运行时的对应关系与已知差异 |
| [安全模型](docs/SECURITY.md) | 鉴权、来源白名单、终端与文件边界 |

文档索引与维护规则见 [docs/README.md](docs/README.md)。

## 已知限制

- 不做账号系统、云端中转，也不做内置代码编辑器。
- 任务层开发中；在此之前，任务只能通过会话和现有工作台能力间接管理。
- 新增运行时需要实现 Hermit 的运行时契约，并自行提供读侧；不是改一个配置项。
- 不内置浏览器面板；重新引入前先定执行架构。
- 终端默认使用登录 shell；Windows 未验证。
- 桌面应用产出 macOS arm64 与 x64 两个 dmg；Windows/Linux 未验证。
- 已中断 run 中尚未写入会话记录的片段不做持久化；刷新后以磁盘记录为准。

## 贡献

欢迎 issue 和 PR。开始之前读 [贡献指南](CONTRIBUTING.md)：环境、验证命令（`pnpm verify`）、代码约定和提交规范都在里面。CI 按改动范围并行跑静态检查（格式、文档链接、CSS 未引用、死代码、类型）、平台测试、web 构建与分片 e2e（沙箱自带确定性语料），同时校验 i18n catalog 与 PR 标题格式；PR 与合并门禁按路由只跑受影响 e2e（共享层/未知路径回退全量），nightly 跑全量兜底。

安全漏洞不要开公开 issue，按 [安全策略](SECURITY.md) 的私密渠道报告。

## 许可证

本项目以 MIT 许可证发布，见 [LICENSE](LICENSE)。第三方组件与各运行时二进制仍受各自的许可证约束，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

桌面发布包内置的运行时二进制保持其发布时的原样与签名。使用 Claude Code 受 [Anthropic 的条款](https://code.claude.com/docs/en/legal-and-compliance)约束，使用 Codex 受 [OpenAI 的条款](https://openai.com/policies/terms-of-use/)约束；每个使用者需用自己的凭据认证，Hermit 不代付、不转售、不中介运行时使用。

本项目是非官方项目，与 Anthropic、OpenAI 均没有隶属或背书关系；Claude Code 由 Anthropic 提供，Codex 由 OpenAI 提供。
