# Codex MCP 按用户层已有条目管理

Status: accepted (2026-12-03)
这不是现状依据；当前行为见 [CLI-PARITY.md](../CLI-PARITY.md#4-codex-运行时) 与 [ARCHITECTURE.md](../ARCHITECTURE.md#5-运行模型)。

## 问题

Codex 扩展页的 MCP 模块原来只读：运行时只有 `mcpServerStatus/list` 的运行状态与 `config/mcpServer/reload`，没有 MCP 的增删改 RPC。用户要求对齐 Codex 桌面版的形态——分组、开关、编辑已有条目、卸载——但明确不做新增。

难点在配置里有凭据：`env` 与 `http_headers` 的值不能进列表、广播或持久化投影，写回时又不能把用户没改的密钥抹掉。

## 决定

- **只管理用户层已有条目**：写之前要求基础用户层（`type === 'user' && !profile`）里已存在该 `mcp_servers.<name>`；没有就拒绝，避免把项目或 profile 的定义复制进用户文件。不提供新增。
- **列表不带配置**：列表时用一次 `config/read`（`cwd: null`）取基础用户层，把运行状态里没有的自建条目补成行；行上只有名称、启用与传输。配置不进 inventory，也不进持久化投影。
- **详情按需读、凭据脱敏**：打开编辑弹窗时才读该条目，`env`/`http_headers` 的非空值统一返回 `[redacted]`。未改动的占位值在写回时从原配置还原；删除行才真正移除。输入字面量 `[redacted]` 无法表达该值，这是可接受的极端例外。
- **整对象替换保留未知键**：`config/batchWrite` 用 `keyPath: mcp_servers."<name>"`、`mergeStrategy: replace`，值由原条目与表单合并而成，因此 `startup_timeout_sec` 等页面未展示的键原样保留；删除用 `replace` + `null`。
- **写路径与设置页共用队列**：读取、校验与写入都在 `enqueueConfigWrite` 内，带用户层 `filePath`、`expectedVersion` 与 `reloadUserConfig: true`；外部改动导致版本不符时返回冲突，不覆盖。
- **重载是尽力而为**：写入成功后尝试 `config/mcpServer/reload`；有执行中的回合或后台任务时跳过，避免打断会话。配置已保存，卡片以配置的 `enabled` 为准，运行状态仍是 disabled 时显示「待重新加载」。
- **Codex 技能不提供卸载**：CLI 只有 `skills/config/write` 启停，没有删除技能文件的语义，因此技能详情只保留开关。

## 考虑过的方案

- **直接编辑 `config.toml`**：实现简单，但绕开运行时的版本、锁与 profile 合并，外部同时修改会互相覆盖。否决。
- **按字段 `config/value/write`**：一次保存要拆成多次写，删除嵌套表与数组时行为不确定，且每次都要重新处理版本。改用一次 `batchWrite` + 整对象替换。否决。
- **列表里带上完整配置**：编辑无需二次读取，但凭据会进入缓存、广播和持久化投影。否决。
- **支持新增 MCP**：超出本次范围，也没有现成的表单语义可对齐。暂不做。

## 代价

- 配置已改、运行时未重载时，列表与运行状态会短暂不一致；界面用「待重新加载」说明，而不是假装已生效。
- 编辑期间外部改了同一文件会报版本冲突，需要重新打开弹窗。
- 依赖运行时的 `config/read` 能看到用户层原文；读取失败时页面退化为只读列表，不阻塞技能与插件模块。
- 新增条目仍需用户手改配置或用 CLI。

## 验证

- 单测：用户层选择、脱敏、列表安全摘要、与运行状态合并、插件条目优先级、整对象写入保留未知键与密钥、传输切换、占位值缺原值时拒绝、URL/重复键校验、含点名称的 keyPath 引号。
- 隔离实例的真实 API 与 UI：停用/启用、编辑参数并保留 `ALPHA_TOKEN` 与 `startup_timeout_sec`、卸载后只删目标条目、非法写入返回 `config_value_invalid` 且不改文件；弹窗在浅色与深色下显示正常，卸载有二次确认。
