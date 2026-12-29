# Third-party notices

Hermit 以 MIT 许可证发布。本项目使用的第三方组件保留各自的版权与许可证；完整依赖树、版本与 integrity 以 `pnpm-lock.yaml` 和每个包内的 `LICENSE` 为准。

## 直接依赖

| 组件 | 许可证 | 用途 |
| --- | --- | --- |
| `@anthropic-ai/claude-agent-sdk` | Anthropic SDK License（见包内 `LICENSE.md`） | 执行 Claude Code 会话 |
| `express` | MIT | HTTP API |
| `ws` | MIT | WebSocket 服务端 |
| `compression` | MIT | HTTP 压缩 |
| `node-pty` | MIT | 服务端 PTY |
| `tsx` | MIT | TypeScript 运行 |
| `react` / `react-dom` | MIT | 前端框架 |
| `@floating-ui/react-dom` | MIT | 浮层定位 |
| `@lingui/core` / `@lingui/react` | MIT | 国际化 |
| `@xterm/xterm` / `@xterm/addon-fit` / `@xterm/addon-web-links` | MIT | 终端前端 |
| `lucide-react` | ISC | 界面图标 |
| `qrcode` | MIT | 配对二维码 |
| `react-markdown` | MIT | Markdown 渲染 |
| `rehype-highlight` | MIT | 代码高亮 |
| `remark-gfm` | MIT | GFM 扩展 |
| `electron` | MIT | 桌面壳 |
| `electron-builder` | MIT | 桌面打包 |
| `electron-updater` | MIT | 桌面自动更新 |
| `esbuild` | MIT | 桌面构建 |
| `vite` | MIT | 前端构建 |
| `style-dictionary` | Apache-2.0 | 生成主题 token |
| `typescript` | Apache-2.0 | 类型检查 |
| Node.js（固定版本 v24.24.0，见 `desktop/node-runtime.json`） | MIT | 便携运行时（随桌面发布包分发；许可证文本在包内 `node/LICENSE`） |

构建与开发工具（Biome、Playwright、Lingui CLI、concurrently、fake-indexeddb 等）不随运行产物分发，许可证见各自包内的 `LICENSE`。

## Anthropic 组件

`@anthropic-ai/claude-agent-sdk` 与随桌面发布包分发的 Claude Code CLI 二进制由 Anthropic PBC 提供，受 Anthropic 的条款约束，不属于本项目 MIT 许可证的授权范围。

桌面发布包内的 Claude Code 二进制来自 Anthropic 发布的 SDK 平台包，**未做任何修改**，保留 Anthropic 的 Developer ID 签名（Team ID `Q6L2SF6YDW`）。Hermit 只调整可执行位，不重签、不修改二进制，也不移除或限制其内置认证方式。

使用 Claude Code 受以下条款约束：

- [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- [Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms)
- [Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms)

每个使用者必须用自己的 Anthropic API key、Claude 订阅凭据或第三方推理凭据认证，费用记在用户自己的协议下。Hermit 不代付、不转售、不中介 Claude 使用，也不提供自己的 Claude.ai 登录。本项目与 Anthropic 没有隶属或背书关系；Hermit 的名称和 logo 不使用 Anthropic 的商标，也不暗示 Anthropic 的认可或合作。

## 字体

界面使用系统字体，不随附第三方字体文件。
