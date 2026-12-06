# Codex 插件启停与详情按需读取

Status: accepted (2026-12-02)
这不是现状依据；当前行为见 [CLI-PARITY.md](../CLI-PARITY.md#4-codex-运行时) 与 [ARCHITECTURE.md](../ARCHITECTURE.md#5-运行模型)。

## 问题

Codex 扩展页的插件模块只有清单：`plugin/installed` 返回已安装插件与 enabled 状态，页面按 marketplace 分组后不能点开、不能启停。运行时没有 plugin enable/disable RPC，插件页因此是只读的。

同时 Codex 技能只有列表，没有详情；`skills/list` 已经给出每个技能的 `SKILL.md` 路径，内容读不到就无法判断一个技能做什么。

## 决定

- **启停写 `config.toml` 的 `[plugins."<id>"] enabled`**，但只经运行时的 `config/batchWrite`，不直接编辑文件：`edits: [{ keyPath: 'plugins.<id>.enabled', value, mergeStrategy: 'upsert' }]`，带用户层的 `expectedVersion`，写后 `reloadUserConfig: true`。运行时的合并、锁与版本校验保持权威。
- **写目标固定为用户层**：取 `type === 'user' && !profile` 的 layer 的 `version` 与 `file`；profile overlay 有独立版本，不能当成 `filePath`。`config/read`、层选择与写入放在同一个 `enqueueConfigWrite` 任务里，与设置页保存共用队列，避免互相制造版本冲突。
- **enable 的事实源是 `plugin/installed` 的列表值**。`plugin/read` 的 summary 在远程 marketplace 上可能与列表不一致，只用来取描述、技能、Hooks、MCP、应用等内容字段。
- **详情按需读**：点开插件时才 `plugin/read`，进程内按 id 缓存 60 秒；列表不预取。缓存与清单索引在启停后一起清空。
- **只接受清单里的 id**：id 含 `.` 时拒绝（keyPath 是点分解析，会寻址到别的键）；不在已安装清单中的 id 不写。
- **技能详情只读清单路径**：`skills/list` 的 `path` 是 `SKILL.md` 文件；只允许当前 overview 快照（并上按项目快照）列出的路径，按 `path.resolve` 词法比较，512 KiB 截断。不为详情新开按目录的 inventory key。
- **写响应不等待技能与 MCP 重读**：插件启停只读插件清单作答；服务端先失效清单，在后台刷新页面同源的 overview 快照，完成后才广播。刷新段按写入类型收窄（插件 → skills + MCP，技能 → skills，MCP → mcp），其他运行时仍立即广播。
- **“尚未刷新”不等于读失败**：plugins-only 响应里，快照刚被失效标成 stale，此时只有确有 `error`/`mcpError` 才向页面报 stale。

## 考虑过的方案

- **直接编辑 `config.toml`**：实现简单，但绕开运行时的版本、锁与 profile 合并，外部同时修改就会互相覆盖。否决。
- **用 `plugin/read` 的 `summary.enabled` 当开关状态**：远程 marketplace 的 summary 与 `plugin/installed` 不一致，详情会和列表打架。否决。
- **在列表响应里预取每个插件的详情**：插件数不多时也会把打开页面变成 N 次串行 RPC，且大多数卡片不会被点开。否决。
- **启停响应等技能与 MCP 一起刷新**：保证一次响应就是完整状态，但 MCP 单次读取上限 30 秒，开关反馈会被一个无关段拖住。改为插件常亮、其余后台刷新后再广播。

## 代价

- 插件启停后，其他窗口要等后台刷新完成才收到广播；发起窗口还会在后台再拉一次整页，短暂的旧技能/MCP 列表是可能的，刷新落地后恢复。
- `config/batchWrite` 对 `plugins.<id>.enabled` 的实际写入与 `reloadUserConfig` 是否让运行中的会话立即跟随，需要在真实配置上实测；不跟随时需重开会话。
- `plugin/read` 不含安装目录，详情不显示安装路径；远程 marketplace 的详情依赖 `remoteMarketplaceName`，失败时只影响弹层，不影响列表。
- 旧版本运行时若没有 `plugin/read`，详情接口报错而开关仍可用。

## 验证

- 单测：索引、详情映射与缓存（注入 request seam，不拉起 app-server）、远程 summary 与列表 enabled 不一致、启停参数与用户层选择、含点/未知 id 拒绝、版本冲突、技能路径允许与 512 KiB 截断、plugins-only 的模块完整性与 stale 收敛、路由广播时序。
- 真实 UI 在备份配置后切换开关，确认 `[plugins."<id>"] enabled` 变化并恢复。
