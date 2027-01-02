# 会话视图

本文描述 Hermit 与 Claude Code CLI 对同一份 jsonl 给出同一个「当前对话」的视图解析、显示链、按对话行分页、增量缓存与计划折叠。解析以 CLI 的 resume 行为为对照，取舍见 [decisions/2026-11-18-jsonl-view-parity.md](decisions/2026-11-18-jsonl-view-parity.md)。外部持有覆盖 `busy` / `held` / `runningSource`，缺口见 §3.1。

## 1. 不变量

Claude Code 的会话文件是**追加式 DAG**：每行有 `uuid`/`parentUuid`，`last-prompt` 记录叶子检查点，`compact_boundary` 切分纪元，rewind/fork 留下被放弃的行。

- **I2 视图等价**：单写入者文件上，上下文链（`resolveView().chain`）必须与 CLI `--resume` 一致，覆盖 checkpoint、rewind、compaction、sidechain、分支。唯一例外是 D1（见 2.1）。
- **I3 视图稳定**：解析时只沿选中叶子的后代延长；其他分支的新行只更新徽标，不切换视图。当前没有持久钉选，也没有显式切换分支。
- **I6 计划是推导量**：todo/计划是选中链上工具事件的纯折叠，不落盘、不跨分支泄漏。

## 2. 视图解析

### 2.1 CLI 的实际规则

1. **压缩重连（`n_o`）先于一切**：取最后一条带 `preservedMessages|preservedSegment` 的 boundary。按 preserved 列表重连 parent、把 anchor 的其它子行改挂到 tail、删除未保留的旧行、清零 preserved assistant usage；返回 preserved tail。
2. **checkpoint**：`Co` = 文件顺序最后一条 `last-prompt.leafUuid`（不是目标时间最新），遇 boundary 重置；`vo = explicit===true || (vo && leafUuid===Co)`。`leafUuid===null && explicit===true` 是 rewind to empty。
3. **最后一行**：`ko` = 最后一条非 sidechain、非 `system file_snapshot`、非 `attachment fork_briefing`、且**不是无父的元数据行**的行。重命名写下的 `custom-title` 是 `parentUuid: null` 的根行，它没有祖先，不能当锚点——用它会让整个会话解不出叶子，显示链退化成「整份文件」。`permission-mode` / `mode` / `cost-state` 同理。
4. **叶子裁决（`Wr`）**：有有效 checkpoint 时从 `Co` 出发；`ko` 是延续则取 `ko`，必要时延长到最深后代，再上溯到第一条 user/assistant。否则取所有终端行，各自上溯到第一条 user/assistant 祖先，按 `DIt` 只保留「该祖先没有 user/assistant 子行」的，多叶用 `Co`/`ko` 收敛。

**D1（有意的偏离）**：`Co` 指向 `away_summary` / `turn_duration` / attachment 等元数据行时，先取它最深的 user/assistant 后代；没有就取时间最新的 user/assistant 行。CLI 会因此把最后一条回复藏掉，Hermit 恢复它。这类元数据行在 `~/.claude/projects` 的真实会话中确实存在；rewind 的 `Co` 是 user/assistant 行，永远有效。

注意：**文件行序 ≠ DAG 序**（真实会话中存在 assistant 行早于其父行的情况）；`ko` 只能当锚点，不能当叶子。

### 2.2 算法

实现顺序就是 2.1 的四步；`resolveView` 返回 `{leaf, chain, branches, reason}`。分支不按「分叉点」猜：先按 `DIt` 求出所有叶子，再和选中链比。**分支身份用 tip**，分叉点只用于显示分组。两个守卫缺一不可：只有 assistant、没有用户输入的是同一轮的续写；只有用户输入、没有 assistant 的是被中断的 prompt。

关键实现约束：

- `walkParents` 只沿 `parentUuid`；`n_o` 之后不需要 `compactionSeam`（seam 会把整条旧纪元祖先链拉进来）。
- `descendsFrom` 用 parent map 做 O(depth) 判断，不要为每个节点存完整祖先集合（O(n²) 空间）。
- `firstUserOrAssistantUpward` 是必须的：`Gr` 经常是 attachment/元数据行。
- 全零 UUID 的 `explicit:true`：`Co` 指向不存在的目标，回退 `ko`；不要当成清空。
- **版本漂移**：以用户实际会 resume 的 CLI 版本做对照；SDK 升级时重跑夹具。

### 2.3 分支

`branches.length > 0` 即显示分支徽标（选中分支本身不算）。视图由 2.2 解析出的叶子决定，没有持久钉选，也不提供显式切换分支。

- 新行只延长当前叶子的后代时视图不变；其他分支增长只更新徽标。
- 分支元数据 `{tipUuid, lastAt, preview, entrypoint, messageCount, selected}` 随全量/分页/增量响应下发，并写进 IndexedDB。摘要的 `updatedAt` 取最后一条人类提示的时间（转录没有提示时回退创建时间）；项目视图、最近活动视图与项目排序都按它。resume 重写的 `cost-state` / `mode` / `last-prompt` 等无提示行、助手回复和文件 mtime 都不推进排序，和主流 Agent 客户端的「最近更新」一致。有分支时显示徽标解释时间跳动。

### 2.4 缓存接缝

`parseSessionFile` 有全量和增量两条路径（`server/src/claude/store.ts`）。`relinkPreserved` 会删除/重挂行，视图变化会改变 `isActiveRow`，所以缓存必须存 `View`，不能存 `activeIds`。

- 增量追加时在新图上重新求 `View`；`isActiveRow` 直接读 `view.chain`。
- 全量回退：compaction boundary、新叶子不是旧叶子后代（rewind/兄弟分支）、子行先于父行、显示链不是旧显示链超集。所有判断在修改缓存前完成。
- 视图变化不改文件：`detailCache`/`summaryCache` 的 key 会命中旧视图，必须 `invalidateSession(id)`。
- 切换视图必须全量重建 `items`，不能走增量合并。
- 行号基准：`n_o` 后仍用原始文件行号；增量用 `consumedRows`，全量重建后从 0 重新计数。

### 2.5 显示链：完整历史

`resolveView` 同时给出两条链：

- `chain`：上下文链，用于分支判定、`zeroUsage`、token 统计。
- `history`：显示链。从 `chain` 里最老的 compact boundary 出发，取 `preservedMessages.allUuids|uuids`，再沿 preserved 首行的原始 `parentUuid` 上溯到上一个 boundary，重复到文件开头。

规则：

- 只用原始父图，只沿父链上溯；rewind 掉的兄弟分支不进显示链。
- boundary 自身进显示链，保留「上下文已压缩」分隔条。
- **接缝选择**：优先取 `chain` 上最老的 boundary；CLI 不总把新纪元第一行挂到 boundary 上，此时取「写在 chain 自己那些行之前」的最新 boundary，判断时排除 preserved 行。
- **preserved 与 rewind**：preserved 列表只要有一部分落在 `chain` 上，就以 `chain` 为准；一行都不在 `chain` 上时整段保留。
- 缺失的 uuid 跳过；整段缺失或撞到已删除祖先 → 停止拼接并置 `historyTruncated`，列表到顶显示「更早的消息已被删除」。
- **从压缩纪元开头的文件**：最老的 boundary 之前没有任何 user/assistant 行，而它自报丢过内容（`cumulativeDroppedTokens` 或 `messagesSummarized`）→ 同样置 `historyTruncated`。分叉复制出来的会话只复制当前纪元，boundary 的 `parentUuid` 被写成 `null`，只看父链会把它当成自然起点。
- **重复 uuid**：首次出现优先；`buildViewGraph` 丢弃后续副本，`consumeEntry` 用 `seenUuids` 保证一行一个 item。
- **并行工具结果**：多个 `tool_use` 的结果行挂在各自调用下，是链上的兄弟；按「父行在 `history` 里」判为活跃，否则调用永远没有结果。
- 记账行（无 uuid 的 `last-prompt`/`mode`/`queue-operation`）不参与显示链判定，仍按文件顺序下发；分页只数对话行。

**agent 转录不套用这套裁剪。** subagent 文件由 `parseSessionFile(..., includeSidechain: true)` 读取，`resolveView` 收到 `agent: true`：它没有主链行，leaf 永远解不出、接缝也无从拼接，压缩裁剪只会吞掉面板唯一读者能看到的旧行。因此 `history` 取文件里全部 uuid、`deletedBefore = null`、按文件顺序渲染；agent 文件没有 rewind/分支语义，`branchCount` 恒为 0。

**分叉点（`resolveForkPoint`）以 `history` 为判据，不是 `chain`。** 压缩前的回复仍然渲染、仍然带分叉按钮，而 `chain` 只是当前纪元；用 `chain` 会把界面上能点的按钮全部拒掉。向后延长到回合最后一条时止于起点所在纪元的 compaction seam，否则切点会跨到压缩后的轮次。

## 3. 外部持有与统一占用

`server/src/claude/session-registry.ts` 读 `~/.claude/sessions/*.json`，按 pid 存活与 `status` 判定 `busy` / `held`（`waiting` 也算持有），同一会话多行时取 `held` 优先、其次 `updatedAt` 最新的一行。Hermit 自己拉起的 CLI 记在 `processes.json`（`kind: claude`），按 pid 从这些行里剔除：`sdk-ts` 分不清自己的子进程和别的 SDK 应用，不剔除会把暂停中或刚结束的回合标成「由外部会话发起」。真实终端里的 CLI 也写 `sdk-ts`，所以还要看控制终端：异步 `ps -A -o pid=,tty=` 按 `pid:startedAt` 缓存，有 tty 的 SDK / 未知来源行按 `terminal` 处理；没有 `startedAt`、没有 tty 或探测失败的行保持原判，死行不套用 tty 结论。`isInteractiveExternalHolding` 因此也会拦住删除终端持有的会话。

所有外部/后台占用统一由 `SessionControlService` 汇总为会话摘要的 live `control`（`session_controlled` / `session_state_unknown` 守卫，见 [STATE-MACHINES.md §8](STATE-MACHINES.md#8-外部与会话占用)）：Claude registry 的 `busy`/`waiting`（`kind:'bg'` 的后台 job daemon 行由 job 快照代表，停止后的短暂残留不算外部写者）、进程空闲但 transcript 末段仍有未结算后台任务、Claude 后台 job 与 Codex writer-lock/own thread 都进入同一份 control，前端写缓存前由 `stripLiveState` 剥离。会话存在 control 时不能直接续写，只能安全分叉（`POST /sessions/:id/fork` `mode:'safe'`，带 `expected.controlRevision`/`forkToken`）：分叉计划从原始 transcript 的完整解析计算已完成回合切点与进度摘要，执行前校验源前缀与内容绑定切点字段（切点之后追加不算漂移，`full` 才比较整份快照含 `snapshotKey`），执行后用同一规范化器全量校验新 fork 内容，漂移时删除新 fork、强制全量重算并返回 `session_fork_changed`。外部回合本身仍只观察不接管：启动 run/写入前由统一写守卫拦截；`held` / `runningSource` 仍随摘要下发用于来源展示与旧客户端兼容。

### 3.1 已知缺口

- 控制态按单进程缓存生效；多实例共用同一状态目录时的跨实例租约仍未实现；
- Claude 外部注册表在没有 pid/tty 归属信息时仍按原判保守处理，不能区分所有未知 shell/半行状态；
- 外部进程可在 Hermit 本地运行中途自行开始，Hermit 只能保证自身不在已知占用或未知时启动/写入。

## 4. 计划与 todo

### 4.1 事件形态

- `mcp__ccd_turn__update_plan`：`{scope, items:[{content,status}]}` 全量快照；`{done:[1,2,…]}`（1-based）；`{advance:true}`；`{start:n}`。
- `mcp__ccd_turn__wrap_up`：`{recap, ask?, actions?:[{label}]}`。
- `scope` 实测有 `first_task` / `continuation`；同一轮里 `continuation` 是同一计划的后续快照。

### 4.2 折叠

计划是**会话级**的（desktop 以 cliSessionId 为键），不是每 turn 一份。沿选中链顺序折叠，每个 turn 结束时对「当前计划」拍快照。

折叠顺序：沿选中链遍历 `update_plan`。`items` 全量替换（必须有 `scope`）；`done`/`start` 独立应用（1-based）；`advance` 把当前 `in_progress` 置 `completed`、下一个 `pending` 置 `in_progress`；每个 turn 结束拍一次快照。`plan` 跨 turn 保留，不要每轮从 null 开始。

- `done` 与 `start` **独立应用**，不要 else-if；先 `done` 再 `start`，最后 `advance`。
- `items` 缺 `scope` → 忽略；没有 `items` 的增量发生在首个快照之前 → 丢弃。
- 跨 turn 增量必须生效；按「每 turn 从 null 开始」会得到空计划。
- 渲染粒度：每个 turn 一张计划卡，位置在该 turn 第一条 `update_plan` 的 tool 行处，内容是该 turn 结束时的快照；同 turn 后续 `update_plan` 行隐藏。在 `TurnView`/`buildTimeline` 的 turn 层注入。
- `wrap_up`：turn 末尾一张「小结」卡；`actions` 三态：`{label}` 填入输入框、`{action}` 不支持时禁用并说明、`{action,label}` 忽略模型 label。
- 工具文案：`update_plan` → 「计划」，`wrap_up` → 「小结」；分支隔离；不落盘。

### 4.3 显示时机

计划是运行中的进度，不是对话内容。回合运行中，计划卡随过程分组一起显示；回合结束后，它只出现在展开的时间线里，随 digest 一起收起。运行中的状态只属于会话正在工作的那一轮：`Message.tsx` 只把 `active` 传给最后一轮，调用行的流式状态还要求当前写入者是 Hermit run。

### 4.4 过程显示的三层

1. **回合**：运行中也显示时间线；状态行在回合顶部，占完成后 digest 的位置，同时是本回合的折叠控件。简洁档运行中默认收起（只留状态行），标准与详细默认展开；完成后简洁与标准收起到同一位置的 digest（`已完成 12分35秒`），详细保持展开，digest 变成手动收起控件。默认只保留最终回答，展开才出现完整过程。
2. **分组**（`TurnSegment`）：一段连续的过程行，头部 24px，由前导图标和一行标题组成；运行中的分组头写当前动作并带这一步的类别图标，结束后的分组头用分组字形、标题写这段做过哪几类工作。一条运行中的回合同时只有一个 live 分组：最后一个可见分组是过程组时就是它（两次调用之间也算当前），否则是最后一个带运行中工具的过程组；被后续工作越过的旧分组按已结束显示，里面的陈旧 running 标志不点亮第二个 live 分组。分组体可展开：简洁档默认收起；标准档运行中只展开当前活动分组，走过的那几段随下一段开始收起（读者点开过其中任一行的分组除外），回合被读者展开看时全部分组体展开；详细档默认全部展开。收起时只剩标题行；三档都保留分组头。
3. **行**：分组的正文是思考行、工具行和活动行。工具行一行一个调用，点开才显示输入与输出；思考行一行一个块，点开才显示 Markdown；活动行（子代理 / 后台任务）与工具行同构，行上只放名称、未完成状态和耗时（耗时始终显示，状态只在运行中 / 失败 / 已停止时出现），点行主体展开：子代理显示启动时的提示词（最多五行），后台任务显示命令与输出，展开体末尾的「查看完整对话 / 在侧栏中查看」进入右栏的完整记录。消息数、工具调用数和 tokens 属于记录，显示在右栏详情头部，不占对话行。

活动行运行中常显在时间线上，结束后归入所在的过程分组，跟着这轮工作一起折叠；后台任务跨回合仍在运行时继续留在时间线里。回合折叠时保留哪些正文由「保留全部回复」开关决定，默认关闭：回答取本轮最后一个非过程内容块：向后跳过工具、思考、活动、提问与 `commentary` 进度消息，最后一段正文保留；运行时标为 `final_answer` 的收尾答复优先；没有可识别回答的回合照常收成可展开的 digest。已完成回合始终按档位默认折叠或展开；未读进入与显式跳到最新（进入未读会话、通知、回到底部按钮、大纲跳到最新）只定位到最新一行，不自动展开过程，普通滚动回底与流式跟随也不展开；手动回合/分组折叠选择按稳定 key 跨挂载保留并优先于默认规则，运行中 activity 不占当前过程组，手动收起不被 `hasRunning` 重置。打开后所有正文保留，只收起过程分组。只由收尾答复组成的回合没有可折叠内容，不出现状态行或 digest。这条只作用于已完成的回合：运行中收起只隐藏过程，正文一律保留——刚写完的一段不该因为后面开始一次工具调用就在阅读中消失。两种情况用户消息、运行中的活动行和回合变更卡都仍然可见。压缩行按来源区分：自动压缩属于这一轮的过程，跟着回合一起折叠；手动 `/compact` 是读者单独发的命令，和它的气泡一起保持可见并分隔上下回合。展开回合后完整时间线原样出现。

分组的正文在标准档封顶 `clamp(160px, 45% 可视高度, 400px)`，上下边缘用渐隐提示还有内容，运行中跟随最新一行，读者向上滚动后停止跟随；内层滚动体上滚同样停止跟随并让主 transcript 退出贴底，内层位置跨分组重挂保留。标准档运行中只有当前活动分组默认展开，其余分组体收起（读者展开过行的分组保持展开）；运行中的活动行暂时独立在过程组外时，它前面的过程组仍算当前分组，不因活动行出现而失去默认展开。回合结束后读者展开回合时全部分组体展开（仍封顶）；简洁档的组体不自动展开，详细档的组体不封顶。

回合折叠、分组体、工具行与思考行的展开/收起都是即时切换：没有高度过渡，收起立即卸载内容，展开一次布局到位。过程行（digest、分组标题、工具行、思考行、活动行）与正文同用 `--md-font-size`，随界面字号设置一起缩放；digest、状态行和活动行的耗时、外部写者的来源注也跟随该字号（来源注用次要色区分），只有状态等次要信息用更小字号。

展开或收起任何过程行、分组、回合都是阅读手势：底部跟随先让位，视口停在读者点的位置，内容在原地下方生长或收合；读者自己回到底部后恢复跟随。运行中的回合以顶部状态行为锚点：状态行留在原处，展开的过程在它下方生长。transcript 容器在捕获阶段统一处理这类点击，工具行的键盘 Enter/空格同样生效。

滚动区归读者。底部跟随只在读者位于最新一行时生效；导航条跳转、查找命中、搜索结果打开都是一次性目的地：目的地停稳前新到的 token 不贴底、旧页不落位、旧页补偿不写，停稳后交还——落在底部就恢复跟随，否则停在目标。所有程序化写入（贴底、恢复阅读位置、旧页补偿、跳转、查找）都先记为「我们写的」；滚动事件据此区分我们自己的写入与读者或系统移动的视口：陌生位移离开底部即停止跟随（应用内查找、浏览器原生 ⌘F、Tab 焦点、拖选自动滚动都走这一条），回到底部只认真实位移，贴底自身留下的零位移与 ±1px 回声不会重新开启跟随；内容变矮导致的浏览器 clamp 与被动收缩不算读者回到底部，不重新开启跟随，用户明确在底部时新内容继续跟随。读者在 transcript 内任意位置向上滚动——包括分组内层滚动体上的滚轮、触摸、键盘和滚动条拖动——都视为离开底部；主 transcript 已保存阅读位置时，内容暂时缩到不足一屏也不会自动恢复跟随。读者在对话内选中文字时，贴底、自动折叠和后台任务输出的跟随都让位，视口归读者；显式发送、回到底部、点击通知打开与切会话落底仍然生效。系统开启「减少动态效果」时，跳转与查找的显式滚动改为即时，不播放平滑动画。离开底部期间新增的用户 / 助手行以离开时的尾部回合为锚点计数，回到底部按钮显示「N 条新内容」；同一条正在增长的回答不算新行，锚点随整窗替换消失时退回纯箭头。所有导航 tick 都要有落点：目标行不在已加载窗口时落入所属回合的头部。切回会话时的阅读位置恢复同属程序化落位：记录的行锚点在当前窗口内直接落位，在窗口外且仍有更早历史时先以临时锚点稳住视口、按有界预算向前分页再落位；恢复期间读者滚动、发送、回底或切会话立即交还视口并取消在途加载，预算耗尽或页失败停在当前窗口等待重试，只有确认锚点不在历史里（无更早历史、404、`reset`/分支切换）才清记录回底。恢复不因保留前缀的 tail 帧重置，只有可验证同分支且未截断/复位的 tail 帧才保留已加载的旧前缀与游标；`metadataPartial` 或缺失 `turns` 的整窗替换按新游标重取，不当作历史消失。

导航条的 tick 是独立的全会话大纲（活动分支可见用户消息），不随内容窗口增删；窗口外目标同属一次性目的地：在窗口上方先用有界 `loadToTarget`（单次 6 页/1200 行、不超 `WINDOW_ROWS`）向前分页，预算耗尽或失败保留窗口与位置并显示「继续加载到该消息」重试；目标在窗口下方或预算不足时改走 `around` 整窗替换（单页 ≤`WINDOW_ROWS`、清旧游标，仍不写 `tail-segments`），`around` `reset` 只重取大纲并提示该消息已不存在，替换失败保留当前窗口可重试。加载中读者滚动/触摸/翻页键、发送或切会话取消旧跳转，连续点击只保留最后意图；窗口替换、裁剪与跟尾不减少已加载 tick，`>=2` 条用户消息才显示 rail。

### 4.5 显示档位与折叠规则

策略集中在 `web/src/state/turnFold.ts`：`turnPresentation` 决定三档默认展开到什么程度，`foldableGroup` 决定哪些分组随回合收起。三档是同一根轴上的三档——过程默认允许占多少高度：

| 档位 | 运行中 | 完成后 | 手动展开后 |
| --- | --- | --- | --- |
| 简洁 | 收起，只留状态行 | 折叠成 digest | 只有分组标题，组体收起；标题只有工作类别，已结束的思考行不显示摘要 |
| 标准 | 展开，只展开当前活动分组的组体、行可见，组体限高 | 折叠成 digest | 行可见，组体全开且限高；有运行中的工具时标题带它的目标 |
| 详细 | 展开，组体展开、行可见，不限高 | 保持展开，digest 变成手动收起控件 | 行可见，不限高 |

档位只决定默认值，不决定能力：三档都能手动展开和收起，详细档完成的回合也能手动收成 digest。简洁档手动展开仍只到分组标题，否则它和标准档在手动展开后完全相同。标准档运行中只默认展开当前活动分组；详细档的分组体默认全开；标准档的组体封顶，详细不封顶。行正文（工具输入输出、思考 Markdown）三档都要点开，不随档位默认摊开。本轮的手动选择按稳定节点身份记在窗口内该会话的视图里（每个会话独立保存，共享或分叉的节点 id 不串用），优先于默认值，跨过完成时刻、组件重挂、磁盘与 live 合并、活动行进出过程组都不重置；新回合的节点不沿用旧选择。手动展开过的旧分组不会被自动收起，点开组内任一行的分组同样算读者放置。

- **回合**（`turnLive`）：Hermit run 正在生成（`working`；`paused` 表示这一轮已结束），或外部 CLI 处于 `busy`/`waiting`（摘要里的 `held`）。本轮有可折叠内容（过程行，或被「保留全部回复」收起的中途叙述）且未被停止时，顶部状态行是可折叠按钮（`aria-expanded`，箭头紧贴文字之后）；运行中即使还没有可折叠内容也显示状态行，但它是静态标签；被停止时同样退化。完成时没有可折叠内容就不出现 digest。
- **运行时标注的进度**：Codex 的助手消息自带 `phase`。`commentary` 是回合中途的进度播报，跟着过程收起；`final_answer` 是本回合的答复，折叠时保留。没有标注的运行时不猜，仍以最后一个正文行作为收尾答复。
- **正文保留**是独立于档位的设置（「保留全部回复」开关），默认关闭；档位只决定默认展开程度，不影响保留哪段正文。
- **运行中状态行**：在回合顶部，由「工作中」和跳动的计时组成（本地发送尚未被服务端确认时写「发送中」和计时，确认后回到「工作中」）；回合结束时原位换成「已完成 …」，除此之外不改写——步骤怎么变都不动这一行。计时从本轮回合自己的起点算起（不是整次运行的起点），计的是模型活动时长：等后台任务时停住，恢复后接着累计；服务端没有给出回合起点时不显示时长（本窗口刚发出的乐观回合沿用本地发送起点）。同一回合在 transcript 里的原生时长按活动段相加，超过该回合自身墙钟跨度的值不采信；Hermit 时钟运行时（Claude）的完成摘要、刷新后详情与 Hermit 时长记录也统一用该活动时长，不再用运行时原生 `duration_ms` 覆盖。外部写者阻塞时，标签前显示一个问号；来源注（`由 … 发起`，与标签同字号、次要色）在同一行、计时之后，标签本身只写状态，不重复来源；权限或计划确认的等待注仍在状态行下方，而不是回合头。状态行不扫光，跳动的计时就是它在跑的表示。当前阶段（`正在启动运行时`、`正在准备消息`、`已交给运行时，等待输出`、`等待模型响应`、`正在思考`、子代理运行中）只写在过程分组标题和会话列表第二行里，不替换回合头标签。
- **完成后的 digest**：本轮有过程行、活动行、可折叠的中途叙述、被取消或被写者中断时出现；可折叠时是按钮（`aria-expanded`），不可折叠时是同一行的静态标签。只有最终答复的回合不出现。标签为 `已完成 …`（没有可用时长时只写 `已完成`），被用户取消的回合为 `已取消 …`（没有可用时长时只写 `已取消`），写者在回合中途关闭而打断的回合为 `已中断 …`（同样按有无时长取舍）——它不是读者取消的，不走取消文案。digest 高 33px，底部一条发丝线（`--line-width`），与下方时间线间隔 16px；运行中的状态行用同一尺寸与分隔线，回合完成时两行原位替换，时间线不跳动。
- **不折叠的回合**：被用户停止的回合保持展开，digest 退化为静态标签。回合中途的用户消息不阻止折叠——它不是过程行，折叠后仍然可见。提问记录属于过程行，和工具行一起随工作步骤收起——已答的提问在展开后按「提问 · n/m 已回答」列出题目与答案，等待外部回答时由回合顶部状态行标注等待。
- **手动状态**按节点身份保存在窗口的会话视图里，组件重挂、行键变化、磁盘合并与活动行归组都不重置；新回合或新窗口从默认开始，`active` 的变化不许清掉它。没有手动选择时，回合完成会按「完成后」规则收起。

外部 CLI 阻塞在 `waiting` 时仍算 live：状态行保持「工作中」，标签前带一个问号，并在下方标注等待外部确认；客户端把 transcript 里这条未回答的 `AskUserQuestion` 渲染成工作步骤里的只读提问行，展开后是题目与选项——它由外部 CLI 持有，Hermit 不代答。权限或计划确认没有可读取的选项结构，只标注等待外部确认；没有结果的工具行显示问号，不显示为已结束。不提供批准/拒绝入口。点开会话只确认提醒层（侧栏点、角标、标题、通知），不改 `held`，也不折叠这一轮。

### 4.6 过程行

**分组标题**由分组内的过程行派生（`web/src/utils/processActivity.ts`）：

- 已结束的分组按出现次数排序取前三类工作，次数相同按首次出现排序；有工具调用时不再列「分析」。标题用完成时（`已完成分析`、`执行了命令`、`已读取文件`、`修改了文件` 等），不带次数。两个类别用「并」连接，两个标签都以「已」开头时省略第二个的「已」；三个用逗号连接；超过三类时末尾加「等」。
- **分组头前导槽**在已结束的分组里固定显示「分组」字形（四宫格），不管组里做过几类工作——分组头代表整段运行，不能长得像它下面的一行；运行中的分组头换成当前步骤的类别字形，读者看的是正在发生的那一步。展开箭头是标题之后独立的 inline 槽位，不替换图标，只在 hover、focus、展开态与触屏出现。hover 与 focus 只加深颜色。过程行文字使用第三级文字色；hover 时整行——文字、左侧图标与右侧箭头——一起升到正文色，运行中行的扫光同时让位为实色。
- **图标只有一张表**（`web/src/components/process/processGlyph.ts`）：分组标题、工具行、思考行、活动行、计划卡和右栏任务卡都从这里取字形，调用处不选图标。摘要类别和任务类型两套名字在表里指向同一字形（`subagents`/`agent`、`commands`/`command`/`task`、`monitor`、`workflow`），所以行内同一类工作不会出现两个图标；思考和计划各只用一个字形（大脑、清单），工作流用节点连线。行内字形 13px，分组标题 14px，卡片头部按上下文取更大尺寸。
- 监视和工作流任务保留自己的类别（`已监视`、`已运行工作流`），不并进「命令」，标题才说得准这段做过什么。
- 运行中的分组标题是「正在…」；标准档在有运行中的工具时于标题后接它的目标，简洁档只保留类别。详情只取最新一个运行中的工具行的目标（没有目标时用工具名）。没有运行中的工具时：回合还在进行、模型下一条消息还没有可见内容，标题写「等待模型响应」，不声称看不见的思考；已经有可见的思考块，才写「正在思考」。外部写者的转录只有写完的行，所以它只在会话摘要报告忙碌、且转录里没有未完成调用时写「等待模型响应」，同样不声称看不见的思考。都不沿用旧步骤文本。思考正文不参与活标题：它是模型对自己说的话，不是步骤名，且每写完一段就会变。详情压成一行并截到 160 字符。外部写者不伪造流式，只有 Hermit run 的活行有扫光：一道高光从右向左掠过文字，同一行的标题、分隔点、目标与计时共用一条连续光带，图标和状态点保持自身颜色。图标和标题取同一份稳定快照，随步骤更换时一起做交换动画——旧行（图标与标题）向上带模糊淡出，新行从下方升起，150ms 完成；扫光画在标题自己身上，这样淡出和模糊才作用得到它。新快照要连续保持 300ms 才替换旧快照（拖尾防抖）：更短的一闪而过的步骤，图标和标题都不显示，连续的快速切换不会让标题抖动。

**工具行**是一行 24px 的骨架：类别图标、动词标题、分隔点、目标（如命令描述、文件路径）、右侧状态与展开箭头。已结束的行不显示完成标记；等待外部确认显示问号；外部写者在跑但 Hermit 没拿到结果时显示转圈；失败显示「失败」并把目标标红。展开箭头只在 focus、hover、展开态和触屏出现（悬停只预览箭头，行本身变色表示可点）。点开显示输入、输出与文件预览，展开/收起即时切换，收起后不占位也不进入焦点顺序。目标区只占文本宽度，状态与箭头紧随其后；只有文件名本身打开文件预览，空白处仍然展开该行。Bash 的目标优先用模型写的 `description`，没有才用 `command`。

**思考行**只消费协议里的 `Block.thinking { text, done, startedAt }`，不额外落盘；折叠行是 `思考 · 单行摘要`，运行中是 `思考 · 已思考时长`，展开体是该块的 Markdown（紧凑字号），每块独立展开。空白块不渲染。

- **运行中只显示时长**：Hermit run 流式中的块显示 `startedAt` 起跳的秒表（`思考 · 12 秒`），不显示任何思考正文。正文是模型对自己说的话，首行就是正在写的半句，且每写完一段归属的段落就会变；把它放进折叠行或活标题，就是「一边思考一边滚原文」。秒表随块结束停止。
- **摘要只属于已结束的块**：取第一条非空行，行内是纯文本并去掉 `**` 标记。标准和详细档显示摘要，简洁档只显示「思考」。
- **流式只属于 Hermit run 的活尾**：只有时间线最后一个节点、最后一块且 `done !== true` 才是运行中；运行中的思考行、工具行与活分组标题整行扫光，已结束的行不动。回合顶部的状态行不扫光，它本身的跳秒就是运行中的表示。
- **外部写入不伪造流式**：文件监听只能拿到写完的行，外部会话的思考块始终按已结束摘要显示，没有秒表、不按 token 推进、不加扫光；只有过程组标题在外部模型回复阶段显示「模型回复中」时扫光，思考块与工具行仍不扫。两侧实际观感不同是数据能力差异，不是样式差异。
- **增量合批**：`block_delta` 在客户端按 32ms 窗口合并成一次状态更新再渲染，其他事件到达前先冲刷队列，保证顺序；文本与思考的逐 token 广播不再逐条重渲染会话。键盘最近 800ms 内有输入时窗口放宽到 250ms，把主线程让给按键；发送时立即结束这个窗口。
- **流式 Markdown**：逐 token 只在窗口内按文本长度节流（约 100–400ms）渲染；长文本在顶层块边界切段，已完成的段按 `memo` 复用，只重新解析还在增长的尾段。引用定义与 HTML 块是整篇语义，遇到时整篇一次解析。
- **输入框本地文本**：输入中的正文留在编辑器内，逐键只写 ref 与防抖后的草稿（400ms），不提升到页面状态；外部填充（切换会话、被拒绝的发送、提示词动作）用请求计数显式下发，避免页面渲染出的旧值覆盖新按键。
- 导出文档复用同一摘要与工具行规则，展开体同样渲染 Markdown。

**压缩分隔条按时间线归位。** CLI 先写 `compact_boundary`，再写摘要和读者发的 `/compact` 行，而指令行的时间戳反而更早；手动压缩的分隔条因此不在 boundary 那行入转录，而是等随后那条 `/compact` 气泡，排在气泡之后、挂在气泡所在的回合。自动压缩发生在回合内部，boundary 行本身就在上下文被重写的位置，直接入转录。分隔条不延长上方回合的时长。手机宽度放不下三段统计，只显示「上下文已压缩」，摘要仍可点开。

## 5. 客户端契约

- **skip 分类与有界回退**：`session_tail_skip` 带可选 `scope`（`capability` / `transient` / `session`）与 `retryAfterMs`；服务端按 skip 原因分类并在 ack 跳过条目同步带出。`capability` 保留已确认窗口并转本代 HTTP 路径，不反复请求 watch；`transient`（`hidden`/`budget`/`timeout`）保留确认，按 `retryAfterMs` 有限重试（每代每会话最多两次），失败才进入可读状态与一条数据提示；`session`（`oversized`/`incomplete`/`uncertified`/`parse-failed`）作废当前确认，活动可见会话立即走有界 HTTP 刷新，非活动会话只更新状态平面。skip 去重按 `(reason, detail, contentOrder, metaVersion)`（缺版本时用会话 id + 原因指纹），不依赖每次新分配的 `stateOrder`；收到新有效 tail/current 或内容版本推进时清除记录与回退计数。旧服务端无 `scope` 时按 reason 映射。客户端仅在 `hello` 协商 `session_bounded_detail` 后对 tail-first 请求携带 `bounded=1`，且每会话同一时刻只有一个在途有界回落。
- **有界详情契约**：`bounded=1` 对正常 tail、超限投影、`current`、`hidden`、暂忙/暂态（503）与会话级不可用（422）返回确定形状，不静默回落旧通用分页。成功投影保留最新回合并按 `TAIL_SINGLE_ROW_MAX_BYTES`（512 KiB）对超大单项中间截断，给出 `truncated/originalBytes/previewBytes`、`bounded.truncatedItems`、`partialTurn`、`hasMoreBefore/before` 与内容/状态版本；整帧仍受 768 KiB 限制。旧服务端缺少 `bounded` 标记的 200 详情不得覆盖或确认已确认窗口（最多重试一次后提示一次并记 `session_bounded_unverified`）。截断项提供「加载完整内容」，经 `GET /api/sessions/:id/items/:itemId?slice=` 按 ≤768 KiB 切片取回并校验 id 后原位替换；不可用或切片失败只提示该项，不替换整窗。
- **独立状态平面**：`session_state_watch { ids, known?, max? }` 仅由协商 `session_state_watch` 的客户端发送；服务端按顺序最多订阅 `SESSION_STATE_WATCH_MAX = 60` 个会话并回 `session_state_watch_ack { subscribed, truncated }`，客户端对 `truncated` 的可见会话以列表 HTTP 摘要兜底并记一次 `state_watch_truncated`。状态帧复用 `session_tail_state` 的可选字段（`metaVersion/contentOrder` 可省略，另带 `turnState/stateGap/stateStale/runtimeState`），由动态快照、run manager、用时记录与任务清册独立组装，不依赖内容 tail 投影或 `ReadModelTailView`；内容跳过、解析失败或投影缺失时状态仍能送达。`stateOrder` 是全局 HLC，客户端按 `compareOrder` 后到优先，不用 `ms/seq` 跳跃推断缺口；只有服务端显式 `stateGap: true` 才触发一次 `GET /api/sessions/:id/state?since=` 补拉，快照成功应用后清除 gap。状态帧/快照/列表行均带各自捕获的 `stateOrder`；列表 `stateOrder` 只在与本地 observation 比较更晚时覆盖，列表缓存按新字段版本重拉。状态更新不清除内容确认窗口，内容确认也不替代状态。
- **digest 用时口径**：完成态显示服务端 `turnState.workedMs`（实际工作用时，后台等待不计入）；运行态 `working` 时仅页面可见用 `workedMs + (now - updatedAt)` 本地插值，`waiting` 冻结 `workedMs`，结束后以服务端 `workedMs` 收口；隐藏或后台不靠本地钟外推。
- detail 增量用 `after` 游标；切分支后游标属于旧链，必须返回 `reset: true`；压缩不需要 reset（显示链保留所有纪元）。游标之前被原地改写的行随 `updatedItems` 重发，客户端按 id 替换。
- **信号与窗口不变量**：`sessions_changed.ids` 非空当且仅当对应会话 transcript 实际内容变化；列表、运行态、标题覆盖、registry 心跳、配置与可见性变化广播 `ids: []`，客户端只刷新列表，不请求 active 内容。tail 确认键为 `(epoch, connGen, metaVersion, contentOrder)`：同 `connGen` 长连接内服务端内容推进或会话级 skip 会使旧确认失效，切回会话时缓存仍可立即绘制但按未确认校验，旧在途结果不得应用。`session_tail_skip` 是能力/模式信号：会话在当前连接上回退到 HTTP 详情路径，该会话随后的 HTTP 详情/增量内容即视为已确认（放行自动已读与向上翻页），直到重连、`connGen`/epoch 变更或收到新的 tail 确认；有已确认窗口时只清确认/wait 并保留窗口、滚轮与已加载页，不发请求；缓存绘制但尚未确认的窗口用 `refreshDetail` 增量确认；无窗口冷打开或确认超时才走 `triggerTailFallback`，有窗口用 `refreshDetail` 增量，窗口缺失、无游标或 delta `reset` 才 `reloadDetail`。tail/delta 只追加或合并；较旧 `contentOrder`（或同序不同 `metaVersion`）的 tail 记录不得回退或覆盖较新窗口，合并时保留较新窗口；可锚定 `before` 命中时即使带 `historyTruncated`/`metadataPartial` 也保留旧前缀，仅 `reset`、已证实分支切换或删除历史才替换；同分支 tail 的锚点暂时不在已加载窗口时保留旧窗口，自动从当前最后 server 行用 `after` delta 补齐后重新合并（可重入且按新记录再合并），不整窗替换也不要求手动刷新；补齐请求失败保留旧窗口走非阻塞重试，重试继续补齐；补齐后仍无法锚定/验证同分支或证实 `reset`/分支切换/历史删除时才整窗替换。允许整窗替换的只有冷开/无窗口/切会话、用户显式重载、`loadFull`、`around`/大纲/查找跳转、`reset`/分支切换、证实的历史删除与补齐仍失败的同分支 tail。
- **页面可见性与补读**：隐藏页面保留 socket 与本地状态，不发起列表、详情（含 `reloadDetail`/`refreshDetail`/`loadFull`）、大纲或子代理读取；隐藏期间到达或在途落地的列表/详情响应直接丢弃，隐藏页面收到的高频广播（`sessions_changed`、`session_activity`、`subagents_changed`、tail 帧等）不触发读取或内容更新。审批/问题/权限、attention、`turn_end`、运行结束与删除等状态仍即时应用；隐藏期间的 `turn_end` 按会话合并登记有界队列，回到可见后的统一 catch-up 只做一次列表刷新（ETag/revision）并按需补做详情、大纲、子代理与重连 hello 的延迟工作，同时重确认 tail / `run_snapshot`；当前会话的子代理列表每次 catch-up 都重拉一次，隐藏期结束的当前会话回合即使回可见时不在聊天视图也完成详情/大纲刷新并释放已结束 run。已加载窗口、游标、滚动锚点与大纲 tick 保留，不整窗替换历史。切回可见的补读由 `visibilitychange`、bfcache 的 `pageshow` 与桌面壳恢复 `hermit:resume` 共用同一合并入口。
- **失焦订阅**：协商 `view_subscription` 的客户端在可见失焦时仍上报当前 `sessionId` 并带 `focused:false`，保持实时内容订阅，但服务端不把它算作 viewer/coverage：未读仍产生且不会被收到的 tail 取消；恢复聚焦后上报 `focused:true` 再按已读/覆盖规则处理。未协商该能力（旧服务端）时客户端保持旧上报：失焦不上报 `sessionId`、不发送 `focused`，隐藏期间的客户端拉取门控仍由本页执行。
- **tail 合入与本地缓存**：切回会话时 tail 帧按「同会话已物化窗口 > 内存 remembered 窗口 > 空」选 base；合并后的历史窗口写入内存与 history 分块缓存，不写 tail 段缓存，`hasMoreBefore && !before` 不写缓存。每会话的已加载区间、游标与阅读锚点先存内存 LRU（当前会话受保护），再写 IndexedDB 小型有界 `session-views` 表（`DB_VERSION=9`，保留 history schema 7 与 tail schema 8，升级不清旧数据）；切回依次走内存、IDB 完整缓存（含旧页）与服务端校验/尾合并，缓存淘汰后按保存锚点经目标加载恢复，缩到不足一屏不自动贴底。
- **单一版本与游标**：每个会话只有一套 `contentOrder`/`metaVersion` 与 `before`/`after` 游标（含客户端局部前向边界），detail/tail/delta、文档合并与后续订阅/resync 共用；订阅/resync 只更新动态状态与尾部，不清空或替换已加载历史。
- 分页按对话行计数；字节预算裁剪后至少保留一条可见项，短页由客户端自动补页，`branches[]` 进 `packages/protocol` 的 `SessionSummary`/`SessionDetail`，通过 `TranscriptSource.getSession()` 暴露。更早加载按位置驱动、无固定页数预算：靠近顶部一次一页，prepend 保持锚点与 scrollHeight，离开顶部阈值自然停，保留单页字节/行、单飞、切会话/回底/读者接管取消、失败停可重试与空页/无进展保护；顶部轻量显示加载中、失败重试与已到开头。`WINDOW_ROWS=2000` 是物化窗口硬上限：跟随尾部裁最老端；离开尾部向上翻到满窗时窗口向更早方向滑动，只裁掉距读者至少一屏的最新端行并保持锚点/scrollTop，记录客户端局部前向边界，向下回到边界时用现有 `sessionPage({around})` append 恢复（必要时对称裁最老端），总行数始终 ≤ `WINDOW_ROWS`。
- **全会话大纲与窗口分离**：`GET /api/sessions/:id/outline` 返回活动分支可见用户消息的只读分页投影（版本摘要只含用户条目，不含 `contentOrder`；每页 ≤64 KiB、`cursor`/`reset`/`If-None-Match` 304），不进 tail 帧、广播或持久化。客户端大纲 store 按会话缓存并自动补齐至 4000 条，`total` 超出时由导航顶部控件显式加载更早条目且不丢已加载 tick；合并视图叠加已加载窗口与 live 本地用户行按 `itemId` 去重，窗口替换/裁剪不改变大纲 tick 集合。窗口外跳转在窗口上方走 `loadToTarget` 有界分页，下方或预算不足走 `around` 整窗替换（`reset` 重取大纲并提示目标不存在），失败保留窗口可重试，取消与目录规则按 §4.4。
- 写客户端缓存前剥离活状态（`stripLiveState`），新增字段时 +1 `SCHEMA`/`DB_VERSION`。`DB_VERSION=9` 的 `session-views` 表存阅读锚点（`id`/`anchorId`/`anchorOffset`/可选内层锚点/时间戳，上限 200 条，按最近使用淘汰）；升级保留 history schema 7 与 tail schema 8 数据；IndexedDB 不可用或配额失败时降级为无持久锚点，不阻塞打开与滚动。

### 5.1 编辑重发

编辑一条用户消息并提交，是在同一文件里从该行的 `parentUuid` 起写一条**兄弟分支**，不是新会话。界面只显示新分支，旧分支的行不能出现在编辑点之后。

- **服务端闸门**：编辑 run 的 `turn_end` 不释放会话。CLI 退出并写下 `last-prompt` 后，服务端重新读转录，确认新 turn uuid 出现在当前视图里才放行；确认前 `start` / `interject(now)` 返回 `edit_confirming`，队列不派发。确认失败时先收掉进程，再回读一次；分支确实没落地才广播 `error {code:'edit_confirm_failed', rejected:true}` 与 `run_removed`，并删除该 run（重连快照也不再回传）。已 abort 的编辑也走同一确认，成功时只保留新提示、不标未读。
- **协议**：`run` 带 `editFrom`；`run_status`、`RunSnapshot` 带 `editFrom`，快照用 `seedItems` 保留开头那条 user item（事件日志会淘汰它）。客户端在 run 存活期间从 `editFrom` 处裁剪详情，只合并这个锚点及其之后的 run items，同文本提示按 id 而不是内容去重。
- **分支切换的增量**：`after` 游标可能在新旧分支上都存在（无 uuid 的内部行按位置编号），此时 delta 不会 `reset`。摘要带 `lastTurnId`；客户端合并前确认窗口已知的最后一条 turn 仍在 `delta.turns` 里，不在就丢弃缓存并整页重载。普通追加新 turn 仍走增量。缓存副本没有 `lastTurnId` 时退化为窗口最后一条 user item，覆盖升级后的旧缓存与冷启动。
- **窗口不含编辑行**：`run_status`/快照同时带 `editFromAt`（被编辑行的 timestamp）。窗口里找不到 `editFrom` 时按时间裁剪：编辑点之后写入的旧分支行全部隐藏，编辑点之前的窗口原样保留。


## 6. 测试与验收

- **CLI 对照夹具**：把 `~/.claude` 复制到临时目录，设 `CLAUDE_CONFIG_DIR`，用 pty 跑 `claude --resume <id>`，只捕获首屏后退出。比较 Hermit 选中的链与 CLI 首屏。D1 的差异按「Hermit 比 CLI 多且正确」断言，不要求逐字节相等。
- **视图夹具**：用本机真实会话覆盖普通链、压缩、rewind 与重命名会话；具体会话 id 由本地测试环境维护，不写进文档。
- **属性测试**：选中的链必然终止于一个叶子；链上除 compaction seam 外每条父链完整；向选中分支追加行只延长、不切换。
- **注册表 fixture**：两行（busy+idle）→ held；半行 + 活 pid → held；死 pid → 忽略。
- **计划**：重放 `done:[1,2,3,4]`，四项最终都是 `completed`；重放跨 turn 增量，计划必须延续。
- **缓存接缝**：切分支（不改文件）后返回新链且不命中旧 `detailCache`；追加含 compaction boundary 的行必须回退全量；`n_o` 后行号与全量重建一致。
