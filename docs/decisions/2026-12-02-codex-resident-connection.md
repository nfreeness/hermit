# Codex 会话使用常驻执行连接

Status: accepted (2026-12-02)
当前行为见 [CLI-PARITY.md](../CLI-PARITY.md#4-codex-运行时) 与 [ARCHITECTURE.md](../ARCHITECTURE.md#5-运行模型)。

## 问题

多 harness 第一版把 Codex 的回合当成「一次请求一个 `app-server` 进程」：回合结束即关进程，
清册、设置、扩展每次操作再各起一个。探针证实了三条与这个形状冲突的运行时事实：

1. thread 的 writer lock 由**加载它的进程**持有。进程退出才释放；`thread/unsubscribe`
   不释放，同一 thread 在第二个进程里 `thread/resume` 会被拒。按回合 spawn 意味着每个回合
   都要重新抢锁，外部 `codex exec resume` 与 Hermit 的下一回合互相干扰。
2. 后台终端归进程所有，回合结束仍继续跑。进程一关，终端随之消失，Hermit 只能把
   「仍在运行」结算成 `stopped`，用户看到的后台任务比 CLI 里短命。
3. 运行时不会拒绝同一 thread 的第二个 `turn/start`，而是把输入**隐式并入**运行中的回合
   （steer）。「同一会话只允许一个 run」不能靠运行时兜底。

如果清单/设置/扩展继续按次 spawn，每次页面加载都要付进程启动与 handshake，并且永远拿不到
已加载 thread 的缓存；每次操作还可能与会话进程争 writer lock。

## 决定

**一个会话一条执行连接，跨回合常驻；清单、设置、扩展与模型预热共用一条常驻操作连接。**

- 执行连接按 session id 注册，`thread/start` 后从临时 run key 迁到 session id；绝不跨会话共用。
  不同 thread 可以在同一进程里并发，但 Hermit 仍按会话串行化 run。
- 回合结束不关进程，只释放该 thread 的 turn slot 与订阅；后台终端还在跑时保留订阅与轮询，
  连接跟着任务走。
- 空闲回收：没有进行中的回合、没有在途请求、没有运行中的后台终端，且空闲满
  `CODEX_IDLE_MS = 60s`，才关闭进程并释放 writer lock。连续回合间隔小于 60 秒复用同一进程。
- 崩溃/断连/服务端重启：不接管进行中的回合，立即按现有错误码结算（`run_crashed`），
  订阅者只收到一次；下一条消息用新进程 `thread/resume`，不设重连窗口。
- 连接层是「一个 thread 一个回合」的权威：第二个 `turn/start`（以及会替换运行中订阅的第二个
  sink）在连接层拒绝，runner 报 `session_busy`，不依赖运行时行为。
- thread 作用域的会话操作（改名、删除、分叉、`thread/resume`）走持有该 thread 的连接；
  会话正在运行时拒绝，冷 thread 用一条新的执行连接并在空闲后回收。`thread/fork` 会把新
  thread 加载进回答的进程并保留其 writer lock，所以 fork 成功后登记 thread→连接别名，
  后续标题写入与首回合都复用源连接。
- 「一个 thread 一个回合」的订阅与回合槽一次原子领取：分两步会出现第二个 run 先覆盖订阅、
  再被运行时并入第一回合的窗口。
- 关闭分「传输关闭」与「进程退出」：传输关闭立即结算回合并按需装 SIGTERM→SIGKILL 兜底，
  `onDisposed`（注册表清理）等真实进程退出。每次 spawn 带代次令牌，旧进程晚退出不能结算
  新连接；二进制重建期间注册表保留同一个 owner。
- 指纹：二进制/版本变化在空闲时重建；`config.toml` 被外部改写只清派生缓存，不重建进程
  （运行时自己会重读配置）。
- 后台会话中的 server→client 请求若没有订阅者认领，回运行时接受的安全拒绝，不能悬挂。
- MCP 重载在有会话运行或有后台终端时拒绝，等结束再试。

## 考虑过的方案

- **保持每回合 spawn**：语义最简单，但 writer lock、后台终端寿命与外部接管都做不到；
  要让终端活过回合就得另建进程托管，等于把连接层拆成两套。否决。
- **全局一条连接承载所有会话**：少一层注册表，但一个会话的崩溃会带走全部会话，
  空闲回收也无法按会话判断；writer lock 还会让外部接管一个 thread 时牵连其他 thread。否决。
- **永不回收**：省掉 60 秒窗口，但进程与已加载 thread 的 writer lock 会一直占着，
  用户在终端里 `codex resume` 同一会话会被拒，且模型缓存长期不随二进制升级。否决。
- **按 thread 建连接、清单也走它**：清单没有 thread，且用户主目录的配置与项目无关；
  共用会话连接会把无项目的读请求混进会话生命周期。拆成一条操作连接。否决。

## 代价

- 空闲窗口内，同一 thread 的 writer lock 仍被 Hermit 占着：用户在这 60 秒里用
  `codex exec resume` 打开同一会话会被拒（探针实测），必须等 Hermit 的连接空闲关闭。
  这是「连续回合零重建」换来的可见代价；窗口写在 `CODEX_IDLE_MS`，不随 UI 配置。
- 每个活跃会话一个常驻进程。空闲回收兜底，但短时间开很多会话会有多个进程同时在。
- 连接崩溃时进行中的回合只能结算失败，不能无缝续跑；续跑依赖运行时的 rollout。
- 会话操作必须与回合共用连接，因此运行中被拒绝，而不是排队等回合结束。
- 订阅由连接层按 thread 路由，未认领的事件/请求会走安全拒绝；新增 server→client 请求方法时
  必须同时更新安全答案，否则会以 `METHOD_NOT_FOUND` 关闭回合。
- 二进制指纹只在空闲时比较，正在跑的回合不会中途换进程。

## 验证

- 单元测试 `server/src/codex/connection.test.ts`：并发 ensure 只 spawn 一次、按 thread 路由、
  第二个 turn/sink 被拒、崩溃只结算一次并可重启、空闲关闭、后台终端续命、未认领通知不续命、
  二进制指纹重建、未认领请求的安全答案。
- 端到端（真实 `codex app-server` + 本地假 provider，脚本在 `tmp/codex-e2e/`）：
  - 同一会话三回合只起一个进程；空闲 60 秒后进程退出，外部 `codex exec resume` 拿到 thread
    且无 writer 冲突。
  - 后台终端跨回合存活，超过空闲窗口仍在；停止后下一个空闲窗口才退出。
  - 两个项目并行：两个进程、事件与中断互不串；同一 thread 第二个回合得到 `session_busy`，
    且不影响运行中的回合。
  - `kill -9` app-server：回合只结算一次 `run_crashed`，下一条消息新进程 `thread/resume` 成功。
  - 清单/设置/扩展并发调用只起一条操作连接；改写 `config.toml` 只记 `config_reloaded`，不重建。
  - 改名/删除走会话现有进程，运行中拒绝。
