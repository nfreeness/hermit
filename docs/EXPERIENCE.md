# 核心体验不变量

本页列出用户可感知、跨模块必须成立的体验承诺，按模块给出具体不变量、归属文档和最低层守卫。技术状态机、字段语义与控件细节以归属文档为准，这里只写不能打破的承诺。改到这些路径时先对照本页判断是否破坏承诺；新增或改变承诺时同一次提交更新本页、归属文档和守卫测试。

## 1. 会话视图与折叠

- **视图与 CLI 一致**：同一份 transcript 的当前对话与 CLI `--resume` 等价（仅 D1 元数据行例外）。视图只沿选中叶子的后代延长，其他分支的新行只更新分支徽标，不切换当前视图。
- **计划是纯派生**：计划 / todo 是选中链上工具事件的折叠，不落盘、不跨分支泄漏；同一轮多个快照按最后一个呈现。
- **只折叠过程，不藏回答**：已完成回合默认保留本轮最终回答，过程收进可展开时间线；回答取本轮最后一个非过程内容块，跳过尾部工具、思考、活动、提问与 `commentary` 进度，`final_answer` 优先。纯正文回合没有摘要头；有过程但找不到可识别回答的回合保留静态摘要头，过程仍可展开且不冒充回答。运行中收起只隐藏过程，正文始终可见。
- **自动展开克制**：手动回合 / 分组折叠按稳定节点身份保留并压过自动规则；自动展开只发生在未读进入或显式跳到最新（通知、回到底部按钮、大纲跳到最新），普通滚动回底与流式跟随不展开。简洁 / 标准 / 详细只改默认展开层级，不剥夺手动展开能力。
- **打开与刷新不毁内容**：有缓存或内存窗口先画再校验；已显示内容只会被成功的新内容或明确删除替换，后台刷新失败保留内容并给非阻塞重试，不整页失败；冷打开瞬时失败自动重试一次；404 区分持久 transcript（清缓存并 missing）与仅 live 行（保留 live 并有限重试）。

归属与守卫：[CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)（§1、§4、§5）、[STATE-MACHINES.md](STATE-MACHINES.md)（§14）；`tests/unit/turnFold.test.ts`、`tests/unit/turnView.test.ts`、`tests/unit/tailInvariants.test.ts`、`tests/unit/sessionOpen.test.ts`、`tests/e2e/turn-fold.spec.ts`、`tests/e2e/conversation-follow-fold.spec.ts`、`tests/e2e/session-window-model.spec.ts`、`tests/e2e/session-open-cache.spec.ts`、`tests/e2e/session-open-degrade.spec.ts`、`tests/e2e/session-open-recovery.spec.ts`、`tests/e2e/detail-refresh.spec.ts`。

## 2. 阅读位置与滚动

- **上滚不被拉回**：读者向上滚动后，新内容不改变视口；只有回到底部、原本贴底跟随或显式跳到最新才继续跟随。运行中展开的内层过程滚动同理，上滚即停止跟随并让主 transcript 退出贴底。
- **窗口有界且保锚**：加载窗口硬上限 `WINDOW_ROWS=2000`；向上翻页只前插并保持当前锚点与 `scrollTop`，满窗后继续向上只裁最新端并保持位置，向下回到边界再补最新页。加载不能把读者从正在读的位置带走。
- **已加载窗口不被替换**：`session_tail_skip` 只是能力 / 模式信号；有已加载窗口时收到 tail 只在同窗口前缀合并 / 追加，不整窗替换、不改滚动。整窗替换只限冷开、无窗口、切会话、显式重载、`loadFull`、`around` / 大纲 / 查找跳转、`reset` / 分支切换与证实的历史删除。临时合并失败保留旧窗口并显示可重试缺口。
- **信号不重建内容**：`sessions_changed` 只有 `ids` 非空才表示 transcript 内容变化；其他列表、运行态、标题、配置、可见性变化发 `ids: []`，不触发内容窗口重建或额外读取。
- **切回可恢复**：切回会话恢复窗口、滚动锚点和折叠状态；内存无窗口而历史缓存有旧页时先画缓存再合 tail。恢复或跳转找不到目标时保留当前窗口和位置并给可重试提示，预算耗尽可继续，确认历史耗尽才回底并清保存视图；无新增行或同一游标不自动循环请求。读者滚动、发送、回底、切会话、新跳转会取消在途跳转 / 恢复，旧结果不落到新位置。

归属与守卫：[STATE-MACHINES.md](STATE-MACHINES.md)（§14.1–§14.2）、[CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)（§5）、[ARCHITECTURE.md](ARCHITECTURE.md)（§6、§8）；`tests/unit/olderAnchor.test.ts`、`tests/unit/olderPrefetch.test.ts`、`tests/unit/scrollFollow.test.ts`、`tests/unit/virtual-window.test.ts`、`tests/e2e/scroll-position.spec.ts`、`tests/e2e/history-restore.spec.ts`、`tests/e2e/session-outline.spec.ts`、`tests/e2e/session-window-model.spec.ts`、`tests/e2e/transcript-virtual.spec.ts`。

## 3. 实时读取与可见性

- **在隐藏页不读**：页面隐藏时保留 socket 与本地状态，不发起列表、详情、大纲或子代理读取；隐藏期间到达或落地的响应与高频帧（列表、`session_activity`、`subagents_changed`、`session_tail`）丢弃，不更新内容。审批 / 提问 / 权限、attention、`turn_end`、运行结束与删除等仍即时应用。
- **回可见补一次**：回到可见时统一走一次 catch-up：列表按 ETag / revision 刷新，按需补详情、大纲、子代理和重连延迟工作，重确认 tail 与 `run_snapshot`；已加载窗口、游标、滚动锚点和大纲条目保留，不整窗替换历史。切回可见的补读对 `visibilitychange`、bfcache `pageshow` 与桌面恢复共用同一入口。
- **失焦不等于已读**：协商 `view_subscription` 后，可见失焦窗口仍订阅当前会话实时内容，但不算 viewer / coverage：不清未读、不取消待确认未读、不记 tail 覆盖；恢复聚焦后再按已读规则处理。旧服务端 / 旧客户端保持原有上报与广播语义，隐藏仍由客户端门控。
- **切走不丢当前回合**：协商 `resync` 后服务端按当前查看会话裁剪可恢复的 run 帧，切走期间只保留 `local_output` 本地提示；切回通过 `run_snapshot` 与 `run_resync` 补齐当前会话 run；重连自动续上 watch / tail，不要求用户切会话，也不提前把未确认缓存标已读。
- **帧范围显式**：每个协议帧必须归入全局、会话 / run 或可裁剪集合；新增帧类型同时决定订阅范围和隐藏时是否跳过，不能靠默认透传。

归属与守卫：[ARCHITECTURE.md](ARCHITECTURE.md)（§4、§6）、[CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)（§5）、[STATE-MACHINES.md](STATE-MACHINES.md)（§11）、[DESKTOP-REMOTE.md](DESKTOP-REMOTE.md)（presence）；`tests/unit/tailInvariants.test.ts`、`tests/unit/sessionTail.test.ts`、`tests/unit/detail-flight.test.ts`、`tests/e2e/view-subscription.spec.ts`、`tests/e2e/detail-refresh.spec.ts`、`tests/e2e/session-window-model.spec.ts`、`tests/e2e/multi-window.spec.ts`、`tests/e2e/session-open-recovery.spec.ts`。

## 4. 未读、已读与提醒

- **一份未读**：未读、已读与等待 ack 以服务端 `app-state` 为准，多窗口、手机与桌面共享；一个窗口清除后其他窗口一起消失。
- **只有正在读才算可见**：viewer、tail 覆盖和清未读要求 `visible && focused && viewingSessionId === sessionId`。隐藏 / 失焦期间收到 tail 或广播不显示已读、不清未读；手动标未读不被失焦、隐藏或重新可见清除，只能显式已读或按读取规则清。
- **未确认不露未读**：未确认缓存可先画，但不显示未读、不清未读、不自动标已读；tail 确认到目标内容版本后才暴露或清除未读，超时无尾则走 skip 后结算，不把旧状态当新未读显示。
- **外部提醒不重复**：外部运行完成与等待按 episode 去重；可见聚焦打开会话时 ack 只压掉侧栏点、角标、标题计数与后续等待通知，会话内等待状态保留；再次阻塞是新 episode，重新提醒；死进程不报完成。
- **后台不抢提醒**：只有前台可见窗口决定当前会话的未读与提醒；隐藏窗口或后台标签不把另一窗口正在读的会话标未读，也不重复弹系统通知。
- **系统通知只在需要时**：窗口在后台或最小化且不是当前正在看的会话完成、等待批准 / 回答或出错时弹系统通知；当前正在看的会话完成时静音，切到其他会话只响提示音、不弹系统通知。三种事件各有不同提示音，桌面走原生通知，浏览器回退 Web Notification。
- **点通知进入最新位置**：点击通知聚焦窗口、跳到对应会话并停在最新一行（恢复底部跟随），不回到之前保存的阅读位置；标题为空显示「未命名会话」，正文优先最后一条助手回复的单行摘要，没有摘要时显示状态或原因。

归属与守卫：[ARCHITECTURE.md](ARCHITECTURE.md)（§2、§6）、[STATE-MACHINES.md](STATE-MACHINES.md)（§11–§12）、[DESKTOP-REMOTE.md](DESKTOP-REMOTE.md)（presence）、[USAGE.md](USAGE.md)（§9）；`tests/unit/attention.test.ts`、`tests/unit/session-attention-reducer.test.ts`、`tests/unit/notification-policy.test.ts`、`tests/unit/notification-copy.test.ts`、`tests/e2e/attention.spec.ts`、`tests/e2e/multi-window.spec.ts`、`tests/e2e/notification-open.spec.ts`、`tests/e2e/shortcuts-notifications.spec.ts`。

## 5. 发送、草稿与连接

- **短断线静默恢复**：可恢复断线先进入 `recovering` 5 秒宽限，期间恢复成功不显示断连状态条、不弹断连提示；宽限到期才进入 `reconnecting` 并显示状态条与重试；首次 `connecting` 在 1.5 秒内完成不闪现。状态只有 `connecting | online | recovering | reconnecting | unauthorized`。
- **未在线不发**：连接非 `online` 时，所有产生服务端状态或外部动作的入口不发帧、不乐观改本地、不假装成功，保留输入并给对应提示；没有离线队列，恢复后不自动重发旧操作，按快照与 `run_resync` 收敛。
- **发送有确认**：发送中显示「发送中」，只有服务端的 `user_item` 或 `run_status` 确认后才清除；确认前断线，把未确认文字和图片合并回目标会话草稿或当前输入框（不覆盖新输入、不自动重发、提示一次），让用户看得到消息没有丢。
- **新会话立即可见**：新会话首条消息成功写入 WS 后立即以会话详情呈现乐观用户气泡、图片、运行态与流式内容，输入框清空、URL 保持 `/`；真实 `sessionId` 出现后幂等提升一次进入 `/session/<id>`，重复帧不误回滚或停止。
- **身份不明不猜**：`hello` 缺少草稿 run 且无法证明身份时保留乐观详情与「未确认」内联提示，不自动恢复、提升或回滚；可「重新检查」或「放回输入框」。只有拒绝、无 session 的结束 / 中止、断连，或新服务端完整证据 0 命中才回滚并恢复原输入；旧服务端缺 run 不自动回滚。
- **操作先反馈后对账**：置顶、未读、等待、归档、重命名、模型 / 推理档 / 移动等会话操作立即显示目标状态，请求按会话串行，失败回到服务端权威值并提示；旧响应不把界面翻回，较新的本地意图不被旧结果覆盖。偏好写（置顶、分区、排序等）按 ticket 结算，失败回滚到最近确认值。

归属与守卫：[STATE-MACHINES.md](STATE-MACHINES.md)（§13、§13.1、§15）、[ARCHITECTURE.md](ARCHITECTURE.md)（§8）；`tests/unit/connectionController.test.ts`、`tests/unit/message-delivery-state.test.ts`、`tests/unit/draftRun.test.ts`、`tests/unit/run-resync.test.ts`、`tests/unit/optimisticSessionMutations.test.ts`、`tests/e2e/connection-resume.spec.ts`、`tests/e2e/message-delivery-state.spec.ts`、`tests/e2e/optimistic-feedback.spec.ts`、`tests/e2e/session-open-recovery.spec.ts`、`tests/e2e/ws-resync.spec.ts`。

## 6. 运行、队列与审批

- **会话单 run**：同一会话最多一个未结束 run；客户端以服务端 run 快照 / 事件为权威，不自行推测运行状态。
- **队列不出错位**：队列条目只有在启动成功后才离开队列；任何启动失败都放回原位并暂停队列。被外部 / 后台占用时队列暂停；占用消失或重启后不自动恢复、不自动派发，必须由用户继续。
- **卡片属于活动 run**：审批、提问、计划确认只在活动 run 中可回答；`hello` 只重放未结束 run 的待处理卡片，已结束 run 的卡片不显示、不重放、回答返回过期错误。中止后 `turn_end` 统一清空待处理表，避免重连复活。
- **停止以真实结束为准**：停止、释放与占用解除只认运行时真实结束或服务端新 control，不在本地假定成功；编辑重发等新分支落盘再释放会话；原生目标循环的多个自动回合在目标完成、暂停、清除或失败时只发一次 `turn_end`，间隙停止先确认运行时没有已开的下一回合再释放槽位。
- **占用时保住草稿**：后台任务或外部会话占用时输入区只读、草稿保留、队列只读；占用消失后恢复。安全分叉遇到状态变化刷新并提示，不自动重试。
- **运行信号只有一种**：本地 run 进行中或仍有运行中的后台任务都显示运行中；等待用户与未读是独立标记，不并入运行信号。会话空闲但后台任务仍在跑时仍可直接发下一条，停止整轮只中断当前回合。

归属与守卫：[STATE-MACHINES.md](STATE-MACHINES.md)（§1–§8）、[ARCHITECTURE.md](ARCHITECTURE.md)（§5）、[USAGE.md](USAGE.md)（§2–§3）；`server/src/agent/run-manager.test.ts`、`server/src/claude/question-answers.test.ts`、`server/src/codex/driver/runner.test.ts`、`tests/unit/run-resync-queue.test.ts`、`tests/unit/interject-turn-order.test.ts`、`tests/unit/session-list-running.test.ts`。

## 7. 列表与导航

- **一个会话只在一处**：置顶优先，其次是分区，最后是项目；同一会话不会同时出现在多个容器。拖拽期间列表保持原位，只显示插入线和跟随指针的浮动行；落点不产生新顺序时不显示线，松手才提交。
- **排序可预期**：手动排序与最近更新按账号全局同步；从最近更新切回手动恢复已保存顺序，手动模式下新会话按创建时间排最前，不被更新时间打乱。置顶、分区、项目与顶层顺序同时用于数字键和上一个 / 下一个会话跳转。
- **悬停与虚拟化不添乱**：长列表按可见顺序虚拟化，行内操作与悬停卡对齐对应行；悬停卡首张延迟出现、之后同列表切换立即替换且不淡入，可移入阅读，点击、拖拽、右键、Esc 立即关闭。
- **返回记录不越界**：后退 / 前进只记录当前 tab 的会话顺序，新选会话截断前进；弹窗打开或右栏最大化时不移动记录，也不触发浏览器后退；刷新或换窗口从当前会话重新开始。最近活动视图按运行中、今天、昨天、最近 7 天分组，超过 7 天不列出，模式是窗口级视图状态。

归属与守卫：[USAGE.md](USAGE.md)（§1–§2）、[ARCHITECTURE.md](ARCHITECTURE.md)（§8）；`tests/unit/session-drag.test.ts`、`tests/unit/session-number-hints.test.ts`、`tests/unit/session-list-time.test.ts`、`tests/unit/virtualRows.test.ts`、`tests/e2e/sidebar-virtual.spec.ts`、`tests/e2e/optimistic-feedback.spec.ts`。

## 8. 后台任务

- **回合结束不等于任务结束**：后台 agent、shell、monitor（以及 Codex 线程终端）在回合结束后继续运行；会话可保持空闲并接受新输入，轮次仍按原用户消息归属。停止整轮只中断当前回合，不终止仍运行的后台任务；面板停止与任务停止才是显式终止。
- **状态以工具结果与通知为准**：任务运行 / 完成 / 失败 / 终止以父会话的工具结果、任务通知与 `task_updated` 为准，不按超时或启发式猜测。没有可验证结束证据的记录显示为未知 / 中断，不因会话重开复活成运行中；服务端重启或运行时问不到时，以持久清册补全，旧运行中记录标为 `unknown`、详情带 `tasksStale` 并提示「可能已结束，以运行时为准」，新 run 开始时再把上一份清册里仍在运行的记录结算为已停止。
- **唤醒义务不丢**：后台任务自然完成、失败、到时被终止，或 Monitor 到期，都会开唤醒回合；义务建立后 run 必须等到真实唤醒回合或进程消失才关闭，计时器只作泄漏兜底（超时报 `wake_timeout`）。面板停止、TaskStop、worker 重启与用户中断不建立义务；中断也不取消之后到期的 Monitor。
- **读取有界且越权拒绝**：运行中任务输出按约 8 KiB 快照读取，结束后只读约 16 KiB 尾部；只允许当前会话授权路径，会话不匹配、路径越权或已不可用显示「不可用」，不泄漏其他会话内容。
- **有任务才展示入口**：标题栏任务入口只在有运行中任务时出现，结束任务不留死链；运行结束但仍有后台任务时会话仍显示运行信号。UI 按任务 id 去重 `local_agent`；面板只在读者跟随任务时轮询输出，离开即停。

归属与守卫：[DESKTOP-REMOTE.md](DESKTOP-REMOTE.md)（后台任务、`background_tasks` 与 Codex 线程终端）、[ARCHITECTURE.md](ARCHITECTURE.md)（§4、§5）、[STATE-MACHINES.md](STATE-MACHINES.md)；`server/src/agent/background-tasks.test.ts`、`server/src/codex/driver/tasks.test.ts`、`server/src/http/stale-tasks.test.ts`、`tests/e2e/titlebar-tasks.spec.ts`、`tests/e2e/third-version.spec.ts`。

## 9. 终端与窗口

- **视图状态只在窗口**：当前会话、面板开合与尺寸、右栏 tab、底部终端 tab、滚动位置、终端 tab 留在本窗口；广播只含会话、运行、任务、未读等共享状态。刷新保留窗口状态，新窗口与应用重启不继承面板与终端标签。
- **终端归属明确**：终端在服务端执行，归创建它的 `{deviceId, viewId}` 独占；关 tab 即终止，socket 断开只给有限宽限，超时或长期无人连接回收。撤销设备会终止该设备的终端、中止它发起的运行并删除其排队消息，其他设备不受影响。
- **多窗口经服务端同步**：窗口之间不直接通信；未读、运行、任务状态经服务端广播，各窗口本地状态互不覆盖。同一状态目录只运行一个服务端，关闭窗口与退出应用的边界由桌面壳负责。

归属与守卫：[STATE-MACHINES.md](STATE-MACHINES.md)（§10–§11）、[ARCHITECTURE.md](ARCHITECTURE.md)（§2、§8、§9）；`tests/e2e/terminal-owner.spec.ts`、`tests/e2e/multi-window.spec.ts`。

## 10. 用量统计

- **服务端算，前端只筛选呈现**：同一时区与筛选条件在任何设备得到相同数字；时区默认服务端时区，可窗口本地覆盖；统计周期是半开区间，mtime 下界按同一时区日界计算；5 小时窗口从第一条消息开始。
- **transcript 是事实源，账本是可重建缓存**：增量解析必须与全量解析等价；合并顺序固定（先应用 `coveredUntil`，再事实去重 `(source,startTime)` 取较大 `totalUsd` 并保留先到者，再事件去重 `(source,id)` 取较大 token 数并严格大于时保留先到者）；子代理用量归入父会话，归档压缩副本与原件不重复计数；发现不完整或解析失败保留旧事实，不删除已确认数据。
- **未知不等于 0**：未定价模型单列 `unpricedModels` / `hasUnknownCost` 或保持成本为空，不显示成 `$0.00` 或「免费」；只有 cost-state 明确为零才表示免费；Codex 查不到价格时 `costUsd` 保持为空，订阅额度不折算成美元。
- **来源与汇总不静默错**：未知或重复 `source` 返回 `costs_source_invalid`，不按 0 处理；按来源、项目、模型、天的分项之和等于总计；覆盖状态（`indexing`、`pendingFiles`、`summaryPending`、`summaryError`、`pricingStale`、`filesComplete`）如实呈现，不完整时不冒充完整结果。
- **界面不空白、不闪旧错**：冷启动骨架不显示 `$0.00`；刷新失败保留上次结果并可按范围重试；切换筛选立即作废旧请求并忽略迟到响应与错误；同查询合并请求并防抖；页面隐藏或不在当前视图时不轮询。

归属与守卫：[COSTS.md](COSTS.md)、[ARCHITECTURE.md](ARCHITECTURE.md)（§4、§8）、[USAGE.md](USAGE.md)；`tests/unit/costsRead.test.ts`、`server/src/costs/incremental.test.ts`、`server/src/costs/aggregate.test.ts`、`server/src/costs/index.test.ts`、`server/src/costs/summary-cache.test.ts`、`server/src/costs/pricing.test.ts`、`tests/e2e/costs-view.spec.ts`。

## 11. 项目、文件与搜索

- **授权只认可见项目**：项目布局可见性只有 `visible` 可授权外部访问；`hidden` 不展示，`pending` / `not_ready` 按拒绝处理；构建失败保留上一份完整快照并重试。手动合并项目是单层多对一展示层，不改真实项目路径 / cwd；链式合并与环拒绝，删除目标时同锁解绑，目标隐藏时整组隐藏。
- **文件访问守住受保护边界**：项目内文件浏览与 Git 读取只接受 `visible` 项目且只读；文件预览与打开接受项目内相对路径、`~/` 和绝对路径（正文产物常在项目外），但 realpath 后必须存在且不得落在受保护根内（系统、凭据、浏览器配置、Hermit 状态目录等），命中返回 `path_forbidden`；预览有大小上限（图片 32 MB，超过只回占位）；图片签名 URL 绑定真实路径、大小与 mtime，文件变化或删除后旧签名失效；文件搜索多个候选返回 `file_ambiguous`，不替用户猜。打开文件不读内容、不执行 shell，可执行文件 / 安装包 / 脚本交给文件管理器，HTML / SVG 先确认。
- **搜索读投影，不重扫 transcript**：全局搜索读服务端会话索引 / 读模型，不按请求重扫运行时 transcript；隐藏或合并的项目按可见性过滤；文本截断结果带 `searchTruncated` 并降级提示。会话内查找覆盖未挂载行，已挂载行按实际渲染文本、未挂载行按相同折叠 / 披露口径推导，高亮、匹配数字、复制与跳转同一口径，跳转能挂载并定位目标行。
- **@ 引用是固定信封**：`@` 候选按词前缀匹配、当前项目优先，无候选即关闭；只引用用户与助手文本的有界快照，一条消息最多 3 个会话引用；写入固定信封、不复制正文、不改写用户文字；读取侧在标题、预览、搜索与导出中剥离同一信封，外部会话引用保持纯文本。

归属与守卫：[ARCHITECTURE.md](ARCHITECTURE.md)（§4、§6、§8）、[SECURITY.md](SECURITY.md)、[USAGE.md](USAGE.md)；`server/src/http/path-policy.test.ts`、`server/src/http/files.test.ts`、`server/src/search/extract.test.ts`、`server/src/search/session-index.test.ts`、`tests/unit/findIndex.test.ts`、`tests/unit/session-search.test.ts`、`tests/unit/session-reference.test.ts`、`tests/e2e/search.spec.ts`、`tests/e2e/find-semantics.spec.ts`、`tests/e2e/markdown-local-image.spec.ts`。

## 12. 偏好、设置与提示词

- **偏好只有三个作用域**：账号级存 `config.json` 并随服务端广播；设备级存 `localStorage`，不跟账号跨设备同步，只有该设备从未写过时才用服务端默认值初始化，之后本地优先；窗口级（布局、会话视图、临时「显示全部」等）只留本窗口 / session。每个 `(key, part)` 只在 `web/src/prefs/scope.ts` 注册一次；窗口改动只有真实本地变化才写回共享默认，新窗口只读一次默认值，不实时跟随其他窗口；旧键迁移并镜像，BroadcastChannel / storage 事件同步。
- **账号偏好按容器原子写**：移动 / 排序等按容器命令原子生效，revision / epoch 单调递增，过期快照被拒绝；失败回滚到最近确认值并提示。设置保存前由运行时解析器复验，失败保留已输入内容可重试；拒绝 `__proto__`、`constructor`、`prototype` 键，符号链接写入落真实路径。
- **提示词绑定在会话创建时固定**：修改或删除提示词只影响之后新建的会话，不改写已存在会话的绑定；当前默认提示词不能删除；提示词库损坏时保留内置提示词并锁住用户编辑，同时给出原因。
- **保存失败不静默**：加载失败显示错误与重试；保存被拒保留编辑中的行与内容；设备级覆盖、恢复默认与迁移失败都有可见提示，不把失败当成已保存。

归属与守卫：[CSS-ARCHITECTURE.md](CSS-ARCHITECTURE.md)（§4）、[ARCHITECTURE.md](ARCHITECTURE.md)（§8）、[DESKTOP-REMOTE.md](DESKTOP-REMOTE.md)、[SECURITY.md](SECURITY.md)、[USAGE.md](USAGE.md)；`tests/unit/preferences-scope.test.ts`、`tests/unit/preferences-store.test.ts`、`tests/unit/preferences-boot.test.ts`、`tests/unit/preferenceSync.test.ts`、`tests/unit/preferenceOrder.test.ts`、`tests/unit/builtin-prompts.test.ts`、`server/src/agent/system-prompts.test.ts`、`server/src/http/claude-settings-router.test.ts`、`tests/e2e/preferences-scope.spec.ts`、`tests/e2e/settings-robustness.spec.ts`。

## 13. 扩展页

- **固定入口，全局与项目分开**：扩展页是固定单入口，不依赖当前会话；分组为全局、来自插件与项目。项目组只列该项目自有或覆盖的条目，沿用全局的条目只在全局出现；项目组只来自侧栏项目。搜索时项目组只报该项目自有或覆盖的命中。
- **写回真实配置并区分作用域**：全局开关写用户设置，项目开关写项目 `.claude/settings.local.json`；技能的项目覆盖写 `skillOverrides`，插件技能随插件整体启停，MCP 启停按项目记录。只读当前生效的安装副本；不支持写入的来源只读展示，不提供写入口。
- **凭据不回显、失败回滚**：凭据显示为 `[redacted]`，不动该行就保留原值，删除行才移除；写入前复验，失败回滚并提示；拒绝原型污染键。运行时 / 模块 tab 按本机记住上次选择，记住的运行时或模块不可用时回退到可用项。

归属与守卫：[USAGE.md](USAGE.md)、[SECURITY.md](SECURITY.md)、[ARCHITECTURE.md](ARCHITECTURE.md)（§8）；`server/src/claude/extensions.test.ts`、`server/src/codex/extensions.test.ts`、`tests/unit/extensions-view-prefs.test.ts`、`tests/unit/extensions-snapshot-cache.test.ts`、`tests/unit/extensions-lazy-views.test.ts`、`tests/e2e/features.spec.ts`。

## 14. 远程访问、配对与设备

- **所有入口都鉴权，默认只听本机**：所有 `/api` 与 WebSocket（含本机回环）都要鉴权；默认只监听回环，远程访问是显式开启；来源白名单在鉴权前生效；公网入口检测失败按关闭处理。一个服务多把钥匙，没有共享默认密码。
- **设备权限不高于主人**：配对设备能执行主人能做的事，但配对码、设备列表、轮换主人令牌、撤销其他设备只有主人（本机来源 + 主人令牌）能做；设备只能撤销自己。配对码同一时间只有一个、5 分钟有效、一次性；输错 10 次作废并按来源限速，失败响应一致；公网配对要求 128 位随机密钥，错误密钥不消耗配对码次数；达到 50 台设备时在配对码验证通过后拒绝，不烧掉配对码。
- **撤销立即生效**：撤销设备立刻关闭其 WebSocket、终止其终端、中止它发起的运行并删除其排队消息，其他设备不受影响；与其他设备共享的运行只做尽力停止。设备文件损坏时 fail closed（设备密钥失效、主人令牌保留），临时不可读返回 503 而不是当未认证；只存哈希，原子写且 0600，轮换令牌后旧设备钥匙失效且旧图片签名 URL 失效。
- **凭据不落地址与日志**：WebSocket 用一次性 60 秒 ticket；URL、日志、错误中不出现令牌、配对码或密钥；配对与撤销等安全事件单独写审计日志（0600）。设备在线 / 后台 / 最近活跃由 socket 与页面可见性推导；身份按 tailnet > 来源地址 > UA 顺序区分。
- **远程页面如实反馈**：公网 / 远程连接显示正在连接、重连与失败原因，不假装在线；手机端远程页只读，只提供查看与撤销本机。

归属与守卫：[SECURITY.md](SECURITY.md)、[DEVICE-TOKENS.md](DEVICE-TOKENS.md)、[REMOTE-ACCESS.md](REMOTE-ACCESS.md)、[STATE-MACHINES.md](STATE-MACHINES.md)（§11–§12）、[USAGE.md](USAGE.md)；`server/src/http/auth.test.ts`、`server/src/http/pair.test.ts`、`server/src/state/devices.test.ts`、`server/src/state/pairing.test.ts`、`server/src/state/audit.test.ts`、`server/src/state/public-access.test.ts`、`tests/unit/remote-connection-state.test.ts`、`tests/unit/pair-link.test.ts`、`tests/e2e/remote-loading.spec.ts`。

## 15. 导出与附件

- **导出等 transcript 落齐再读**：`export/prepare` 对比活动 run 的实时内容与已落盘 transcript，只有尚未落盘的实时项算 `liveGap`，有缺口先让服务端回写；`local:true` 的仅本地实时项不算缺口但照常写入导出；无缺口后推进已落盘标记。导出在 worker 按块生成，支持背压与中止，不在主线程拼整包。
- **导出是自包含快照**：保留会话引用的 `@标题` / 静态 chip 与本地文件链接目标；HTML 导出内联附件前校验来源 id、路径、图片类型与单项 10 MB / 总量 64 MiB 上限，绝对链接基于请求来源；不把令牌放进导出；静态导出不读取本地图片。
- **附件有范围与失败反馈**：聊天图片最多 6 张，本地图片只在对话 Markdown 中渲染，复用项目路径保护规则；缺失、受保护或超限分别给出原因与重试。拖入文件 / 文件夹转成引用：桌面端拿绝对路径，浏览器只有文件名且文件夹不可用，并明确提示改用桌面端。
- **写入兼容且错误稳定**：支持 File System Access 时流式写盘，不支持时有界（256 MiB）使用 Blob 并明确报错；错误码为 `export_format_invalid`、`session_missing`、`export_failed`。

归属与守卫：[ARCHITECTURE.md](ARCHITECTURE.md)（§4、§8）、[SECURITY.md](SECURITY.md)、[USAGE.md](USAGE.md)；`server/src/http/session-export.test.ts`、`tests/unit/export-package.test.ts`、`tests/unit/dropped-files.test.ts`、`tests/e2e/dropped-files.spec.ts`、`tests/e2e/markdown-local-image.spec.ts`。

## 16. 诊断与日志

- **状态变化必有结构化日志**：状态变化、用户 / 外部动作、失败或拒绝、后台调度与权限判定都要能回答「谁、何时、对什么、结果或原因」；不记消息正文、内容负载、高频流式数据和令牌密钥。日志级别可配，生命周期事件不受阈值过滤。
- **日志与诊断包脱敏、权限分开**：服务端、客户端与桌面日志独立落盘、0600、按大小轮转；诊断包导出前再次脱敏并去掉 URL 凭据；状态与日志列表所有已认证设备可读，开启临时诊断日志与导出诊断包仅本机主人可操作（否则 403 `local_only`），手机隐藏导出入口。临时诊断级别默认 15 分钟自动回落，配置损坏时回退默认并记录。
- **安全审计独立**：审计日志与诊断日志分开、单独 0600 保存，配对失败按来源限速且不泄露令牌；日志失败不影响请求结果。

归属与守卫：[OPERATIONS.md](OPERATIONS.md)（[日志](OPERATIONS.md#日志)）、[SECURITY.md](SECURITY.md)、[USAGE.md](USAGE.md)、[ARCHITECTURE.md](ARCHITECTURE.md)；`server/src/http/diagnostics-logs.test.ts`、`server/src/http/diagnostics-export.test.ts`、`server/src/http/diagnostics-client-log.test.ts`、`server/src/state/audit.test.ts`、`tests/e2e/diagnostics-ui.spec.ts`、`tests/e2e/diagnostics-log.spec.ts`。

## 17. 桌面壳与更新

- **一个状态目录一个服务**：同一状态目录只跑一个 server；关窗口只隐藏到托盘，只有退出应用才排空 server（停止接新工作，最多 5 秒等 run 收尾，关闭终端，6.5 秒内清完进程组）。排空期间 `/api/health` 仍可读并带 `X-Hermit-Shutting-Down: 1`，桌面端据此等待而不是当成未知故障；用进程注册表与启动时间识别 pid，避免 pid 复用误杀。
- **更新只由主进程管**：检查、下载、校验、安装都只在主进程做；renderer 只能调用无参数 / 无 URL 的查、下、装接口。临时 feed 覆盖只允许 HTTPS 或回环 HTTP。下载完成必须校验通过才能进入 `ready`，进度 100% 仍在验证；后台轮询不覆盖已下载 / 就绪的包。自动检查失败静默并退避（30 分钟到 2 小时），手动检查失败要显示错误。
- **只升不降，安装前先停服务**：版本严格按 semver 只向前更新，不降级，预发布版不会覆盖正式版；安装要求应用位于 `/Applications`。安装前先停并排空 server；失败恢复 `error` 并重启 server，不留下半停止状态；`ready` 不跨进程持久化。
- **重启后只讲本版本变化**：更新后首次打开只在主窗口显示 `(上次看到版本, 当前版本]` 的 `CHANGELOG.md` 变化，离线可读，不抓 Release notes，只弹一次。应用按 asar 打包、关闭 devtools、启用 fuse，令牌经 preload 注入而不落 localStorage / URL，CSP 只放行脚本哈希。

归属与守卫：[DESKTOP-UPDATE.md](DESKTOP-UPDATE.md)、[DESKTOP-REMOTE.md](DESKTOP-REMOTE.md)、[SECURITY.md](SECURITY.md)、[OPERATIONS.md](OPERATIONS.md)；`tests/unit/desktop-update.test.ts`。

## 18. 手机壳与原生桥

- **令牌存原生安全存储**：App 配对由原生完成，令牌存 iOS Keychain / Android Keystore；原生存储失败时令牌暂存在进程内存，WebView 首次 `loadToken` 会拿到它，下一次 `saveToken` 再重试写入；新壳不把令牌放进 URL，原生存储是权威，重配同一服务器后旧令牌不继续生效。旧壳的 `?token=` 仍优先且在任何 await 前从地址栏摘掉。
- **一次性凭据不进历史**：配对链接里的 `token`、`code` 与 `k` 读取后立即从地址栏抹掉；Android 导出的启动 Activity 不接受外部 URL。
- **壳只补浏览器做不到的**：扫码、令牌安全存储、系统返回、回前台、文件选择与安全区由原生补，不复制页面或业务逻辑；桥契约变更同时改 `web/src/mobile.ts`、两端原生壳与 [MOBILE-APP.md](MOBILE-APP.md)。
- **手机远程只读且能收敛**：手机端远程页只展示本机设备与首选地址，只多「更换服务器」与「退出这台设备」（撤销自己）；配对与撤销其他设备只在电脑上做。回前台若主连接超过 5 秒没收到消息先探活，2.5 秒无 pong 重建连接并重放 `hello` 快照；未读与运行状态由服务端保存，不依赖电脑页面一直开着。
- **返回与切页留在壳内**：系统返回只关闭最上层浮层 / 工作台 / 搜索，主界面返回停在当前 tab，不跳回会话；左右滑动切换相邻页、首尾回弹，切回保留列表与滚动位置；推入 / 推出动画统一，工作台与搜索复用会话详情动画。

归属与守卫：[MOBILE-APP.md](MOBILE-APP.md)、[SECURITY.md](SECURITY.md)、[REMOTE-ACCESS.md](REMOTE-ACCESS.md)、[ARCHITECTURE.md](ARCHITECTURE.md)（§9）、[USAGE.md](USAGE.md)；`tests/unit/pair-link.test.ts`、`tests/unit/token-handoff.test.ts`、`tests/e2e/remote-loading.spec.ts`、`tests/e2e/mobile-sidebar-alignment.spec.ts`。

## 19. 通用界面基线

- **各状态可见**：加载、空、失败 / 离线、内容（含未确认）都有明确界面；失败保留已显示内容与输入，提供重试或原因；不可用动作说明原因，不静默吞掉。
- **三端与主题**：桌面、窄窗、手机共用同一份 `web/`，只按 `MOBILE_QUERY` 切换手机布局（iPad 横屏走桌面布局），不按 UA 或平台分叉；原生能力只按 `window.hermitMobile` 检测（没有时为 no-op）；桌面窄窗自动收起面板、放宽恢复原布局，触屏不自动聚焦输入框。浅色 / 深色与 zh-CN / en / zh-TW 都要成立；用户可见文案走 `t` 宏，服务端错误带稳定 code 由前端翻译；颜色只消费 `web/tokens/*.json` 派生的语义变量，主题 family × mode 同时实现。
- **浮层只关一层**：菜单、弹窗、底部面板、图片 / 文件预览共用浮层契约与返回守卫；Esc / 系统返回只关闭最上层，不连带后退底层页面；图片灯箱关闭把焦点还给缩略图。

归属与守卫：[ARCHITECTURE.md](ARCHITECTURE.md)（§8–§9）、[CSS-ARCHITECTURE.md](CSS-ARCHITECTURE.md)（§0）、[COPY.md](COPY.md)（§12–§13）、[USAGE.md](USAGE.md)（§1）；`tests/e2e/smoke.spec.ts`、`tests/e2e/overlay-motion.spec.ts`。

## 维护

- 新 bug / 回归先对照本页判断破坏哪条不变量，再找第一处做错的层；不能归入时不强行归类，先修根因，并判断是否新增一条不变量与守卫。
- 每条不变量必须有归属文档与最低层守卫；换实现时守卫保持不变或更强。删改不变量先改归属文档与本页，再改代码。
- 详细状态机与字段语义在 [STATE-MACHINES.md](STATE-MACHINES.md)，视图解析在 [CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)，用量统计在 [COSTS.md](COSTS.md)，桌面更新在 [DESKTOP-UPDATE.md](DESKTOP-UPDATE.md)，操作说明在 [USAGE.md](USAGE.md)；本页不重复推导过程。
