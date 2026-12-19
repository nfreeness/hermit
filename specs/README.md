# TLA+ 状态机模型

这里把 Hermit 里几组跨模块、容易被单点改动破坏的隐式状态机做成有限状态模型，用 TLC 穷举可达状态，验证安全不变量。模型是对代码路径的抽象，不是对 TypeScript 实现的证明；它负责找出「某个交错下守卫缺失」这类反例，再回到代码补守卫和单测。

## 运行

需要 Java 17+ 和 [TLA+ tools](https://github.com/tlaplus/tlaplus/releases) 的 `tla2tools.jar`（仓库不提交二进制）：

```sh
mkdir -p tmp/tla
# 把 tla2tools.jar 放到 tmp/tla/，或用 TLA2TOOLS 指向它
TLA2TOOLS=${TLA2TOOLS:-tmp/tla/tla2tools.jar}
cd specs
java -jar "../$TLA2TOOLS" -workers 1 -config RunLifecycle.verified.cfg RunLifecycle.tla
```

每个模型有两个配置：

- `*.buggy.cfg`：修复前代码的语义，用来复现反例（TLC 报 invariant violated）。
- `*.verified.cfg`：现在代码的守卫，穷举后无错误。
- `TerminalOwnership.cfg`：没有缺陷版本，只验证归属/撤销不变量。

`PendingSnapshot.hello.cfg` 单独把 `hello` 重放陈旧卡片的反例跑出来；完整配置会先报出更早的 `PendingOnlyWhileActive`。`SessionMode.disk.cfg` 单独验证「旧写入晚到覆盖新选择」，完整配置会先报出更早的 `LaunchMatchesChoice`。

## 模型

| 模型 | 对应代码 | 安全不变量 | 修复前反例 |
| --- | --- | --- | --- |
| `RunLifecycle.tla` | `RunManager.start/queueSendNow/interject/dispatchNext`、`Hub.side_question`、会话占用控制暂停队列 | 侧边提问进行时不得有主运行；编辑门未释放时不得启动；占用控制存在时不得启动且队列保持暂停，清除控制不自动恢复 | 侧边提问开始后，`run` / `interject` / 队列立即启动主运行 |
| `ExternalWriter.tla` | `Hub`/`RunManager` 统一占用守卫、`SessionControlService` 的 `held`/`unknown` 控制与队列暂停、`queueSendNow`/`dispatchNext` | 外部/后台占用或占用未知时本地运行不得启动；占用期间队列暂停且控制消失不自动恢复 | `interject` 与无活动运行的 `queueSendNow` 绕过检查（旧 `StartGuard = FALSE`） |
| `CodexConnection.tla` | `server/src/codex/connection.ts` 的 `ensure/start/close/handleExit` | 同一会话同时最多一个 app-server 子进程 | transport 已断、子进程未退出时 `ensure` 再 spawn；初始化失败后也会 |
| `CodexTurnSlot.tla` | `server/src/codex/driver/runner.ts` 的 `hardAbort`、`turn/start` 失败路径 | 运行时回合还活着时，Hermit 的槽位不能被释放 | 硬中止 fire-and-forget 后立即 `endTurn` 并 `turn_end`，下一轮被合并 |
| `PendingSnapshot.tla` | `RunManager.pendingApprovals/pendingQuestions/turn_end`、harness 的 abort 清理 | 已结束运行的卡片不得进入 `hello` 快照 | harness 中止时只清自己的 map，不发 resolved；`turn_end` 不清 RunManager 的 map |
| `SessionMode.tla` | `RunManager.start/setSessionMode/exitPlan/persistMode`、`app-state.setSessionModeState` | 启动模式等于当时的会话选择；写入静默后磁盘等于最新选择 | 模式写入未落盘时 `start` 读旧值；旧写入晚到覆盖新选择 |
| `TerminalOwnership.tla` | `server/src/terminal/manager.ts`、`gateway.ts` 的设备撤销与视图宽限 | 活终端归属的设备 key 必须有效；无 socket 时必须处于宽限计时 | 无（验证归属机） |

## 已知边界

- 外部 CLI 可以在本地运行中途自行启动；`ExternalWriter` 假设外部写入者/后台任务只在 Hermit 空闲时出现，只检查 Hermit 能控制的那一半（不主动在外部持有或占用未知期间启动）。
- `ExternalWriter` 不建模 30 秒 unknown TTL 与探针轮询；`RunLifecycle` 不建模队列重启恢复时的持久化细节，只验证控制期间暂停与清除不自动恢复。
- 模型不覆盖 Claude SDK 进程内部、TLC 不建模真实时间；watchdog/宽限只作为离散状态。
- `TerminalOwnership` 不建模 30 分钟 idle 计时的竞态，只建模归属、宽限和撤销的先后关系。
