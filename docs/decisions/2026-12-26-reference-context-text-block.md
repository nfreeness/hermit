# 会话引用注入改为独立文本块

Status: accepted (2026-12-26)
这不是现状依据；当前行为见 [ARCHITECTURE.md §5](../ARCHITECTURE.md#5-运行模型)、[OPERATIONS.md](../OPERATIONS.md#日志) 与 [CLI-PARITY.md](../CLI-PARITY.md)。

## 问题

[最初的会话引用决定](2026-11-28-composer-session-references.md)让 Claude Code 通过 `UserPromptSubmit` hook 把被引用会话快照作为 `additionalContext` 注入。实际运行暴露出三个问题：

- hook 自身有 30 秒超时，引用读取慢或卡住时会拖住整个回合，而业务希望给快照读取一个更短、可取消的预算。
- hook 注入的快照也会进入 transcript attachment，读侧需要猜哪些 attachment 是 Hermit 自己写的；同时 Codex 没有 hook，两个运行时行为分叉。
- 读侧依赖 `## Referenced sessions` 标题或字符串匹配会误伤用户自己写的 Markdown，也可能扫进 `tool_result` 内部文本。Claude 还可能基于含快照的首条 prompt 生成 `ai-title`，把后台上下文变成会话标题。

用户文本不应被改写，快照也不应该泄漏到气泡、标题、预览或搜索里；读侧需要一个跨 harness 的固定信封和明确的过滤边界。

## 决定

- 所有 harness 都在发送前把引用快照作为**独立的顶层用户文本块**紧跟在用户原文之后、图片块之前发送，不改写用户原文；Claude 删除 `UserPromptSubmit` hook 的注册与 `hooks` 选项，Codex 以同样形状的 `text` 输入项发送。
- 信封的唯一事实源在 `@hermit/protocol/session-reference`：固定 preamble + `<referenced-sessions>` + JSON + `</referenced-sessions>`，`renderSessionReferenceContext` 负责渲染。`isSessionReferenceContext` 只在整个文本就是一个完整信封时成立；`stripSessionReferenceContext` 删除完整信封并吸收相邻分隔换行，不误伤单独的用户标题；`stripSessionReferenceContent` 只处理顶层字符串或顶层 `text` 块，空文本块丢弃，`tool_result`、图片等其它块原样保留。
- 读侧统一用该过滤：Claude 解析用户行、`queued_command.prompt`、graph 预览、`forkRowText`、`isPromptRow` 与搜索单元；Codex 解析 `userContentOf` 的字符串和每个 text part，标题与预览跟随。graph 预览只过滤顶层文本，`tool_result` 的可见内容保持原样，不扫描其内部。旧的 `hook_additional_context` attachment 加入内部跳过集合，不追溯改写既有会话；`PARSER_VERSION['codex']` 从 3 升到 4 触发已存 Codex 摘要、标题、搜索单元与尾缓存重建，Claude 解析输出不变不升版本。
- `referenceContext` 的结果是 `{ text, summary: { mentions, bytes, truncated, unavailable } }`，只有没有规范引用时返回 null。读取默认 3 秒超时，可取消只适用于有池的异步路径；没有 `pool` 时保留同步回退，不可被定时器中断。读取池不可用或 worker 失败按单条 `missing` 降级继续组装并照常发送；拿不到 transcript 文件的 run-origin 会话继续使用 origin 空对话快照。
- 两个 runner 各持有一个运行级单向 terminal `AbortController`，终态路径同步 abort；Claude 的普通 `interrupt()` 活动回合分支不终止 run，只推进本回合世代并取消该代等待中的读取与待发消息。停止/本回合取消优先于超时；超时仍发送无快照的用户原文并记 `failed`；取消不写 InputQueue、不发 `turn/start`/`turn/steer`，steer 返回 null，由 `RunManager` 既有队列回退保留消息。`attached`/`failed` 日志只带固定统计或原因与耗时，不记正文、快照或原始错误文本，无引用不写日志。
- 标题规则：`custom-title` 始终最优先；运行时 `ai-title` 只在首条完整引用信封之前被采信，首条之前已见过信封时忽略首条及后续重复 `ai-title`，回退到过滤后的首条用户文本摘要；首条无引用、后续消息才带引用时保留已接受的 `ai-title`。

## 考虑过的方案

- **继续用 `UserPromptSubmit` hook**：保持 Claude 原生注入位置，但受 hook 30 秒超时约束、快照会进入 transcript attachment，且与 Codex 通道分叉，读侧仍要按 attachment 类型猜来源。
- **把快照直接拼进用户原文**：发送形状最简单，但会改写用户原文，气泡与编辑重发需要还原字符串，转录里的用户文本也不再是用户看到的内容。
- **协议新增独立快照字段**：客户端或线协议能表达结构化上下文，但需要改运行队列表、队列持久化与运行时适配；快照本就是发送时服务端拼出的只读上下文，放进用户文本块已足够。
- **把定时器和取消也加进无池同步路径**：需要把主线程同步读取改成异步，改变既有同步回退契约和交互边界；本次把它明确为已知限制，生产接线始终走池。

## 代价

- 旧的 hook 会话保持原样，不追溯删除历史 attachment 或重写既有标题；只有之后的新消息走文本块。
- Claude 普通 Stop 只取消当时等待中的快照与消息（当前世代），已经进入 InputQueue 或已开始执行的回合仍走原有 `interrupt` 流程；之后同一 run 的新消息从新世代继续。Stop 后立即发出的只有引用（或图片）需要异步组装的 steer，若在被切回合 `result` 到达前还没写入，run 会按无剩余回合关闭，该 steer 返回 null，消息由 `RunManager` 既有队列回退保留并由新 run 发送（不丢消息；取消的在途消息不挂已读快照，不泄漏，消息入队后由新 run 按正常流程重新准备快照），不保证留在同一 run。
- 首条 prompt 已带完整引用信封的会话，在用户显式 `custom-title` 改名之前不会采信运行时自动生成的 `ai-title`，标题回退到过滤后的首条用户文本。
- 用户如果手动粘贴一整段完整信封，读侧会把它当成引用快照过滤；只有字面 `## Referenced sessions` 标题不受影响。
- 无池同步回退（仅测试/自定义接线）仍会阻塞主线程且不能被 3 秒定时器中断；禁用池的异步接线会把有文件会话降级成全 `missing` 条目信封，不会抛错。
- `RunManager` 的 `sendQueuedNow` 在 steer 被取消时沿用既有回退：条目放回队列并返回 `run_not_active`（文案仍是「当前运行已结束，请重新发送」），本次不改这个已知文案债。

## 验证

- 协议与组装：`server/src/agent/reference-context.test.ts`、`server/src/agent/session-reference.test.ts` 覆盖完整信封识别、字符串/数组过滤、用户标题不误伤、`tool_result` 不被扫描、summary、signal、部分 missing 降级、超时/错误与停止优先。
- 运行接线与日志：`server/src/agent/claude-runner.reference.test.ts`、`server/src/codex/driver/runner.reference.test.ts`、`server/src/codex/driver/runner.goal-loop.test.ts`、`server/src/agent/run-callbacks-spy.test.ts` 与 `server/src/agent/run-manager.test.ts` 覆盖无引用不调用、首条/steer 阻塞、超时原文发送、停止/中断/终态取消、steer 串行、队列回退、禁用池与日志字段。
- 读侧与标题：`server/src/claude/reference-filter.test.ts`、`server/src/codex/rollout/rollout.test.ts`、`server/src/read-model/version.test.ts` 覆盖 Claude/Codex 气泡、预览、搜索、队列预览、旧 hook attachment、`ai-title` 与增量解析。
- 真实模型回合按 [VERIFY.md](../VERIFY.md) 单独列出预算并留证据。
