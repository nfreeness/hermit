# 会话可见性由 Hermit 的起点记录兜底

Status: accepted (2026-12-14)
这不是现状依据；当前行为见 [ARCHITECTURE.md](../ARCHITECTURE.md#4-请求与事件) 与 [CLI-PARITY.md](../CLI-PARITY.md#1-会话与上下文)。

## 问题

侧栏、详情与续聊都只认 runtime 的 transcript。Claude Code 在 init 就报出 session id，
但 jsonl 到 prompt 送达才写；一段以技能或 subagent 开头的回合可能在主 transcript 里只留下
`queue-operation`、`tools-used` 这类控制行，读模型按「没有实质内容」把它过滤掉。结果是
会话已经在跑、窗口也已经切过去，读模型和 `GET /sessions` 却不返回这一行，没有这个 id 的
窗口也就没有入口去打开或续聊。Codex 的 rollout 通常很快就有用户行，但「列表依赖 transcript
落地」这个前提对两个 runtime 都一样，以后接入的 runtime 也会遇到。

Hermit 自己的数据（`~/.hermit-ai`）里没有「这个 id 是 Hermit 的 run 创建的」这条事实，
所以除了 transcript 没有第二个可查的来源。

## 决定

**run 被运行时命名 session id 时，Hermit 在自己的 `state.json` 记一条会话起点，读取路径在
transcript 没有内容时认这条记录。**

- 记录在 `adoptSession` 时写入：`origin: 'run'`、后端、启动目录、首个提示词（清洗后的单行
  标题，不存原文）、run 的开始时间。草稿第一次拿到 id 时写；`/clear` 或 conversation reset
  换到新 id 时也写，并清掉旧 id 的起点字段。
- `GET /sessions` 合并记录：同 id 且已被读模型列出时以 transcript 为准，其余按项目分组过滤；
  `GET /sessions/:id` 与置顶/未读等操作响应和列表用同一判定——transcript 未被读模型列出时
  返回起点摘要、空条目与空回合，避免切到空标题。
- `run` / `interject` / `side_question` 与 subagent、任务、目标读回共用的 `sessionKnown`
  把记录当作已知会话；目录解析顺序是 transcript → 活动 run → 记录。
- 续聊前确认 runtime 确实有 transcript/thread：没有运行时会话的残留记录如果所属 harness
  支持预置 session id，就用同一个 id 重新开始新会话（替换旧标题/时间）；否则清掉起点字段并
  拒绝发送，不再把不存在的 id 交给 resume。
- 删除前以磁盘上的 transcript 文件（不只是能否解析）判断 record-only：有文件走运行时原生
  删除，没有文件才只清 Hermit 的记录与提示词绑定；force 停止后重新判断。
- 读模型对「实质内容」的过滤不变。transcript 一旦进入列表，照常按原规则出现；记录只在
  这段空窗里兜底。标题与现有 transcript 标题共用同一个清洗函数（按 code point 截断），
  原生目标的首条消息取目标条件作种子。
- 不新增第二个 session id，不改写 transcript，不改变各 runtime 的 resume 语义。

## 考虑过的方案

- **放宽读模型的 substantive 过滤**：会让所有只有控制行的历史 transcript 进入侧栏，
  包括用户从没见过的命令残留；而且分不清「Hermit 正在跑的新会话」与「外部 CLI 留下的空壳」。
  否决。
- **客户端在 draft 阶段自己造一行**：能解决「发送窗口」的显示，但关窗、换窗口、重启 server
  后客户端没有这份状态；续聊仍会被 hub 拒绝。否决。
- **由宿主拥有完整的会话生命周期、操作日志与租约，统一多 runtime 的会话归属**：
  这套模型能跨客户端与跨 runtime 统一会话身份，但 Hermit 的 session id 必须与 runtime 的 id
  一致才能 resume，transcript 仍是会话内容的唯一事实源；引入一套宿主会话生命周期与句柄链，
  成本远大于这个空窗。否决。
- **在客户端预生成 session id（Claude SDK 的 `options.sessionId`）**：Claude 可行，
  Codex 的 thread id 由 `thread/start` 生成，不能由客户端指定；这不是可移植的 harness 契约。
  否决。
- **由 harness 在更早的时机暴露 id**：这是正确的长期方向（harness 拿到 id 就越早调用
  `onSession` 越好），但需要一个统一的 harness 契约改动；当前方案不排斥它，记录只是兜底。

## 代价

- 记录与 transcript 是两份事实。用户在 Hermit 之外删除 transcript 后，记录仍会让会话在
  侧栏出现（空详情）；Hermit 内的删除会同时清掉记录。
- 只有 transcript 落地前，重命名/分叉仍依赖原生文件，会返回原有错误；删除已单独处理。
- 被放弃的 run 会留下记录，直到用户删除会话；记录很小，且列表里与普通空会话无异。
- `/clear` 产生的新会话没有标题种子（触发它的是一条控制命令），在 transcript 落地前显示
  客户端的「未命名会话」。

## 验证

- `server/src/agent/session-records.test.ts`：记录摘要、同 id 去重、项目过滤、标题截断。
- `server/src/state/app-state.test.ts`：起点写入、首次时间/标题保留、删除清理。
- `server/src/agent/run-manager.test.ts`：草稿 adopt 与 `/clear` 换 id 都触发回调且携带首个提示词。
- `server/src/http/session-origin.test.ts`：列表合并、合成详情、`sessionKnown` 路由、记录删除。
- `server/src/ws/hub.test.ts`：记录存在时 run/interject 用记录目录，不再报 `session_missing`。
- 真实流程按 [VERIFY.md](../VERIFY.md) 起隔离实例，验证技能型会话在侧栏出现、重启仍在、
  可续聊，transcript 落地后标题替换且不重复。
