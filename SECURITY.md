# 安全策略

Hermit 的资产是「以运行 server 的用户身份执行命令」的能力。鉴权、来源白名单、终端、文件访问和 Claude 设置的完整边界见 [docs/SECURITY.md](docs/SECURITY.md)。

本文只说明**如何报告安全漏洞**。

## 支持范围

项目仍处于 0.x 阶段，只为最新 `main` 和最新发布版本提供安全修复，不维护旧版本分支。

## 报告方式

**不要用公开 issue 报告安全漏洞。**

请使用 GitHub 的私密漏洞报告：

<https://github.com/nfreeness/hermit/security/advisories/new>

如果该入口不可用，先开一个不含细节的 issue 说明需要私密渠道，维护者会回复联系方式。

报告里请包含：

- 受影响的版本或提交
- 复现步骤或最小验证代码
- 影响范围：能做什么、需要什么前置条件（本机访问、已配对设备、公网入口等）
- 你建议的修复方向（可选）

## 响应

这是个人维护的开源项目，响应按尽力而为处理。通常会在 7 天内确认收到，并在确认后说明修复计划。修复发布前请不要公开细节。

## 在范围内

- 绕过鉴权、设备令牌或 Origin/Host 允许列表
- 来源白名单绕过、路径穿越、受保护根逃逸
- 令牌、配对码或设备钥匙泄漏
- 通过消息内容、文件预览或 HTML/SVG 打开触发的脚本执行
- 未授权写入 `~/.claude` 设置或 `~/.claude/projects`
- 远程连接被撤销后仍能继续执行或读取

## 不在范围内

- 持有有效令牌或已配对设备的用户主动执行命令。那是产品功能。
- 本机磁盘被读取。`token` 与 `devices.json` 是 0600，读到即失守。
- 浏览器 localStorage 被 XSS 读走；CSP 是另一个独立问题。
- 依赖包的漏洞。请报告给对应上游，本项目会通过依赖升级跟进。
- 拒绝服务、缺少速率限制等可用性问题，除非能证明会直接导致未授权访问。

## 维护者清单

仓库管理员需要在 GitHub 上完成两项设置，否则上面的链接不可用：

1. Settings → Code security → 开启 **Private vulnerability reporting**。
2. Settings → Code security → 开启 **Dependabot alerts** 与 **Dependabot security updates**。
