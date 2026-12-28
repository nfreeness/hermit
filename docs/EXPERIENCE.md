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

归属与守卫：[ARCHITECTURE.md](ARCHITECTURE.md)（§2、§6）、[STATE-MACHINES.md](STATE-MACHINES.md)（§11–§12）、[DESKTOP-REMOTE.md](DESKTOP-REMOTE.md)（presence）；`tests/unit/attention.test.ts`、`tests/unit/session-attention-reducer.test.ts`、`tests/unit/notification-policy.test.ts`、`tests/e2e/attention.spec.ts`、`tests/e2e/multi-window.spec.ts`、`tests/e2e/notification-open.spec.ts`。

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

## 7. 列表、搜索与导航

- **一个会话只在一处**：置顶优先，其次是分区，最后是项目；同一会话不会同时出现在多个容器。拖拽期间列表保持原位，只显示插入线和跟随指针的浮动行；落点不产生新顺序时不显示线，松手才提交。
- **排序可预期**：手动排序与最近更新按账号全局同步；从最近更新切回手动恢复已保存顺序，手动模式下新会话按创建时间排最前，不被更新时间打乱。置顶、分区、项目与顶层顺序同时用于数字键和上一个 / 下一个会话跳转。
- **悬停与虚拟化不添乱**：长列表按可见顺序虚拟化，行内操作与悬停卡对齐对应行；悬停卡首张延迟出现、之后同列表切换立即替换且不淡入，可移入阅读，点击、拖拽、右键、Esc 立即关闭。
- **搜索与查找一致**：全局搜索标题与正文；会话内查找覆盖未挂载行，已挂载行按实际渲染文本、未挂载行按相同折叠 / 披露口径推导，高亮、匹配数字与复制口径一致，跳转能挂载并定位到目标行。
- **返回记录不越界**：后退 / 前进只记录当前 tab 的会话顺序，新选会话截断前进；弹窗打开或右栏最大化时不移动记录，也不触发浏览器后退；刷新或换窗口从当前会话重新开始。最近活动视图按运行中、今天、昨天、最近 7 天分组，超过 7 天不列出，模式是窗口级视图状态。

归属与守卫：[USAGE.md](USAGE.md)（§1–§2）、[ARCHITECTURE.md](ARCHITECTURE.md)（§8）；`tests/unit/session-drag.test.ts`、`tests/unit/session-number-hints.test.ts`、`tests/unit/session-search.test.ts`、`tests/unit/session-list-time.test.ts`、`tests/unit/virtualRows.test.ts`、`tests/unit/findIndex.test.ts`、`tests/e2e/sidebar-virtual.spec.ts`、`tests/e2e/find-semantics.spec.ts`、`tests/e2e/optimistic-feedback.spec.ts`。

## 8. 终端、窗口与平台

- **视图状态只在窗口**：当前会话、面板开合与尺寸、右栏 tab、底部终端 tab、滚动位置、终端 tab 留在本窗口；广播只含会话、运行、任务、未读等共享状态。刷新保留窗口状态，新窗口与应用重启不继承面板与终端标签。
- **终端归属明确**：终端在服务端执行，归创建它的 `{deviceId, viewId}` 独占；关 tab 即终止，socket 断开只给有限宽限，超时或长期无人连接回收。撤销设备会终止该设备的终端、中止它发起的运行并删除其排队消息，其他设备不受影响。
- **窄窗与手机同一套 UI**：浏览器、桌面与原生 App 共用 `web/`，只按 `MOBILE_QUERY` 切换手机壳，不按 UA / 平台分叉；原生能力只按 `window.hermitMobile` 检测（没有时为 no-op）。桌面窄窗自动收起面板、放宽恢复原布局；触屏不自动聚焦输入框。
- **手机返回不穿层**：手机主界面左右滑动切换相邻页、首尾回弹，切回保留列表与滚动位置；系统返回只关闭最上层浮层 / 工作台 / 搜索，主界面返回停在当前 tab，不跳回会话。推入 / 推出动画统一，工作台与搜索复用会话详情的动画。
- **多窗口经服务端同步**：窗口之间不直接通信；未读、运行、任务状态经服务端广播，各窗口本地状态互不覆盖。桌面临时关闭窗口只是隐藏到托盘，只有退出应用才排空 server（停止接新请求、收尾 run、回收进程组）。

归属与守卫：[STATE-MACHINES.md](STATE-MACHINES.md)（§10–§11）、[ARCHITECTURE.md](ARCHITECTURE.md)（§2、§8、§9）、[USAGE.md](USAGE.md)（§1、§5）；`tests/e2e/terminal-owner.spec.ts`、`tests/e2e/multi-window.spec.ts`、`tests/e2e/attention.spec.ts`。

## 9. 通用界面基线

- **各状态可见**：加载、空、失败 / 离线、内容（含未确认）都有明确界面；失败保留已显示内容与输入，提供重试或原因；不可用动作说明原因，不静默吞掉。
- **三端与主题**：桌面、窄窗、手机；浅色 / 深色；zh-CN / en / zh-TW 都要成立。用户可见文案走 `t` 宏，服务端错误带稳定 code 由前端翻译；颜色只消费 `web/tokens/*.json` 派生的语义变量，主题 family × mode 同时实现。
- **浮层只关一层**：菜单、弹窗、底部面板、图片 / 文件预览共用浮层契约与返回守卫；Esc / 系统返回只关闭最上层，不连带后退底层页面；图片灯箱关闭把焦点还给缩略图。
- **状态各归其位**：账号 / 全局偏好经服务端同步，窗口级视图状态（布局、当前会话、滚动、面板、终端）只在本窗口，设备级偏好按设备保存；不把窗口状态写进广播，不把共享状态只放窗口本地。

归属与守卫：[ARCHITECTURE.md](ARCHITECTURE.md)（§9）、[CSS-ARCHITECTURE.md](CSS-ARCHITECTURE.md)（§0）、[COPY.md](COPY.md)（§12–§13）、[USAGE.md](USAGE.md)（§1）；`tests/e2e/smoke.spec.ts`、`tests/e2e/overlay-motion.spec.ts`。

## 维护

- 新 bug / 回归先对照本页判断破坏哪条不变量，再找第一处做错的层；不能归入时不强行归类，先修根因，并判断是否新增一条不变量与守卫。
- 每条不变量必须有归属文档与最低层守卫；换实现时守卫保持不变或更强。删改不变量先改归属文档与本页，再改代码。
- 详细状态机与字段语义在 [STATE-MACHINES.md](STATE-MACHINES.md)、视图解析在 [CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)、操作说明在 [USAGE.md](USAGE.md)；本页不重复推导过程。
