# Codex 插件清单读已安装接口

Status: accepted (2026-12-02)
这不是现状依据；当前行为见 [CLI-PARITY.md](../CLI-PARITY.md#4-codex-运行时) 与 [ARCHITECTURE.md](../ARCHITECTURE.md#5-运行模型)。

## 问题

插件页原先默认读 `plugin/list`。该方法的默认响应不仅包含本地 marketplace，还会带上远程精选目录；本机 codex-cli 0.172.0 实测有 17,099 个目录项，单行 JSON 约 50 MB。app-server 客户端把单行超过 16 MiB 视为坏流并 dispose 整个共享操作连接，插件页因此显示 `codex app-server produced an oversized message`，且每次进入 tab 都会重试并再次杀掉连接。

页面实际只展示已安装/已启用的插件，为一个 20 行左右的清单付 50 MB 响应没有必要。

## 决定

- 首选 `plugin/installed`（0.132+）。它只返回已安装插件及其 enabled 状态，响应约 40 KB，仍带 marketplace 分组与 load errors，投影代码无需分叉。
- 运行时没有该方法时回退 `plugin/list`，并显式传 `marketplaceKinds: ['local', 'workspace-directory', 'shared-with-me']`。app-server 对未知方法返回的是 `-32600 invalid request` 的 `unknown variant`，不是 JSON-RPC 的 `-32601`；两种形状都按方法缺失处理，且只匹配消息里出现的方法名，避免把非法参数误判成方法不存在。这三个值在 `marketplaceKinds` 引入时（0.130）就存在；0.133/0.142 才加入的 `vertical`、`created-by-me-remote` 不在回退请求里，否则 0.130–0.131 会以 `-32600 unknown variant` 拒绝整个请求。更早的版本忽略未知字段，行为与修复前一致。
- 两个方法都不存在时移除模块；其他错误继续沿用「保留上次结果并标 stale / 返回 error-only 模块」。
- 不抬高 app-server 客户端的 16 MiB 单行上限。它是坏流保护，问题在调用方请求了不需要的目录。

## 考虑过的方案

- **抬高上限或改为流式解析**：能消除报错，但每次打开插件 tab 仍要传输和解析约 50 MB，内存与耗时都不合理，只是掩盖问题。否决。
- **继续 `plugin/list`，传全量 5 个 marketplaceKinds**：0.172 上响应降到 0.3 MB，但需要回退的旧版本会拒绝后加入的枚举值；而且过滤掉默认远程目录后，远程 marketplace 的已安装项也不在结果里。否决。
- **按 marketplace 分页/逐个读取**：协议没有分页参数，远程目录仍会一次返回。否决。

## 代价

- 0.132 之前的运行时走回退，看不到远程 marketplace 的已安装项；本地、bundled、curated 的安装项仍正常。已在 CLI-PARITY 写明。
- `plugin/installed` 是较新的方法，能力探测失败时模块在进程内保持移除，重启 server 后重新探测；沿用原有能力位语义。
- 旧的错误码 `plugin_list_timeout` / `plugin_list_failed` 保持不变，避免影响现有模块错误展示。

## 验证

- 本机 0.172.0 直接探测：`plugin/installed` 40,369 B、4 个 marketplace、22 项已安装；`plugin/list` 默认 51,837,408 B。
- 单测覆盖首选、回退参数、回退失败、两个方法都缺失与能力位保持。
- 真实 UI 打开扩展页 → Codex →「插件」，确认不再出现 oversized，分组与已安装项正常显示。
