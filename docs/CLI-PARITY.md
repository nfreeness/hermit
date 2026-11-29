# CLI 能力对照

这份表登记「CLI 已有的能力 → Hermit 怎么处理 → 是否有意偏离或仍是缺口」。它不重复功能细节，具体契约以链接文档和代码为准；新增或改变执行、会话、权限语义的功能，先在这里找到对应行，再决定补齐、明确不做，还是记录偏离。

状态口径：

- **一致**：Hermit 复用 CLI 的语义，或在同一语义上只做呈现。
- **有意偏离**：行为与 CLI 不同，但原因已记录。
- **已知缺口**：CLI 有、Hermit 还没有；不要假设已经支持。
- **工作台扩展**：CLI 没有对应物，是 Hermit 在不改变执行语义的前提下补的能力。

## 1. 会话与上下文

| 能力 | CLI / SDK 语义 | Hermit | 状态 |
| --- | --- | --- | --- |
| 新建 / 继续 | `query` 带 `resume` 时按会话 id 继续；首轮由 CLI 决定 session id | 新建草稿，init 报出 id 后固定；继续走同一份 jsonl | 一致 |
| 首轮工具集 | CLI 在首个请求前等 MCP server 连接完成，工具进入该轮工具集 | 每个 run 推首条 prompt 前轮询 `mcpServerStatus()` 到无 pending（5 秒封顶），慢 server 也不阻塞回合 | 一致 |
| 分叉 | SDK `forkSession` 从指定位置分叉 | 服务端把切点移到回合结束；压缩前的回复也能分叉 | 一致，切点按回合边界 |
| 编辑重发 | `resumeSessionAt` 从指定消息前续写 | 在同一文件写兄弟分支；服务端确认新 turn 落地后才放行 | 一致，额外有确认闸门 |
| 压缩 | CLI `/compact` 重写上下文并留下 boundary | 空闲时直接发送 `/compact`；运行中排队到回合结束（按钮和手输一致），`Ctrl+Enter` / `Cmd+Enter` 则切开当前回合立即执行；命令只发文本，草稿图片保留 | 一致 |
| rewind | CLI `/rewind` 会留下被放弃的行和文件快照 | 能解析 rewind 后的视图，但工作台不提供回滚入口 | 已知缺口 |
| 分支查看 / 切换 | resume 时由 checkpoint 和叶子裁决 | 解析叶子并显示分支徽标；没有持久钉选，也不提供显式切换 | 已知缺口 |
| 删除 / 重命名 | SDK 原生操作写会话文件 | 只由用户主动触发时调用原生操作 | 一致；这是 `~/.claude/projects` 只读的唯一例外 |
| 标题 | 显式 `custom-title` / `ai-title` 优先，否则回退首条用户消息 | 同样优先显式标题；技能开头的会话按 init 技能名补 `ai-title` | 部分差异：非技能 message-first 命令和技能别名不补 |
| `/clear` | CLI 本地命令，可能把运行移到新 session id | 发送命令并跟随新的会话 id | 一致 |
| `/goal` | CLI 本地命令，状态写在 transcript | 原生目标条；设置/清除都发 `/goal` | 一致 |

视图解析、分支与压缩的详细规则见 [CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)。

## 2. 执行、权限与提示词

| 能力 | CLI / SDK 语义 | Hermit | 状态 |
| --- | --- | --- | --- |
| 权限模式 | 六种模式；CLI 2.1.283+ 交互会话默认 `auto`（不可用时回退 `default` / Manual）；危险操作按规则询问 | 服务端按会话保存模式；新会话未选过时从 `auto` 开始，设置禁用 auto 时回退 `default`；权限 chip 在会话运行中或空闲时切换，询问卡片提供拒绝/允许一次/持久规则 | 一致；外部 CLI 对已有会话的实时模式变更见下方缺口 |
| 系统提示词 | `claude_code` preset、`none`、custom/append | 默认走 preset；按会话固化 binding，编辑库不影响已建会话 | 一致；固化方式是有意偏离，见 [决策](decisions/2026-11-18-system-prompt-binding.md) |
| 模型 / 推理等级 | SDK 选项；运行中可切换 | 会话记录意图与实际值；能力列表来自 init | 一致 |
| Slash 命令 / 技能 | CLI 解析并执行；技能可能触发 CLI 自己的标题生成 | Composer 提供命令面板，按原文发送；技能开头补标题 | 一致 |
| 文件 / 目录引用 | `@` 补全文件与目录；文件在 25k token 内内联内容，目录只给列表 | Composer 补全项目内文件与目录（空格分词 + 每段前缀匹配，Tab / 行尾箭头进入目录，面包屑回上级），插入 `@相对路径`；内容与目录列表交给 CLI 展开 | 一致；补全范围限于当前会话的项目 |
| 计划模式 | CLI 计划模式与批准；批准菜单按会话是否用过 bypass 给目标 | 计划卡、批准卡；批准目标由服务端按 bypass 事实与设置禁用项计算，经 SDK 会话级 setMode 应用 | 一致；空计划只提供手动批准 |
| 队列 / 插话 | CLI 的 steer / 排队；运行中插入的消息并回当前回合，上一回合结束后再发才开新回合 | 运行中 Enter 排队、`Ctrl+Enter` / `Cmd+Enter` 立即切开当前回合；暂停后插话开新回合，运行中插话沿用当前回合；队列可编辑、暂停 | 一致 |
| 后台任务 / 子代理 | SDK `task_*` 事件；后台工作可在回合结束后继续 | 合并 SDK 与 transcript 两份任务来源；右栏查看、逐个停止 | 一致，额外有工作台 |
| 侧边提问 | `/btw` 是对会话的临时 resume，不落盘 | 底层保留；右栏不再提供新建入口，只有历史 sidechat tab | 有意偏离 |
| 外部会话 | CLI / 其他客户端可以持有同一份 transcript | 只读识别 `busy` / `held`；真实 CLI 写 `sdk-ts` 时按控制终端识别为交互式 | 差异：只观察，不接管 |
| 会话文件 | 追加式 DAG，CLI 写入 | 默认只读；解析以 CLI `--resume` 为对照 | 一致 |

运行模型见 [ARCHITECTURE.md §5](ARCHITECTURE.md#5-运行模型)，外部持有与计划折叠见 [CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)。

回合的起点与用时按 CLI 的口径：一个 run 可以包含多个回合，起点由服务端在回合开启时记录并随运行状态下发，不借用 run 的启动时间；拿不到起点时顶部不显示时长。用时是模型活动时长，与 `turn_duration` 一致——等后台任务时冻结，恢复后继续累计；完成时优先用 CLI 的原生时长，同一回合在 transcript 里分多段时相加，缺省用本回合的活动累计。唤醒行的原生时长可能含等待、甚至跨回合，累计超过该回合自身墙钟跨度时不采信。外部 CLI 没有 Hermit run，继续按 transcript 的回合起点计时。理由见 [决策](decisions/2026-11-27-turn-clock.md)。

会话的权限模式由 Hermit 的 `app-state` 保存，作为服务端启动下一次运行、计算计划批准目标和刷新后恢复 UI 的唯一权威；transcript 里的 `permission-mode` / prompt 字段只在会话还没有 Hermit 记录时兜底。计划批准使用 SDK 的会话级 `setMode`，不写用户或项目 settings。CLI 的 `manual` 是 `default` 的别名，Hermit 内部仍用 `default`。

**已知缺口**：外部 CLI 在已有会话里切换模式后，Hermit 不会实时把该变更对账回 `app-state`；在用户于 Hermit 再次切换之前，下一次 Hermit 运行会沿用自己保存的模式。外部 CLI 独占运行期间的模式显示也以 transcript 的最新解析为准，但不会覆盖已保存的选择。

**已知缺口**：CLI 近期会话几乎不写 `turn_duration`。这类回合在运行结束、运行状态被清理后，digest 回退为 transcript 的回合跨度，等后台任务的时间会被算进去；运行中的状态行与 `turn_end` 仍按活动累计。刷新页面同样回到跨度口径。

## 3. 扩展、配置与观测

| 能力 | CLI / SDK 语义 | Hermit | 状态 |
| --- | --- | --- | --- |
| 插件 / 技能 / Hooks / MCP | 读 Claude 配置与项目配置；`enabledPlugins` 按 user < project < local 逐 key 合并；插件技能不受 `skillOverrides` 影响 | 读取 CLI 实际使用的配置，写入前复校验；固定入口按全局与各项目分组，内置插件并入全局组，项目组只列项目自有或覆盖的条目、不重复全局条目，项目开关写本机设置；插件详情列出全部安装副本 | 部分差异：内置/技能目录插件只能停用，MCP 全局组只列定义；单条 Hook 没有项目级开关，沿用全局的 Hook 只在全局组列出 |
| Hooks / 状态反馈 | `system/informational` 按级别显示；`info` 只在 transcript 模式 | 映射为 notice；`info` 不显示 | 一致 |
| Claude 设置 | 用户 / 项目 / 本地三层 `settings.json` | 直接编辑同一批文件；表单覆盖原生键 | 一致 |
| 系统提示词库 | CLI 没有独立的提示词库 | Hermit 自己的库 + 会话 binding | 工作台扩展 |
| 费用 / 用量 | CLI 在 transcript 里写 token 与 cost-state | 扫描 transcript 聚合并计价；运行型来源尚未接入 | 工作台扩展 + 已知缺口，见 [COSTS.md](COSTS.md#6-已知缺口运行型用量) |
| 终端 | CLI 没有终端界面 | 服务端 PTY，归创建它的窗口独占 | 工作台扩展 |
| 远程 / 多端 | CLI 是单机进程 | 设备钥匙、配对、Tailscale / 反代 | 工作台扩展，见 [DEVICE-TOKENS.md](DEVICE-TOKENS.md) |
| 通知 / 未读 / 归档 / 置顶 / 搜索 | CLI 没有跨端列表状态 | 服务端保存未读与列表状态；客户端只留视图状态 | 工作台扩展 |

## 4. 明确不做

- 账号系统、云端中转、第三方 CLI 适配、内置代码编辑器和内置浏览器面板。
- Windows 的 PTY 与桌面产物未验证；Linux 桌面未验证。
- 已中断 run 中尚未写入 jsonl 的片段不做持久化。

边界见 [README](../README.md#已知限制)、[SECURITY.md](SECURITY.md) 与 [MOBILE-APP.md](MOBILE-APP.md#8-验证状态)。

## 5. 维护规则

- 只登记改变执行、会话、权限、jsonl 语义的能力；不维护完整的 CLI flag 清单。
- 新增能力先读 CLI 实际行为，再更新本表对应行和 owner 文档。
- 有意偏离必须有决策记录或文档中的理由；已知缺口不要写成「暂不支持」这类会过期的承诺。
- 发现代码与本表不一致时，先改表和 owner 文档，再改实现。
