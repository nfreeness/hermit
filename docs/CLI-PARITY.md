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
| init 后即可见 | CLI 在 init 报出 session id，transcript 在首条 prompt 送达后才写 | run 拿到 id 时在 Hermit 状态里记一条起点（后端、目录、首个提示词的标题、开始时间）；列表、详情、操作响应在 transcript 进入读模型列表前认它，进入后同 id 去重并优先。无 transcript 的残留记录：支持预置 id 的 harness 用同 id 开启新会话，其余清理记录并拒绝续聊。只影响 Hermit 自己的记录，不改写 transcript | 工作台扩展 |
| 首轮工具集 | CLI 在首个请求前等 MCP server 连接完成，工具进入该轮工具集 | 每个 run 推首条 prompt 前轮询 `mcpServerStatus()` 到无 pending（5 秒封顶），慢 server 也不阻塞回合 | 一致 |
| 启动阶段 | CLI 在 init 报出 session id 后才接受首条 prompt；各后端 ready 的边界不同 | run 的可选 `stage` 只表示可观测推进：`starting` 已发起启动、`preparing` 运行时进程/连接/会话已就绪并在做启动准备、`running` 首条 prompt 已交给运行时（不代表模型已接收或开始输出）；未知不猜。Claude 在 init 帧处理完进入 `preparing`（继续等 MCP ready），首条 prompt 交给 SDK 后进入 `running`；Codex 在会话公布后进入 `preparing`，`turn/start`、`thread/compact/start` 或 `/goal` 成功后才进入 `running`。启动中止或失败不补报更后阶段 | 一致；只暴露真实可观测边界 |
| 分叉 | SDK `forkSession` 从指定位置分叉 | 服务端把切点移到回合结束；压缩前的回复也能分叉；会话被后台 job 或外部进程占用时只提供安全分叉（按最后已完成回合/完整快照计划，校验源与新文件内容，漂移返回 `session_fork_changed`） | 一致，切点按回合边界 |
| 编辑重发 | `resumeSessionAt` 从指定消息前续写 | 在同一文件写兄弟分支；服务端确认新 turn 落地后才放行 | 一致，额外有确认闸门 |
| 压缩 | CLI `/compact` 重写上下文并留下 boundary | 空闲时直接发送 `/compact`；运行中排队到回合结束（按钮和手输一致），`Ctrl+Enter` / `Cmd+Enter` 则切开当前回合立即执行；命令只发文本，草稿图片保留 | 一致 |
| rewind | CLI `/rewind` 会留下被放弃的行和文件快照 | 能解析 rewind 后的视图，但工作台不提供回滚入口 | 已知缺口 |
| 分支查看 / 切换 | resume 时由 checkpoint 和叶子裁决 | 解析叶子并显示分支徽标；没有持久钉选，也不提供显式切换 | 已知缺口 |
| 删除 / 重命名 | SDK 原生操作写会话文件 | 只由用户主动触发时调用原生操作 | 一致；这是 `~/.claude/projects` 只读的唯一例外 |
| 标题 | 显式 `custom-title` / `ai-title` 优先，否则回退首条用户消息 | 同样优先显式标题；watcher 只读新增字节，命中这两类标题行就重解析，运行中的会话也能跟上原生 AI 标题；技能开头的会话按 init 技能名补 `ai-title`，`onSessionTitle` 只作兜底 | 部分差异：非技能 message-first 命令和技能别名不补 |
| `/clear` | CLI 本地命令，可能把运行移到新 session id | 发送命令并跟随新的会话 id | 一致 |
| `/goal` | CLI 本地命令，状态写在 transcript；条件只接受文字 | 原生目标条；创建、编辑、清除都发 `/goal`，继续发一条普通消息（CLI 本身没有 resume 命令），加号「新建目标」只是把该命令写进输入框，没有第二个输入面。编辑复用主输入框并预填 `/goal <条件>`，取消/清空只退出编辑态、清掉目标编辑草稿，不发请求也不清目标；已有非目标草稿时不覆盖。派发接受后服务端进入 pending，命令落盘前不显示旧条件/旧 null；清除走固定 `/goal clear`，不消耗草稿、不硬停，活跃目标循环按 `now` steer，paused/blocked 或空闲走普通路径。回合结束但仍有后台任务时 run 处于 waiting-background：目标条显示「后台任务运行中」，不显示停止与继续（目标仍 active，等后台任务唤醒回合自动续跑），只有空闲时才显示「继续目标」。条件里的图片、会话引用和空 `/goal` 在发送边界拒绝，附件的上下文作为普通消息发送 | 一致 |

视图解析、分支与压缩的详细规则见 [CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)。

## 2. 执行、权限与提示词

| 能力 | CLI / SDK 语义 | Hermit | 状态 |
| --- | --- | --- | --- |
| 权限模式 | 六种模式；CLI 2.1.283+ 交互会话默认 `auto`（不可用时回退 `default` / Manual）；危险操作按规则询问 | 服务端按会话保存模式；新会话未选过时从 `auto` 开始，设置禁用 auto 时回退 `default`；权限 chip 在会话运行中或空闲时切换，询问卡片提供拒绝/允许一次/持久规则 | 一致；外部 CLI 对已有会话的实时模式变更见下方缺口 |
| 系统提示词 | `claude_code` preset、`none`、custom/append | Claude 默认走 preset；内置项由各运行时（harness）声明并经 `/api/backends` 交给客户端；每个会话按创建时的后端固化 binding，编辑库不影响已建会话；Codex 的默认是运行时自身的指令 | 一致；固化方式是有意偏离，见 [决策](decisions/2026-11-18-system-prompt-binding.md) |
| 模型 / 推理等级 | SDK 选项；运行中可切换 | 会话记录意图与实际值；能力列表来自 init | 一致 |
| Slash 命令 / 技能 | CLI 解析并执行；技能可能触发 CLI 自己的标题生成 | Composer 的命令面板与扩展页读同一份服务端清单，面板只列当前会话项目能执行的命令与技能（另加 Hermit 本机动作）；按原文发送，未知 `/xxx` 原样当文本、不报错；只有第一项技能交给 CLI 解析，其余 `/name` 保持文本；技能开头补标题。本机动作是否可用由能力位决定，不支持的发送被同一道检查拦下 | 一致 |
| 文件 / 目录引用 | `@` 补全文件与目录；文件在 25k token 内内联内容，目录只给列表 | Composer 补全项目内文件与目录（空格分词 + 每段前缀匹配，Tab / 行尾箭头进入目录，面包屑回上级），插入 `@相对路径`；内容与目录列表交给 CLI 展开 | 一致；补全范围限于当前会话的项目 |
| 计划模式 | CLI 计划模式与批准；批准菜单按会话是否用过 bypass 给目标 | 计划卡、批准卡；批准目标由服务端按 bypass 事实与设置禁用项计算，经 SDK 会话级 setMode 应用 | 一致；空计划只提供手动批准 |
| 队列 / 插话 | CLI 的 steer / 排队；运行中排队或并入当前回合的消息并回当前回合，立即发送（`now`）切开当前请求、新消息成为新回合（新 `promptId`，旧回合不写 duration），上一回合结束后再发才开新回合 | 运行中 Enter 排队、`Ctrl+Enter` / `Cmd+Enter` 立即发送；暂停后插话开新回合；立即发送按运行时语义处理：Claude 切开当前回合并把 live 回合 id 与时钟移到新回合（切前先结算并记录旧回合时长），Codex 的 `turn/steer` 并入当前回合；队列可编辑、暂停，会话遇到占用控制自动暂停且不自动恢复，继续/立即发送需通过写守卫。Claude 切回合后旧请求的迟到帧仍归旧回合直到旧 result 到达：服务端以 `openSlots` 与单调 `seq` 的游标归因帧（首帧单值 `user_message_uuid` 优先、列表从末尾回退；旧槽不把游标拉回），批合并回合按最后成员归属并在 result 一次关闭全部成员槽；迟到旧 result 不清停止计时、不改当前暂停/时钟/唤醒债或 run 结局，只记元数据日志；暂停唤醒 result 回显已关闭当前 prompt uuid（含无 wake 槽的成功/失败 frame-less 结局）仍按唤醒结局收尾，唤醒首帧回显已关闭当前 prompt uuid 时建/复用当前回合 wake 槽，旧回合已关闭槽的 echo 一律按旧帧处理。客户端按 `currentTurnId`（旧服务端由事件自身 turn id 派生）把旧回合的 live 残留与迟到帧归回旧回合，不改当前回合时钟、暂停或步骤活动；服务端步骤活动同样只取当前回合（旧 item 的块/工具事件不改当前步骤，`turn_end` 保留 item 归属供迟到帧过滤，清理点回收），实时、刷新与重载的回合顺序一致。真实探针确认了每回合帧标分布、唤醒无标记首帧与连续两次立即发送合并；未观察到的防御分支按同一契约覆盖测试 | 一致 |
| 后台任务 / 子代理 | SDK `task_*` 事件；后台工作可在回合结束后继续 | 合并 SDK 与 transcript 两份任务来源；右栏查看、逐个停止 | 一致，额外有工作台 |
| 侧边提问 | `/btw` 是对会话的临时 resume，不落盘 | 底层保留；右栏不再提供新建入口，只有历史 sidechat tab | 有意偏离 |
| 外部会话 | CLI / 其他客户端可以持有同一份 transcript | 统一识别为 `external` 占用控制（`running`/`waiting`/`idle`/`background`，含 Claude 后台任务与 Codex writer lock）；真实 CLI 写 `sdk-ts` 时按控制终端识别为交互式；写入与启动由统一守卫拒绝（`session_controlled`）或未知时阻塞（`session_state_unknown`），并保留输入 | 差异：只观察与守卫，不接管外部会话 |
| 后台会话 | `claude --bg` 创建的任务持有会话，停止前普通 `--resume` 被 CLI 拒绝 | 按 `~/.claude/jobs/<shortId>/state.json` 识别后台 job 并统一归入 `background` 占用控制（`running`/`blocked`/`finished`，动作 `stop`/`release`）；列表与详情带 live `control`，写操作被守卫拒绝；`POST /sessions/:id/control` 经 CLI 停止/释放并重扫验证，脏工作区返回 `session_background_dirty`；可安全分叉，不自动停止外部任务 | 一致；提供安全分叉与显式停止/释放，不自动停止 |
| 会话文件 | 追加式 DAG，CLI 写入 | 默认只读；解析以 CLI `--resume` 为对照 | 一致 |

运行模型见 [ARCHITECTURE.md §5](ARCHITECTURE.md#5-运行模型)，外部持有与计划折叠见 [CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)。

回合的展示契约跨运行时统一：同一套回合状态（工作中 / 等待中 / 已完成 / 已取消 / 已中断 / 失败）与同一个标题行；时长事实按运行时提供，不把某个运行时的墙钟算法强加给另一个。一个 run 可以包含多个回合，起点由服务端在回合开启时记录并随运行状态下发，不借用 run 的启动时间；拿不到起点时顶部不显示时长。Claude 的用时是 Hermit 活动时钟：暂停等后台任务时冻结；唤醒（任务通知）不恢复计时，首个模型流帧 `message_start`（或非 synthetic `assistant`）到来才恢复并上报 `assistant_started`，首帧前的唤醒准备与重试等待不计，首帧后活动段保持打开到再次暂停或结束，期间的重试计入。唤醒不切 UI 回合（带新 `promptId` 的 `<task-notification>` 行仍归原回合）；切回合（暂停后插话、`now` 立即发送、原生目标循环自动回合）前先结算并记录旧回合。Hermit 在 `turn_end` 或切回合时把最终 `workedMs` 记录到 Hermit 状态目录的 `turn-durations.json`（Claude 声明 `workedTime: 'hermit'`，Codex 声明 `workedTime: 'native'` 不写记录）；读侧在共享详情读管线（worker 的 full/compact/Codex/emptyBase 出口与 `store.getSession` 回退）按 `turn.id` 叠加记录，优先级 Hermit 记录 > 原生 `turn_duration` > 行跨度，返回新对象且不改 `TurnInfo.source` 枚举；记录摘要进入详情 ETag 与 worker 任务去重，记录变化即让旧 304/旧任务失效。这是有意的口径偏离：CLI 的 turn 墙钟/原生 `turn_duration` 会把唤醒等待与首帧前重试算进去，且不跨暂停合并；记录优先保证 live 与刷新/重启后的同一回合给出同一个数。外部 CLI / Desktop 会话和没有记录的旧会话仍按原生 `turn_duration`（同回合多段相加、超墙钟跨度不采信）优先、再回退 span。理由见 [决策](decisions/2026-11-27-turn-clock.md) 与 [决策](decisions/2026-12-17-turn-timing.md)。

暂停中的回合标题行显示「等待后台任务」或「继续处理中」加冻结的已工作时长（`paused && aborted` 显示已取消/已中断加冻结时长），不再显示「已完成」或「工作中」；收到首个模型帧后从冻结值转回「工作中」续算，`run.aborted` 不压制后续输出。打断回合内迟到的模型帧不改变该回合的打断归因：被中断回合的 `turn_end` 仍为 `aborted: true`，不报失败。打断归因只属于被切回合：其 `result` 被消费后，唤醒回合以自身结果为准（无模型帧即以错误 result 失败时立即上报失败，不沿用先前的打断）；唤醒回合 result 回显已关闭当前 prompt uuid（`user_message_uuid` 或仅 `user_message_uuids`，有无 wake 槽两种形状）时按 wake 结局正常收尾或立即上报失败，不产生第二个 `turn_pause`；更早回合已关闭槽的迟到 result 不改变当前暂停/时钟/唤醒债；后台任务结算后 CLI 未启动唤醒回合的 15 分钟守卫超时仍报 `wake_timeout`。`emit` 在入库/物化/广播前统一规范化：折叠运行时（Codex 的 `turn/steer` 等，`steerOpensTurn !== true`）的 `assistant_started.turnId` 统一为 Hermit prompt uuid，事件、live 累积、spool、快照与广播同源（中途 resync 不会把当前回合当旧回合）；native goal 新自动回合保留运行时 turn id 并推进当前回合，已见过的旧自动回合迟到帧不能回退当前回合，且旧帧不改时钟/暂停/步骤。实时视图按回合 `currentTurnId` 归位旧回合残留与迟到块（旧回合立即结算、不残留 spinner），重连/刷新快照与 resync 合并后也按最终 `currentTurnId` 结算旧回合未完成块（旧服务端无字段保持 legacy），且只有当前回合进入流式/思考/工具动画，当前回合身份由该 id 决定，尾部无 turn id 的 CLI notice/乐观 question 不把当前回合降级为已完成摘要、不额外显示运行指示；侧栏/手机第二行活动只取当前回合 assistant 行，实时、刷新与重载一致。

会话的权限模式由 Hermit 的 `app-state` 保存，作为服务端启动下一次运行、计算计划批准目标和刷新后恢复 UI 的唯一权威；transcript 里的 `permission-mode` / prompt 字段只在会话还没有 Hermit 记录时兜底。计划批准使用 SDK 的会话级 `setMode`，不写用户或项目 settings。CLI 的 `manual` 是 `default` 的别名，Hermit 内部仍用 `default`。

**已知缺口**：外部 CLI 在已有会话里切换模式后，Hermit 不会实时把该变更对账回 `app-state`；在用户于 Hermit 再次切换之前，下一次 Hermit 运行会沿用自己保存的模式。外部 CLI 独占运行期间的模式显示也以 transcript 的最新解析为准，但不会覆盖已保存的选择。

**已知缺口 / 退化路径**：CLI 近期会话经常不写 `turn_duration`。Hermit 驱动的 Claude 回合因为记录了 Hermit 的最终 `workedMs`，刷新/重启后仍与实时一致；但 Hermit 状态目录丢失、升级前没有记录的旧会话，或外部 CLI / Desktop 会话在无 `turn_duration` 时，digest 仍回退为 transcript 的回合跨度，等后台任务的时间会被算进去；这是接受的降级。Hermit 状态目录只写 `turn-durations.json`，不改写 `~/.claude` transcript。

## 3. 扩展、配置与观测

| 能力 | CLI / SDK 语义 | Hermit | 状态 |
| --- | --- | --- | --- |
| 插件 / 技能 / Hooks / MCP | 读 Claude 配置与项目配置；`enabledPlugins` 按 user < project < local 逐 key 合并；插件技能不受 `skillOverrides` 影响 | 读取 CLI 实际使用的配置，写入前复校验；固定入口按全局与各项目分组，内置插件并入全局组，项目组只列项目自有或覆盖的条目、不重复全局条目，项目开关写本机设置；插件详情列出全部安装副本 | 部分差异：内置/技能目录插件只能停用，MCP 全局组只列定义；单条 Hook 没有项目级开关，沿用全局的 Hook 只在全局组列出 |
| Hooks / 状态反馈 | `system/informational` 按级别显示；`info` 只在 transcript 模式 | 映射为 notice；`info` 不显示 | 一致 |
| Claude 设置 | 用户 / 项目 / 本地三层 `settings.json` | 直接编辑同一批文件；表单覆盖原生键 | 一致 |
| 系统提示词库 | CLI 没有独立的提示词库 | Hermit 自己的库 + 按运行时声明的内置项与会话 binding | 工作台扩展 |
| 费用 / 用量 | CLI 在 transcript 里写 token 与 cost-state | 扫描 transcript 聚合并计价；Claude Code 与 Codex 进同一份账本，费用页可按来源筛选；运行型来源尚未接入 | 工作台扩展 + 已知缺口，见 [COSTS.md](COSTS.md#6-已知缺口运行型用量) |
| 结构化日志 | CLI 没有统一的按 run 回查接口 | run 生命周期、两个 runner、权限/提问回答、HTTP 5xx 与带错误码的 4xx 写 `logs/server.jsonl`，行上带 `runId` / `sessionId` / `backend` / `turnId`（HTTP 为 `requestId`），`GET /api/diagnostics/logs` 按这些字段回查 | 工作台扩展，见 [OPERATIONS.md](OPERATIONS.md) |
| 终端 | CLI 没有终端界面 | 服务端 PTY，归创建它的窗口独占 | 工作台扩展 |
| 远程 / 多端 | CLI 是单机进程 | 设备钥匙、配对、Tailscale / 反代 | 工作台扩展，见 [DEVICE-TOKENS.md](DEVICE-TOKENS.md) |
| 通知 / 未读 / 归档 / 置顶 / 搜索 | CLI 没有跨端列表状态 | 服务端保存未读与列表状态；客户端只留视图状态 | 工作台扩展 |

## 4. Codex 运行时

Codex 是第二个运行时，走 `codex app-server` 的 JSON-RPC，不解析 `codex exec` 的文本。会话与 Claude 走同一份注册表、读模型和运行管理器，取舍见 [决策](decisions/2026-11-28-multi-harness.md)；多 harness 的协议形状与能力声明见 [harness 接入契约](decisions/2026-12-01-harness-contract.md)。

服务端与 UI 都以 harness 声明的能力位为准：能力位只覆盖有入口开关的能力（分叉、压缩、改名、删除、归档、目标、编辑重发、提问讨论、侧问、扩展、计划交接），未声明的入口不在 UI 出现，绕过 UI 的请求在服务端被拒绝。读侧形状（token、上下文用量、标题）、由运行时能力列表驱动的选择器（模型、推理档、slash 命令、图片）和按事件渲染的卡片不占能力位。每个能力位的消费点与实现入口登记在 `server/src/agent/feature-contract.ts`，契约测试保证「声明了就必须有实现」。分叉、压缩、改名与删除已接运行时自己的原生操作；编辑重发已接 `thread/revert`（按回合截断）；目标已接：Codex 运行时自己开续跑回合，Hermit 用一个长驻 run 持有该循环；侧问仍未接，返回 `side_question_unsupported`。计划批准不是 Claude 的 `ExitPlanMode` 卡：Codex 声明 `planHandoff`，计划模式空闲时由客户端显示「计划待实施」卡，调用 `POST /api/sessions/:id/plan-approval` 取回下一回合提示词，再退出计划模式并作为普通 run 发送；`planApproval` 能力位不声明。权限模式在启动、切换与运行边界按该运行时的列表拒绝，客户端显式请求不支持的模式返回 `permission_mode_unknown`。

| 能力 | Codex app-server 语义 | Hermit | 状态 |
| --- | --- | --- | --- |
| 驱动 | `codex app-server` 是常驻进程，stdio 上的 NDJSON，一个进程可以并发承载多个 thread；实验字段要求 `initialize` 声明 `capabilities.experimentalApi` | 每个会话一条执行连接，跨回合常驻；空闲 60 秒且没有进行中的回合与后台终端时才关闭，释放该 thread 的 writer lock。进程崩溃或服务端重启不接管进行中的回合，立即以 `turn_end` 结算，下一条消息用新进程 `thread/resume`。清单、设置与扩展共用另一条常驻操作连接。与 Claude 同一个 `StartRun`，进程归运行管理器；取舍见 [决策](decisions/2026-12-02-codex-resident-connection.md) | 一致；60 秒空闲窗口是有意取舍 |
| 启动阶段 | app-server 的 `thread/start|resume`、`thread/goal/get`、`turn/start` 等请求各自 await | `starting` 在 run 启动时立即上报；`preparing` 在 `thread/start|resume` 完成并公布 session 后、`refreshModels` 与内联 `thread/goal/get` 之前上报；`running` 在 `turn/start` 成功、`/compact` 的 `thread/compact/start` 成功或 `/goal` 的 `thread/goal/set` 成功后上报；原生目标自动续跑回合不重置阶段，`turn/start` 失败不进入 `running`。已知启动延迟：内联 `thread/goal/get` 等请求在 `preparing` 内 await，没有更细阶段 | 一致；`preparing` 含已知内联等待 |
| 模型预热 | `model/list` 是 app-server 的一次性请求，不需要先跑一个回合 | harness 声明无回合预热（`warmCapabilities`），服务端启动时按项目依次预热所有已注册运行时，选模型/刷新时再补取；请求走常驻操作连接，不按次启动进程；失败只是没有新列表，不影响其它后端 | 一致 |
| 会话 | `thread/start` / `thread/resume`；thread id 是会话真相 | 创建时绑定后端，终生不变 | 一致 |
| 输入 / 技能 | `turn/start` / `turn/steer` 的 `input` 数组接受 `{ type: 'skill', name, path }`、`text`、`localImage`；没有 `@` 内联内容和会话引用 hook | 由 `Harness.input` 声明：`/` 沿用面板语法，技能可出现在任意位置、一条消息可带多个；命中的名字下发成结构化 skill item 并从文本里移除符号，未知名字保持文本。`$name` 是原生效别名，只对清单里的技能生效，`$HOME`、`$5` 等保持文本。`@path` 只传路径、不内联内容。会话引用以 `## Referenced sessions` 开头的上下文块并入用户文本，读回气泡时过滤，技能 item 还原成 `/name` | 一致 |
| 读侧 | `~/.codex/sessions` 的 rollout JSONL；`session_index.jsonl` 记录 thread 名称 | 扫描、索引、搜索、未读与 Claude 同一份投影；原生名称覆盖首条提示词派生的标题；`.jsonl.zst` 与 `archived_sessions/` 里的 rollout 和未压缩文件一样扫描、索引与读取，超出读取窗口时同样保留头尾并标截断；详情读取同步解压，上限 64 MiB | 部分差异：解压后超过 64 MiB 的归档只能索引，详情不可打开 |
| 外部回合 | `task_complete` 是 transcript 里的回合边界，运行时没有进程注册表 | 与 Claude 共用同一套 `ExternalTurnTracker`：按后端读 pulse，外部回合结束标未读并通知；占用由原生 writer-lock 探针（只读）与已加载 thread 集合判定为统一 `external` 控制（不产生新控制时由运行时 active writer 错误映射兜底）；等待与审批状态不追踪，所以没有「等待用户回复」的通知 | 部分差异：只跟踪回合结束 |
| 回合计时 | 运行时在回合结束时上报 `duration_ms`（rollout 的 `task_complete` / `turn_aborted`）；`turn/steer` 并入当前回合；没有 Claude 式暂停 run 等后台任务再唤醒的回合 | 完成时长直接透传运行时 `duration_ms`（中止回合有原生值也照常转发），缺省回退 transcript 回合跨度；`steerOpensTurn: false` 合并插话；`workedTime: 'native'` 不写 Hermit 回合记录，也不被 Hermit 活动时钟覆盖。`assistant_started` 的运行时 turn id 在物化、spool、广播和快照之前规范化为 Hermit prompt uuid（native goal 自动回合除外，保留运行时 id 作为当前 UI 回合并防旧自动回合迟到帧篡位）。界面与 Claude 共用同一套回合状态和标题行契约 | 一致 |
| 权限 | `approvalPolicy` 与 `sandbox` 是两个独立开关；没有分类器，也没有单独的「只免编辑审批」开关 | 只声明 `default` / `acceptEdits` / `plan` / `bypassPermissions` / `dontAsk` 五种。映射：`default` = `on-request` + `workspace-write`；`acceptEdits` = `never` + `workspace-write`（近似「编辑免问」，实际连命令审批一起关闭，只保留工作区沙箱）；`plan` = `on-request` + `read-only` + 计划协作模式；`bypassPermissions` = `never` + `danger-full-access`；`dontAsk` = `on-request` + `workspace-write`，运行时的请求一律转为拒绝，不弹卡。不提供 `auto`；旧版本存过 `auto` 的会话在启动时把它当作未记录，按默认或当次请求落到支持的模式，不因此报错，只有客户端显式请求不支持的模式才报 `permission_mode_unknown` | 部分差异：`acceptEdits` / `dontAsk` 是近似语义，没有 `auto` |
| 计划模式 | `turn/start.collaborationMode` 的 `plan`，配只读沙箱；模式对 thread 有粘性，所以每回合都要显式声明目标模式。批准由客户端完成：`thread/prepareApprovedPlan { threadId, markdown }` 把已批准的计划转成下一回合的提示词 | 进入运行时的 plan 协作模式并显示计划内容；没有 Claude 的 `ExitPlanMode` 审批卡，也不伪造。声明 `planHandoff`：计划模式空闲时，若本回合有运行时的计划快照，就显示「计划待实施」卡（只认计划快照，不把助手散文当计划），批准后由客户端调用 `POST /api/sessions/:id/plan-approval`，服务端用 `thread/prepareApprovedPlan` 取回提示词，客户端再退出计划模式并把它作为普通 run 发送；发给运行时的 markdown 是运行时的计划原文，不重新编号（标题只用于展示，不算步骤）。服务端不自动切模式，也不声明 `planApproval`。离开计划就是切回目标模式，下一回合显式声明 | 部分差异：有计划内容与客户端批准卡，无 ExitPlanMode 卡 |
| 推理档 | `reasoning_effort`；模型目录会列出自己接受的档位，可能有闭集外的名字（`none` / `minimal` / `ultra`） | 档位由模型的 `efforts` 声明决定，目录里有的档位都出现在选择器里，字符串按 token 规则原样发送，`max` 不再映射为 `xhigh`；旧客户端仍读 `supportedEffortLevels` / `supportsEffort`。Claude Code 的 SDK 边界仍只收 `low` / `medium` / `high` / `xhigh` / `max`，别的运行时的词汇不会混进去 | 一致 |
| 系统提示词 | `thread/start` 的 `baseInstructions` / `developerInstructions`；不传则用运行时自带指令 | 提示词库按会话后端绑定：custom 替换 `baseInstructions`，append 追加 `developerInstructions`；Codex 的内置项是「内置默认」，不冒充 Claude 的 `claude_code` | 一致 |
| 改名 / 删除 | `thread/name/set`、`thread/delete`；writer lock 只认加载该 thread 的进程 | 改名写运行时索引并由读侧覆盖标题；删除同时移除 rollout 与索引项；失败按原样报错。操作走持有该 thread 的执行连接（冷 thread 用新连接并在空闲后回收），会话正在运行时拒绝用户改名，不另起进程与 writer lock 冲突；后台自动标题只改索引，允许落在运行中的回合旁 | 一致 |
| 标题 | app-server 没有标题生成接口，只有 `thread/name/set`；rollout 不记录标题。桌面版在客户端用临时会话生成标题后写回 `thread/name/set`，不是运行时能力 | 读侧取首条真实用户消息；目标会话没有用户消息时取 rollout 里的目标条件（`thread_goal_updated` / 目标上下文行），因此目标会话也能进列表并有稳定标题。`thread/name/set` 写运行时索引，读侧覆盖显示；分叉写 `[Fork] 原标题`。新会话首个回合开始后，服务端用一次性的临时 thread（`ephemeral: true`、`:read-only` 权限 profile、`never` 审批；按运行时配置关闭内置/扩展工具、web search 与全部 MCP，读取有效配置禁用每个 MCP server；发起前校验响应确认 `ephemeral` 与只读，不符合就删除/退订并放弃；不落盘、不进列表）把首条用户消息交给会话同一模型生成标题（`effort: low`，模型不接受时去掉覆盖；`outputSchema` 约束 `{ title }`，出现工具 item 或运行时请求立即中止），再写回 `thread/name/set` 并退订临时 thread；只看首条用户消息，不等助手回复。已有原生名称（手动改名、桌面端已命名、分叉名）优先，生成期间出现的手动改名也不会被覆盖；只处理 Hermit 新建的会话，不回填旧会话，失败保留首条消息派生的标题；写入后只广播标题索引变化，不重解析未变的 rollout | 一致；客户端侧生成，不是运行时能力 |
| 分叉 | `thread/fork { threadId, beforeTurnId?, lastTurnId? }` → 新 thread，带 `forkedFromId`；新 rollout 只写自己的行，源历史通过 `session_meta.history_base` 引用；fork 被加载进回答的进程并持有 writer lock | 声明 `fork`；会话菜单分叉整段对话。按回复分叉时把读侧条目解析成运行时原生回合 id（`TurnInfo.nativeId`，旧数据回退 UI 回合 id）作为 `lastTurnId`，按钮的切点由会话后端声明的 `forkCut` 决定（Codex 用条目所在回合 id）；新会话记录后端、复制提示词 binding，并用 `thread/name/set` 写 `[Fork] 原标题`；读侧沿 `history_base` 读源历史，分叉打开时带着原对话。fork 的标题写入与首回合复用加载它的源连接，不另起进程撞 writer lock；占用控制下的安全分叉以最后已完成原生回合的 `lastTurnId` 执行，不传运行中回合，原生 `identifies an in-progress turn` 映射 `session_fork_changed` | 一致；切点按回合，标题带 [Fork] 前缀 |
| 压缩 | `thread/compact/start { threadId }` → `{}`；运行时自己开一个压缩回合，落 `compacted` 行与 `ContextCompaction` item | 声明 `compact`；`/compact` 在 run 内改调 `thread/compact/start`，不把命令当文本发给模型；压缩回合结束后 transcript 显示边界（读侧以 `compacted` 行为准，同回合的 `ContextCompaction` item 去重）。运行中的压缩不能切开当前回合：插话路径不认它，由 Hermit 队列排队到回合结束；「立即发送」保留在队列里并提示重发。`/compact <instructions>` 的附加文本没有对应参数，会被丢弃 | 部分差异：不能带压缩指令；运行中只排队 |
| 目标 | `thread/goal/{get,set,clear}`；`set` 带 `objective` 时新建或更新目标，并立即启动自动续跑回合；不带 `objective` 只更新已有目标，没有目标时报 `no goal exists` | 声明 `goal`，`goalControl: 'native'`。`/goal <条件>`、`/goal resume`、`/goal clear` 转成对应 RPC，不把命令当文本发给模型；设置条件时立即显示为用户气泡（与 Claude 的 `/goal` 行对齐，目标停止后随 run 消失），`resume`/`clear` 只是控制动作、不进会话；目标在输入框直接写，不弹窗，条件只接受文字（图片、会话引用在 Hermit 的发送边界拒绝）；首个目标条件作为会话标题来源。运行时自动续跑的回合不结束 run，只有目标完成、暂停、清除、受阻、受限或失败才 `turn_end`。运行期间 Hermit 保持连接与 thread 槽位，插话直接下发（目标循环中不再排队；`/compact` 例外：回合间隙直接压缩，有回合在飞时以 `goal_compact_busy` 拒绝而不是排到目标结束），回合间隙用 `turn/start` 开新回合并带这条消息自己的 client id；暂停/中断先把目标在本地与运行时都置为 paused，再结算 run。运行时状态按原值映射：`paused` → `paused: true`；`blocked` → `paused: true, blocked: true`（保留 `reason`）；`usageLimited` → `paused: true, limited: "usage"`；`budgetLimited` → `paused: true, limited: "budget"` 并带 `tokenBudget`；`complete` → `active: false, met: true`。标题采用运行时桌面端中文文案「进行中的目标」「已暂停的目标」「目标已停滞」「目标使用受限」「目标受限」，受阻与两种受限带警示图标（`role=img` + 对应 aria-label）。暂停、受阻、使用受限保留继续；预算受限不显示继续，因为运行时拒绝恢复，只能清除目标后重新创建。活动目标或预算受限且带预算时，副信息显示 `used / budget`（按 locale 缩写，如 `30.3万 / 25万`），悬停或点按显示完整数字与预算上限提示；否则显示按运行时 active 时间（`updatedAt - timeUsedSeconds`）走的时长。编辑条件只发 `objective` + `status: "active"`，不带 `tokenBudget`，不会隐式清预算；对 `budgetLimited` 编辑后仍为 `budgetLimited` 并保留预算。`/goal resume` 返回非 active 时按状态以稳定错误码拒绝并保留运行时真实状态：`budgetLimited` → `goal_budget_limited`、`usageLimited` → `goal_usage_limited`、`blocked` → `goal_blocked`，其它 → `goal_resume_refused`；当前回合不受影响。**Codex 协议不提供 `blocked` / `usageLimited` / `budgetLimited` 的原因文案**，真实会话不显示原因，UI 以状态标题 + token 进度呈现；`GoalState.reason` 仅在运行时或构造数据提供时展示。手机窄屏保留状态标题、原因与 token 进度（条件与进度换到第二行），只隐藏运行时长。目标条显示条件与上述副信息（完成后消失），完成时在完成回合的末尾落一条与 Claude 相同形状的「目标已达成」notice（只有关联到 `namespace:"goals"` + `name:"update_goal"` 或旧名 `tools.update_goal` 的调用输出且状态有效时才读回完成结果；兼容 `function_call_output` 字符串 JSON 与旧 `custom_tool_call_output` 数组，无关工具输出不生成 summary/notice；运行时在最终回答前就写出结果，notice 仍排在该回合最后一条消息之后），目标条随之消失。暂停时目标条保持「已暂停的目标」；继续动作以插话方式把 `/goal resume` 下发到运行中的回合，不打断用户已经开始的运行。打开会话（含刷新、外部会话）时用 `thread/goal/get` 读回 active / paused / blocked / usageLimited / budgetLimited 目标，该读操作不加载 thread、不占 writer lock；`/goal` 命令在原生目标运行时没有 transcript 行，但设置条件的气泡由 live run 回显并在重连快照里重放，`resume`/`clear` 不显示；空 `/goal` 在发送边界以 `goal_condition_missing` 拒绝（与 slash 运行时一致）；目标循环中改模型、推理档或权限走 `thread/settings/update`，后续自动回合直接使用；清除或暂停不截断已起回合，Hermit 等它完成再结束 run | 一致；自动续跑由同一个 run 持有。已知缺口：原生运行时没有目标轮次计数 |
| 队列 | `thread/queue/{list,add,update,delete,reorder,start}`；`add` 需要 `clientUserMessageId`，运行中排队，回合结束后运行时自动开下一回合 | 不接运行时队列。Hermit 的排队与插话已经覆盖：运行中 Enter 排队，`Ctrl+Enter` / `Cmd+Enter` 用 `turn/steer` 立即发送，消息并入当前回合、不新开回合。Hermit 从不调用 `thread/queue/add`，所以不会出现 UI 看不到的运行时排队消息 | 一致；复用 Hermit 队列 |
| 编辑重发 | `thread/revert { threadId, beforeTurnId }` 截断到该回合之前，随后同 thread `turn/start`；没有消息级 resume。revert 要求 thread 已在调用进程加载 | 声明 `editResend`：编辑某条用户消息时，服务端用该条目所在回合的原生 `turnId`（`editTurnId`）作切点，在会话执行连接上 resume → revert → 开新回合，revert 成功后才发新输入；本地裁剪与确认按回合级，确认信号是 revert 响应，不等 transcript 检查点。会话有运行中的回合时服务端先以 `session_busy` 拒绝，不把 interrupt 当编辑前置。ephemeral / 旧格式返回 `edit_resend_unsupported`，切点已不存在返回 `edit_resend_failed`。同一回合内的助手/工具消息不能单独作为切点 | 一致；切点按回合 |
| 侧问 | 未确认 | 未声明入口不出现，显式请求返回 `side_question_unsupported` | 有意不做 |
| 提问卡 | server→client 请求 `item/tool/requestUserInput`，回答形状 `{ answers: { [questionId]: { answers: [label, ...] } } }`；该工具只在 plan 协作模式提供；请求顶层带 `isBlocking`，`autoResolutionMs` 是已废弃的顶层可选字段 | 翻成现有提问卡，复用 `question_request` / `question_resolved` 与 `answerQuestion` / `rejectQuestion` 契约；回答按问题文本回填到运行时的问题 id。用户取消、`dontAsk`、带 `autoResolutionMs` 的请求到期都回空 `answers`；`isBlocking: false` 的请求不弹卡、直接回空并在 run 日志记 `question_nonblocking`。拒绝时不带回已选答案的运行时（Codex）不声明 `questionChat`，卡片因此不显示「和助手讨论」，只保留取消/跳过 | 一致；工具可用性随运行时的 plan 模式 |
| 子代理 | collab 子线程、`SubAgentActivity` / `CollabAgentToolCall`；子线程有自己的 rollout，`session_meta.parent_thread_id` 确认归属；没有客户端专用的 stop / close 方法，通用 `turn/interrupt` 只能从拥有子线程的执行连接发 | 右栏子代理列表与详情读 collab 子线程：父子 thread id、`agent_path` / 昵称 / 角色、状态（父 rollout 的 `completed` / `interrupted`、子线程的 `task_complete` / `turn_aborted` 与 collab `errored` / `shutdown`）、token、消息与工具数；`token_count` 给用量，纯文本或压缩成 `.jsonl.zst` 的 rollout 都可打开详情。`turn_aborted` 是终态：被外部或模型中断的子代理不会继续显示 running。已删除或读取失败（损坏、超过详情解压上限）的子线程只显示启动记录并标 `transcriptMissing`；子线程 rollout 不进会话列表。当前不提供逐个停止入口，也不暗示可停止 | 部分差异：可读，无客户端专用停止 |
| 后台任务 | `thread/backgroundTerminals/{list,clean,terminate}`；`process/*` 是另一条连接级进程通道，回合结束后工作仍可能继续 | 接线程级终端：运行时不发任务变更通知，驱动侧每 2 秒读 `thread/backgroundTerminals/list`，映射为 `local_bash`（`processId` 作 task id、`itemId` 作 `toolUseId`、命令作标签），停止走 `terminate`；运行时没有可读的终端输出，输出入口如实返回不可用。`process/spawn|outputDelta|exited|kill` 与线程终端不互通（`process/kill` 传终端 `processId` 报 no active process），Hermit 不启动这类进程，因此不接入。连接跟着任务走：回合结束后终端仍在跑就不进入空闲回收，不主动终止；最后一个终端结算后等下一个 60 秒空闲窗口再关。进程崩溃或服务端重启时终端随之消失，连接层把仍 running 的结算为 `stopped`；服务端另把每个会话最近一次清册存进应用状态目录，重启后 `GET /api/sessions/:id/tasks` 返回上次清单，运行时能查（有活的 run）就以运行时为准，否则把 running 标为 `unknown` 并在面板注明可能已结束。后台任务不按能力位开关，由运行时事件与句柄决定 | 部分差异：有清册与停止；无终端输出 |
| 用量 | rollout 的 `token_usage_record` 与 `event_msg/token_count`、`Account/rateLimits/read` | rollout 的两种用量行已进同一份账本并对账去重（旧格式 count、新格式 record、混合文件都不重不漏），压缩成 `.jsonl.zst` 的归档也直接解压计入；费用页可按来源筛选到 Codex。collab 子线程的 token 归入父会话、不单独成行（父 rollout 不含子线程用量，两份相加不重复）；会话详情 `costUsd` 仍为空（运行时没有原生金额），费用页按价表估算，查不到价的模型只计 token 并标为未定价，订阅额度不折成美元 | 部分差异：token 一致，金额为估算或未定价 |
| 归档 | 运行时把归档 thread 移入 `archived_sessions/`，或留下同名的 `.jsonl.zst` | 读侧与费用账本都扫 `sessions/` 与 `archived_sessions/`，移动不等于删除，watcher 也观察归档目录；`.jsonl.zst` 由共享 transcript 层读取：索引流式保留头尾（与未压缩的大文件一致），会话列表、搜索与未读始终能看到只剩压缩包的 thread；详情同步解压，上限 64 MiB，超过时不可打开，子代理详情标 `transcriptMissing`。同一 thread 的未压缩文件与同名压缩副本只读一次，优先未压缩。Hermit 自己的归档仍是应用状态，不移动运行时文件 | 部分差异：解压后超过 64 MiB 的压缩归档详情不可用 |
| 设置 | `config/read`；`config/value/write`、`config/batchWrite`，带 `expectedVersion` | 设置页按运行时分开：Claude Code 继续编辑 `settings.json`；Codex 用 `config/read` 显示脱敏后的视图，并把页面已有的顶层标量项做成结构化表单（模型、推理档、权限策略、沙箱等固定键，带枚举的用闭合选项）。一次保存把所有改动合并为一次 `config/batchWrite`，带页面读到的用户层版本；服务端在锁内重新 `config/read` 并校验版本，外部修改导致版本不符时返回 `config_version_conflict`，不覆盖。写入后热载运行时的用户配置，失效清单与扩展缓存并广播；凭据类与非标量项只读显示。其余键仍是只读，不提供任意 TOML/键值编辑器 | 部分差异：只覆盖已有设置面 |
| 插件 | `plugin/installed`（0.132+）只返回已安装插件及其 enabled 状态；更早的运行时回退 `plugin/list`，并限定 `marketplaceKinds` 为 0.130 起就存在的三种（local / workspace-directory / shared-with-me）。`plugin/read` 读单个插件详情。`plugin/list` 默认还会带上远程精选目录，本机实测约 1.7 万条、单行约 50 MB，超过 app-server 客户端 16 MiB 的单行上限，不能作为默认读取 | 插件清单是 Codex 扩展页的独立模块：容器里先声明 `lazy: true`，切到该 tab 才读 `plugin/installed`，按 marketplace 分组展示已安装/已启用的插件；点开一行按需读 `plugin/read`，详情显示描述、marketplace、版本、技能、Hooks、MCP 与应用，详情内的开关写用户配置 `[plugins."<id>"] enabled`（`config/batchWrite` + `upsert` + `expectedVersion` + `reloadUserConfig`，串行执行），不提供安装/卸载入口。读取有 10 秒超时，失败保留上次结果并标 `stale`/`error`，没有上次结果时显示模块错误；运行时两个清单方法都不存在时从模块列表移除，不留空 tab。手动刷新按模块重读；插件读取不阻塞技能与 MCP 首屏。回退路径看不到远程 marketplace 的已安装项 | 一致（清单、详情与启停；无安装/卸载） |
| 扩展 | `skills/list`、`skills/config/write`、MCP 配置、`plugin/installed`（旧运行时 `plugin/list`） | 扩展页按 harness 的 provider 取：Claude Code 读写原生配置；Codex 的技能可启停（写运行时的 `[[skills.config]]`，按路径选择），技能可点开详情并预览 `SKILL.md`（只允许清单里的路径，512 KiB 截断），插件可启停并查看详情（见上一行），MCP 可开关、编辑已有条目并卸载（写用户层 `mcp_servers.<name>`，`config/batchWrite` + `replace` + `expectedVersion` + `reloadUserConfig`，串行执行），不提供新增，也可 `config/mcpServer/reload`，hooks 不出现。Codex 的技能清单与 MCP 运行状态只有 `server/src/codex/inventory.ts` 一处读取；用户层自建的 MCP 条目另由扩展 provider 在列表时用一次 `config/read` 补全名称、启用与传输，配置本身不进清单与持久化投影。扩展页按整机项目集查询一次，命令面板与 `/api/capabilities` 按当前项目读同一清单；技能先返回，MCP 状态作为独立 live section 后台读取后合并，手刷会等 MCP 完成再返回；MCP 失败不影响技能；`skills/changed`、MCP 启动状态推送和技能目录文件变更使清单失效并在后台刷新，失败时保留上次列表并标 `stale`；项目集合变化会等新 scope 扫描并复用同一次并发扫描，页面不缓存 `stale` 响应，`stale` 会自动重取至多两次；页面挂载只读已有快照，冷启动先显示持久化投影。读请求走常驻操作连接，不额外 spawn；有会话在跑或有后台终端时拒绝重载，等结束后再试；写配置后尽力重载 MCP，有执行中的回合或后台任务时跳过，用户可手动刷新。Claude 的扩展扫描不走运行时，服务端按 `(cwd, 项目集)` 复用 30 秒快照，写入后失效，手动刷新带 `refresh=1` 绕过。两家都把结果投影成同一份 `ExtensionsSnapshot.moduleViews`：模块带 groups、按 kind 判别的 item、各自的 `stale`/`error`，以及 `lazy`（声明了但按需读取）；Web 按模块 kind 选页面、不按后端分支；手动刷新可带 `module=` 只刷一段，Codex 的 `stale`、MCP 错误与插件模块也按段独立。Claude 的整机容器持久化到 `STATE_DIR/extensions.json`，冷启动先出上次容器再后台重扫 | 部分差异：Codex 技能、插件与已有 MCP 可写，不提供 MCP 新增 |
| 能力位 | 无对应概念 | 只登记有入口开关的能力：未声明时 UI 不出现入口，绕过 UI 的请求在服务端被拒绝。每个能力位在 `server/src/agent/feature-contract.ts` 登记消费点与实现入口，契约测试核对声明与实现；读侧形状、能力列表与按事件渲染的卡片不占能力位 | 工作台扩展 |

## 5. 明确不做

- 账号系统、云端中转、任意第三方 CLI 的通用适配层、内置代码编辑器和内置浏览器面板。
- Windows 的 PTY 与桌面产物未验证；Linux 桌面未验证。
- 已中断 run 中尚未写入 jsonl 的片段不做持久化。

边界见 [README](../README.md#已知限制)、[SECURITY.md](SECURITY.md) 与 [MOBILE-APP.md](MOBILE-APP.md#8-验证状态)。

## 6. 维护规则

- 只登记改变执行、会话、权限、jsonl 语义的能力；不维护完整的 CLI flag 清单。
- 新增能力先读 CLI 实际行为，再更新本表对应行和 owner 文档。
- 有意偏离必须有决策记录或文档中的理由；已知缺口不要写成「暂不支持」这类会过期的承诺。
- 发现代码与本表不一致时，先改表和 owner 文档，再改实现。
