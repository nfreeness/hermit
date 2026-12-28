# 变更审查

这份文档只列风险和检查落点，具体契约在链接文档里。审查的目标是找出会在真实使用中造成错误、数据损坏或安全边界破坏的问题，不是把代码改成同一种写法。

## 1. 严重级

只报 P0 和 P1。P2 不写进审查结论，避免风格意见淹没真问题。

| 级别 | 定义 | 典型例子 |
| --- | --- | --- |
| **P0** | 合并前必须修；会造成数据丢失、越权、跨会话污染或不可恢复的状态损坏 | 写 `~/.claude/projects` 的非原生操作；鉴权绕过；把视图状态广播给其他窗口；跨会话串写 run；删除/覆盖用户会话；密钥进日志或提交 |
| **P1** | 本次改动必须修；会在常见路径上产生错误结果或明显回归 | resume/分支解析错误；权限询问可被绕过；同一会话并发 run；重启后状态丢失；移动端桥契约断裂；用户可见文案漏翻；错误码缺失导致英文界面显示中文；破坏 [EXPERIENCE.md](EXPERIENCE.md) 的核心体验不变量 |
| **P2** | 风格、命名、微优化、测试组织；默认不报 | 变量名、注释措辞、可读性重构、性能微调 |

判断口径：能指出具体输入或状态，并说明用户会看到什么错误结果，才算 P0/P1。只有“可能”“感觉”“更优雅”的，不报。本次 diff 之外的既有缺陷标为「既有」，不阻塞合并；本次改动会放大它时按 P1 处理。

审查范围以本次任务的范围与验收为准：只拦当前范围内会产生错误结果、数据损坏、回归或安全边界破坏的问题；不影响当前验收的边角、未来扩展建议按 P2 省略。本次范围内的真实阻塞项必须修复；修复后复审只核对原阻塞项和修复引入的回归，不从零重审。

独立审查只在 [`DEVELOPMENT.md`](DEVELOPMENT.md#合并与验证分档) 的高风险档触发：方案审查每份方案最多 1 轮；代码审查一次，阻塞项修复后只复审原阻塞项与修复引入的回归，不要另开一轮从零重审。快车道与标准档由实现会话自审、受影响测试和托管 CI 把关，不默认另开独立顶层会话。

方案审查（实现前的独立审查）只判范围和目标是否成立、接口与状态边界是否清楚、验收是否可验证、是否踩既有约束。只有上述四类算阻塞；不要求在文字里推演实现级边角（解析分支、别名映射、异常裁剪、逐行算法、超限兜底一类），这些留给实现期先失败的测试和代码审查锁定。非阻塞项写成实现期必须覆盖的测试项，不重写方案；有阻塞项时由主控拆小或收窄范围。方案按可独立交付、可独立验证的切片拆开，每片各自审查，不把协议级大改动捆成一份方案。

代码审查中同一处修复连续两轮都出现新的 P1 时，说明修法本身有问题：停止在失败版本上继续叠补丁。回退前先写清这两轮 P1 的根因（具体输入与没收住的语义或状态边界），把暴露的输入补成先失败的回归测试；代码回到最后一次通过验证的稳定提交重新设计并重做（未合并的历史可重写，按问题拆分提交，每个修复带针对性回归测试）。重做必须改设计或收窄范围，不照抄被回退的做法，并检查相邻路径是否有同样模式；只复审重做后的差异。不要把「是否继续修已确认的 P1」交给用户决定；只有产品语义取舍、不可逆操作或范围变更才找用户。

## 2. 按改动面

先按 diff 的文件路径过滤出命中的小节，通常只有 3–10 条；没命中的不逐条查。

### 协议与共享类型

触发：`packages/protocol/**`，或 server/web 中新增、修改 `SessionSummary`、`SessionDetail`、事件类型的 diff。

- 协议类型只在 `packages/protocol` 定义；server 与 web 不各写一份。
- 新增字段要同时检查：全量响应、增量响应、重连快照、客户端缓存版本（`SCHEMA` / `DB_VERSION`）。
- 事件顺序和去重键是否仍然成立；快照与增量是否可能互相覆盖。
- 旧客户端/旧缓存遇到新字段是否安全降级。
- 现有契约见 [ARCHITECTURE.md](ARCHITECTURE.md#4-请求与事件)。

### 服务端执行与会话

触发：`server/src/agent/**`、`server/src/process/**`、`server/src/terminal/**`、`server/src/ws/**`、`server/src/http/**`。

- 同一会话只能有一个 run；队列、插话、编辑重发、fork 都不能绕过这个约束。
- `prompt` 是流式输入；中断只停当前回合，后台任务按声明保留或终止。
- `result` 是唯一正常结束信号；`turn_end` 必须先落任务终态再广播。后台任务结束后欠的唤醒回合没到之前 run 不能关（可能正在自动压缩，实测数十秒到数分钟），计时器只能当泄漏兜底，不能当关闭条件。
- 唤醒义务一旦建立就必须有守卫：3 秒短收尾定时器触发时若发现义务已建立（通知在计时期间到达），要升级为 15 分钟泄漏守卫，不能直接返回；清定时器的每条路径都要确认之后还会重新排。`stopped` 不一律算义务：Monitor 到期由 CLI 结算成 `stopped`、但仍会开唤醒回合，要按 `task_notification.tool_use_id` 对应到 `Monitor` 才建立，并用 `stoppedTasks`（面板停止）、`TaskStop` 调用（回执可能晚于结算帧）与 `worker_restart` 排除；中断只切当前回合，不影响之后到期的 Monitor。`killed`（后台命令到时限被 CLI 终止）同样会开唤醒回合，但它只出现在 `task_updated.patch.status`，随后的 `task_notification` 仍是 `stopped`：按 patch 记住 taskId、在 `stopped` 结算时消费，并排除面板停止、模型 `TaskStop` 与 `worker_restart`；普通 `stopped` 与中断结算不唤醒，中断也不排除之后 CLI 自己的终止。Monitor 结算缺 `tool_use_id` 时按 tracker 的任务类型回退。其余 `stopped` 走 3 秒短收尾。`--resume` 之后用 0 轮 `result` 答复保存的通知，那条 `result` 表示义务已清。
- 失败的 `result` 只有 run 已处于暂停（`turnPaused`，即失败的是唤醒回合本身）才视为义务已被错误作答并清掉；回合进行中的失败必须保留义务，CLI 仍欠一个唤醒回合。任何进入暂停分支的失败 `result` 都必须留下错误，在守卫释放、进程消失或短收尾时随 `turn_end` 上报；用户中断不上报。
- `health.activeRuns` 必须包含等待唤醒的 run（桌面退出、应用内更新、安装脚本据此确认，杀掉会丢压缩中的唤醒回合）；`health.drainableRuns` 只给 dev supervisor 的 drain 用。
- 服务端重启、CLI 退出、socket 断开后，状态是否与磁盘记录一致。
- 外部 CLI / Claude Desktop 持有的会话不能被 Hermit 抢写。
- 现有模型见 [ARCHITECTURE.md](ARCHITECTURE.md#5-运行模型)。

### jsonl 与视图解析

触发：`server/src/claude/**`（尤其 `parser.ts`、`view.ts`、`store.ts`），或涉及 `chain`、`history`、分页、增量缓存的协议字段。

- `~/.claude/projects` 默认只读；写入只允许用户主动触发的原生重命名/删除。
- 视图解析以 CLI `--resume` 为对照；`chain`、`history`、分叉点、压缩边界、rewind 的判据不能混用。
- 增量缓存的失效条件是否覆盖 compaction、rewind、兄弟分支、子行先于父行。
- 编辑重发是否确认新分支真的落地，再释放会话。
- 现有规则见 [CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md)。

### 写路径与持久化

触发：`server/src/state/**`、`server/src/config*.ts`、`server/src/read-model/**`。

- 配置文件、状态文件、设备表、提示词 binding 是否原子写并在失败时 fail closed。
- 跨进程读改写是否走锁；锁的持有者死亡后能否回收。
- 损坏文件是否保留原件或生成副本，而不是静默覆盖。
- 删除/回收是否可能误删其他会话或仍在引用的数据。
- 数据位置见 [OPERATIONS.md](OPERATIONS.md#2-数据位置)。

### 远程访问、鉴权与安全

触发：`server/src/http/auth*`、`server/src/remote/**`、`server/src/state/{devices,pairing,public-access}.ts`、`web/src/mobile.ts`。

- 所有 `/api` 是否都要令牌；本机来源与设备钥匙是否按 `isOwnerRequest` 区分。
- Origin / Host / 来源网段 / 公网入口的校验是否同时覆盖 HTTP 与 WebSocket。
- 配对码、设备撤销、令牌轮换的失败路径是否 fail closed，是否写审计。
- 日志、错误、URL 是否可能带出令牌、密钥或用户文件内容。
- 边界见 [SECURITY.md](SECURITY.md) 与 [DEVICE-TOKENS.md](DEVICE-TOKENS.md)。

### 客户端 UI

触发：`web/src/**`（纯文档、纯 token 除外）。

- 是否复用 `components/ui/` 的基础控件；页面有没有重复声明边框、背景、focus。
- 视图状态（当前会话、滚动、面板、终端 tab）是否留在窗口本地；广播里有没有混入视图状态。
- 订阅、定时器、AbortController、WebSocket 是否在卸载/切换会话时清理。
- 首轮 run 把草稿晋升为会话时，全局新会话草稿要清掉；保留草稿的命令（如 `/compact`）最容易漏清，否则文本或图片会在下一个新会话里复活。
- 文案是否走 `t` 宏，zh-CN / en / zh-TW 是否同步；错误是否带稳定 code。
- 浅色/深色、窄窗口、手机壳、iPad 横屏是否都成立。
- 对照 [EXPERIENCE.md](EXPERIENCE.md) 检查阅读窗口 / 滚动 / 折叠、未读提醒、发送与恢复、终端归属和平台基线是否保持。
- 具体规范见 [CSS-ARCHITECTURE.md](CSS-ARCHITECTURE.md) 与 [COPY.md](COPY.md)。

### 平台与原生壳

触发：`desktop/**`、`app/ios/**`、`app/android/**`、`web/src/mobile.ts`。

- 手机布局只按 `MOBILE_QUERY` 分支，原生能力只按 `window.hermitMobile` 检测；不要在 Web 里按 UA 或 iOS/Android 分叉。
- 桥契约改动是否同时改了 `web/src/mobile.ts`、两端原生实现与 [MOBILE-APP.md](MOBILE-APP.md)。
- 原生壳是否只补浏览器做不到的能力，没有复制页面或业务逻辑。

### 验证基础设施

触发：验证基础设施，清单以 `scripts/verification-infra.mjs` 的 `INFRA_PATTERNS` 为准（构建与测试配置、CI、hooks/skills、门禁与检查脚本、`tests/**`、`*.test.*`）。

- 这次 diff 是否删断言、跳过用例、放宽超时、降低 `numRuns`，或改脚本/门禁让检查变绿。
- 为了让检查通过而改检查、不是修代码的，按 P1 处理；提交说明里写清原因和替代验证。
- 新增门禁先从 observe 起步，确认没有误报后再 enforce；检查不能从被它评判的分支读取自己的规则。

### 测试

触发：`tests/**`、`server/src/**/*.test.ts`、`playwright.config.*`。

- 新测试能否指出保护的生产入口、可观察结果和失败输入；不为覆盖率加测试。
- 是否走真实入口，是否只 mock 昂贵或不确定的边界。
- 回归测试是否先复现失败，再修到通过。
- e2e 跳过项是否在报告里说明；绿色不等于全过。
- 标准见 [DEVELOPMENT.md](DEVELOPMENT.md#一个测试是否值得存在)。

### 文档

触发：`docs/**`、仓库根目录与包内的 `*.md`。

- 当前行为是否写进 `docs/`，决定理由是否写进 `docs/decisions/`，过程是否留在 `tmp/`。
- 是否同一次提交更新了受影响的文档和链接。
- 是否写入了会漂移的进度、计数、版本号或已完成计划。

## 3. 汇报格式

- P0 / P1 每条写：文件与行号、具体触发输入或状态、错误结果、证据（测试、命令或复现步骤）。
- 没有实际验证的结论要标明；不要把推断写成已验证。
- 多个问题按严重级排序；同一根因合并成一条，不按文件重复报。
- 不在结论里重复代码已经表达的事实，也不贴大段 diff。
- 修复 P0/P1 后补一条能抓住它的检查；补不上就把触发条件写进本文件的对应小节。

## 4. 最小验证

| 改动面 | 至少跑 |
| --- | --- |
| 纯文档 | 链接检查、`git diff --check` |
| 单包逻辑 | 对应包的 typecheck + 相关单测 |
| server / 协议 / 会话解析 | `pnpm -C server typecheck`、`pnpm test:server`，必要时 `pnpm test:unit` |
| web / CSS | `pnpm -C web exec tsc --noEmit`；改 CSS 再 `pnpm build`；重启 dev 实际操作 |
| 桌面壳 | `pnpm -C desktop typecheck`；涉及窗口/托盘/更新时实际启动 |
| 原生壳 / 桥 | 两端 typecheck 或构建；按 [MOBILE-APP.md](MOBILE-APP.md#8-验证状态) 说明验证到哪一步 |
| 验证基础设施（tests / hooks / CI / scripts） | 相关测试真实运行（不是只看 typecheck）；说明没有放宽断言或门禁 |
| 跨模块 / 高风险 | 按 [DEVELOPMENT.md 合并与验证分档](DEVELOPMENT.md#合并与验证分档) 执行，并由未参与实现的独立顶层会话复审一次 |

命令与完整矩阵见 [AGENTS.md](../AGENTS.md#命令) 与 [DEVELOPMENT.md](DEVELOPMENT.md)。
