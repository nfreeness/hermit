# 会话绑定单一运行时，新增运行时只实现注册表契约

Status: accepted (2026-11-28)；部分内容已被 [2026-11-30-session-runtime-binding.md](2026-11-30-session-runtime-binding.md) 校正。
当前行为见 [ARCHITECTURE.md](../ARCHITECTURE.md) §5–§6。

## 问题

Hermit 原本只有一个运行时（Claude Code）：会话真相是 `~/.claude/projects` 的 jsonl，
一轮执行就是起一个 CLI 进程，事件翻成 `ServerMsg`。接入第二个运行时后，三件事不再唯一：

1. 会话身份：每个运行时有自己的 id 空间和 transcript 格式，正文同一份文件里没有对方的行。
2. 执行语义：权限模型、resume、中断、审批请求的协议各不相同，没有共同的「会话内切换」原语。
3. 读取：侧边栏、搜索、未读、费用都建立在「一个会话 = 一份 transcript」之上。

## 决定

**一个会话从创建起绑定一个运行时，终生不变。**「换运行时」是新建会话，不是改绑。

服务端只认两个契约，其余全部与运行时无关：

- `StartRun`（[server/src/agent/harness.ts](../../server/src/agent/harness.ts)）：一轮 = 一个进程，
  把事件翻成 `ServerMsg`，进程退出即回合结束。运行管理器只通过它驱动任意后端。
- `TranscriptSource` + 扫描（[server/src/agent/registry.ts](../../server/src/agent/registry.ts)）：
  读侧只暴露会话列表、详情、项目、目标与权限模式；文件枚举与索引解析由后端自己实现。

注册表是唯一的接入点：`registerHarness({backend, startRun, transcript, scan, hasSession, transcriptFile})`。
WebSocket、HTTP、读模型、运行管理器都不 import 任何后端模块。

会话的后端落在 `~/.hermit-ai/state.json` 的 `sessions[].backend`，在会话第一次拿到 id 时写入；
外部会话（终端里直接跑的）由读模型按 id 探测哪个后端有这份 transcript 决定。两处都没有时按
Claude Code 处理——那是本功能之前唯一存在过的运行时。

## 考虑过的方案

- **会话内切换运行时**：需要 Hermit 自己拥有消息库（每条消息记归属、边界行、待注入交接、
  切换事务与并发防护），否则无法在两个 transcript 之间确定「上下文从哪来」。Hermit 的会话真相
  是各运行时自己写的文件，这条路等于先迁移真相，是另一个工程。已否决。
- **旁挂一个统一执行层（sidecar）**：多一层进程与协议，且读取仍需自己解析各家的日志；
  只在执行层统一，收益小于复杂度。已否决。
- **把两个运行时塞进同一份 id 空间**：两边都是 UUID，碰撞几率可忽略但不是零；
  用「已记录的后端优先、否则探测」的规则解决，不需要额外命名空间。

## 代价

- 换运行时必须新建会话。上下文靠用户自己带（或后续做一个可见、可编辑的「带上这段结论新建」），
  不做隐式摘要注入。
- 每个运行时都要各自实现读侧：格式解析、摘要字段、turn 折叠、搜索单元。这是主要工作量，不是驱动。
- 各运行时的能力差异（计划审批、分叉、slash 命令、子代理、后台任务清册等）要在 UI 上按后端收窄，
  不能假装都支持。改名与删除走各自运行时的原生操作，不做跨后端的文件改写。
- 费用：两个运行时的 token 事件进同一份账本，按 `source` 区分；会话详情里的 `costUsd` 对 Codex 仍为空，费用页按价表估算，查不到价的模型只计 token、标为未定价，不把未知当 0。订阅额度（5 小时窗口、周额度）只是配额，不折成美元。

## 验证

- 读侧：同一份投影里同时出现两个运行时的会话，项目列表按目录合并、不重复。
- 执行侧：新建会话选后端，跑一轮真实回合；未读、中断与权限请求按该运行时的语义工作。
- 回归：只有 Claude Code 注册时，全部既有测试与行为不变（读模型、未读、外部回合追踪）。

## 后续校正（2026-11-30）

本文保留当时的判断，以下部分已过时，以新记录与当前实现为准：

- 「服务端只认两个契约」与「注册表是唯一接入点」中的字段清单：实际 `Harness` 还包含
  可选的 `subagents`、`available`、`warmCapabilities`、`permissionModes`；扩展是另一张
  `ExtensionProvider` 注册表，不放进 `registerHarness`。
- 能力位被收窄为「有入口开关的能力」：读侧形状、能力列表与按事件渲染的卡片不再声明
  能力位，每项能力位在 `server/src/agent/feature-contract.ts` 登记消费点与实现入口。
- 「会话内换运行时」的最终取舍、参考实现依据与交接方式见
  [2026-11-30-session-runtime-binding.md](2026-11-30-session-runtime-binding.md)。
