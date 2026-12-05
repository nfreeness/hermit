# harness 接入契约：开放运行时、统一技能与通用扩展容器

Status: accepted (2026-12-01)
这不是现状依据；当前行为见 [ARCHITECTURE.md](../ARCHITECTURE.md) §5–§6 与 [CLI-PARITY.md](../CLI-PARITY.md) §4。

## 问题

多 harness 基座要同时容纳 Claude Code、Codex 和后续 ACP 长尾。主要风险不是某个 harness 功能少，而是每个后续分支各自定义一套模型：

- 运行时 id 若在协议里闭合，每接一个 ACP agent 都要改 `packages/protocol`，并同步所有 `Record<AgentBackend, …>` 与缓存键。
- 技能若每家一个类型，扩展页、命令面板与输入降级会各读一份清单，最终出现第二个 `skills/list` 读取点。
- 扩展 item 若退化成 `unknown[]`，前端只能写 `backend === 'xxx'` 分支或 `any`，provider 差异进入 UI。

本记录固定协议形状与决定；执行、清单、输入、扩展与运行时的实现分属后续分支。

## 决定

契约分三层，每层只回答自己的问题：

| 层 | 负责 | 不负责 |
| --- | --- | --- |
| 接入契约 | 执行、读回、能力声明、输入降级、扩展清单/控制、新鲜度、安全边界 | 某家 harness 的文件格式与私有语义 |
| 能力画像 | 每个 harness 声明自己在每个面做到哪一层 | 要求所有 harness 功能对等 |
| 适配器 | 原生 SDK / app-server / ACP / CLI 的具体调用 | 进入 UI 分支或协议形状 |

在此之上做了四个决定：

1. **`RuntimeId` 在协议边界开放为 `string`，内部装配保持闭合。** 服务端装配、默认值与旧记录兼容使用 `BUILTIN_RUNTIMES`（与既有 `AGENT_BACKENDS` 同源），Web 只读声明。
2. **`SkillRef` 是唯一的协议核心技能形状，放在 `packages/protocol/src/harness.ts`。** Claude 的 `SkillInfo` 与 Codex 的 `CodexSkillInfo` 保留为各自 provider 的管理投影并标 `@deprecated`，兼容窗口后收敛。
3. **`ReadModelProfile` 按字段落地。** transcript 格式、history、标题来源、外部会话与 resume 都是运行时声明；watcher 问画像，不问 backend 名。后续只允许加可选字段，形状不再改。
4. **未知扩展 item 使用有形状的 `GenericExtensionItem`。** 已知 kind 各有具体类型；未知 kind 落到 `kind: 'generic'` + `providerKind`，仍然可判别、可渲染。

取舍理由：

- 开放的运行时 id 换掉一部分编译期穷尽检查，换来 ACP 长尾不必改协议。未知 id 的诚实状态由 `available: false` 与稳定原因表达，而不是假装类型闭合。
- 技能核心与 provider 管理字段分开：override、plugin 归属、settings 层是扩展页专属，不应进入输入路径。兼容窗口内仍有两个具名旧类型，但消费者按请求选投影，不再出现第三份技能模型。
- 读侧不按 backend 分支，避免每接一家就改 watcher；标题、归档、外部会话和任务清册共用同一套投影。
- 通用扩展容器不允许 `items: unknown[]`：未知 provider 失去类型化字段，只能展示基础信息，这是显式的降级，不是把差异推给 UI。

兼容边界同批固定：协议只增不删；`Capabilities.backend` 在清单分支迁移消费点之前保持闭合类型，缺省仍按 Claude Code；`Capabilities.skills` 为可选，absent 表示「未上报」，不等于「没有技能」。

## 回合身份

（2026-12-05 补充）读侧与 live 必须用同一个回合 id，否则回合结束、详情还没刷新时，同一个回合会被渲染成两段。

- `TurnInfo.id` 与 `Item.turnId` 是 **UI 回合 id**：Hermit 发起该回合时铸的 `turnUuid`。live 广播（`assistant_started.turnId`、种子用户条目）已经用它，读侧必须对齐。
- 运行时自己铸的回合 id 放在 `TurnInfo.nativeId`，只给按回合切分的运行时操作使用（Codex 的 `thread/revert` / `thread/fork`）；不参与前端分组、计时或展示。
- harness 的读侧负责归一：Codex 用 rollout 用户条目的 `client_id`（即 `TurnStartParams.clientUserMessageId`）把原生 id 映射到客户端 id，只取该回合第一条带 `client_id` 的用户条目；插话自带的 client id 不覆盖回合身份。用户条目本身的 `id` 也用该 `client_id`：live 种子条目和读侧行是同一个 item，详情刷新落地时不会换 id 导致气泡重挂。没有 `client_id` 的旧 rollout 回退 `user:<timestamp>` 与原生回合 id。Claude 的用户行 uuid 本来就是客户端 id，无需映射。
- 新接入 harness 时，`server/src/agent/turn-identity.test.ts` 的 fixture 表按 `BuiltinRuntime` 闭合，不补 fixture 编译不过。

## 连接生命周期

执行连接与清单连接不是一回事：

- **执行连接归会话**：一个会话一个执行连接，不跨会话共享执行，不做全局执行池。会话在创建时绑定运行时，生命周期内不变。
- **turn 结束不等于连接关闭**：harness 可以跨 turn 保留连接，下一轮复用；崩溃只结束当前 run，历史仍可读。
- **`abort` / `interrupt` 只终止当前 turn**：连接由 harness 自己管理；`forceClose` 才是「回合结束后关闭会话后端」的显式路径。
- **`onProcessExit` 是写入屏障**：只表示本回合的写入已落盘，不表示进程或连接退出；编辑重发靠它确认分支已可重读，而不是靠进程死亡。
- **清单/扩展读取连接可以独立常驻**：页面挂载、TTL 或切 tab 都不触发重新 spawn；失效由运行时推送、文件 watcher 与写入结果驱动。

## 扩展容器命名约束

`ExtensionsSnapshotBase.modules` 已经存在，类型是 `ExtensionModule[]`（surface id 列表），扩展页用它决定渲染哪些 tab。因此阶段 4 的 `ExtensionModuleView[]` 容器不能直接复用 `modules` 这个名字：同名不同形会破坏兼容窗口「协议只增不删」的前提，也会让旧客户端把容器当成 id 列表。

候选处置只有两条：

- 新容器用另一个字段名（例如 `moduleViews`），旧 `modules` 保留到兼容窗口结束；或
- 阶段 4 先把旧字段与全部消费点迁到新名字，释放 `modules` 后再让新容器使用它。

无论选哪条，实现时都要按实际字段名修正契约里「新客户端读 `modules`」的表述，不能两处各写一套。本阶段只定义 `ExtensionModuleView`，不提前挂一个可能被推翻的字段名。

**落地（2026-12-02，`feat/extensions-base`）**：选第一条。`ExtensionsSnapshotBase.moduleViews: ExtensionModuleView[]` 是新的通用容器；`modules`（surface id 列表）与 `claude`/`codex` payload 保留到兼容窗口结束。`ExtensionModuleView` 增加可选的 `groups`（项目或 scope 分组、组级只读与模块级开关），`ExtensionItem` 的已知 kind 可携带 provider 自己的管理行作为 `detail`，未知 kind 一律用 `GenericExtensionItem`。手动刷新按模块（`module=`），模块的 `stale`/`error` 独立。

## 考虑过的方案

- **继续闭合 `AgentBackend`**：强类型最省心，但每接一个 ACP agent 都要改协议、缓存键和所有穷尽表，等于让长尾接入修改核心。否决。
- **新造一个平级 wire 类型替代 `AgentBackendInfo`**：会出现两套后端清单和两次迁移。改为 `AgentBackendInfo` 原地补字段，`RuntimeInfo` 只作为适配器声明目标，不新增第二条 wire 路径。
- **通用扩展容器直接用 `items: unknown[]`**：短期省事，长期把 provider 差异写进前端。否决。
- **每家保留自己的技能类型**：扩展页可写、输入面板可读，但共享清单与客户端校验无从谈起，必然出现第二个读取点。否决。
- **按 turn 关闭执行连接**：模型简单，但每轮重新握手、丢失运行时后台状态，也让「同一会话连续多轮只 spawn 一次」无法实现。否决。

## 代价

- 未知运行时 id 的错误只能运行期表达，靠稳定 code 与 `available: false`，没有编译期兜底。
- 兼容窗口内 `SkillRef`、`SkillInfo`、`CodexSkillInfo` 三个名字并存；迁移完成前不能删旧名。
- `GenericExtensionItem` 只保基础字段，未知 provider 的高级信息被降级展示。
- 本阶段只固定类型与注释，没有调度或回收实现；连接复用仍要等对应分支落地，在此之前旧实现继续按「一轮一进程」工作。

## 验证

- 形状与穷尽由 `tests/unit/harness-contract.test.ts` 覆盖：声明值可穷尽处理、`GenericExtensionItem` 可构造可判别、`LowerInput` 只验形状。
- 回合身份由 `server/src/agent/turn-identity.test.ts` 按 `BuiltinRuntime` 逐个 fixture 断言，客户端合并与分组由 `tests/unit/turn-identity.test.ts` 覆盖。
- `pnpm -C packages/protocol typecheck` 与全仓 `pnpm typecheck` 通过；本阶段不改变运行时行为，没有真实实例验收。
- 真实实例、双实例对照与扩展页首屏指标由后续分支按契约的验收条款执行。
