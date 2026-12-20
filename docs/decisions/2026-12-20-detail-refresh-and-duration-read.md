# 详情刷新时序与回合计时的读侧统一

Status: accepted (2026-12-20)
这不是现状依据；当前行为见 [ARCHITECTURE.md §6](../ARCHITECTURE.md#6-会话读取)、[ARCHITECTURE.md §8](../ARCHITECTURE.md#8-客户端)、[CLI-PARITY.md §1](../CLI-PARITY.md#1-会话与上下文)、[STATE-MACHINES.md §11](../STATE-MACHINES.md#11-回合时钟与用时记录)、[PERF.md](../PERF.md)。

本裁决补充 [2026-12-17-turn-timing.md](2026-12-17-turn-timing.md) 的读侧范围与迟到落盘处理：Hermit 记录仍是声明 `workedTime: 'hermit'` 的运行时回合的最终用时，但记录必须进入所有生产详情读路径并参与投影版本；回合结束后迟到落盘的最终行由有界事件窗口补解析，客户端在途详情请求按真实 join 串行补跑。旧裁决正文不改。

## 问题

1. **同一轮用时 live 与刷新后不一致**：记录在回合结束时写入 Hermit 自己的 `turn-durations.json`，live 显示结算后的活动时钟或原生时长；但生产详情默认走交互 worker 池，worker 直接返回解析所得的原生 `turn_duration` 或行跨度，只有旧同步 `getSession` 读路径叠加记录。ETag 与 worker 任务去重键也不含记录，单加叠加会出现 304、复用旧任务或半旧响应。每次详情请求同步解析整份记录文件还会把解析成本带入热路径。
2. **最终回复迟到落盘**：运行时可能在 `turn_end` 已结算、会话已被重新解析一次之后才把最终行或原生时长写进 transcript；此时既有 watcher 只按标题行或运行态判断，已结束的会话不再重解析，详情与 `sessions_changed` 停留在旧内容，直到 60 秒对账或下一回合。
3. **在途详情刷新丢失**：客户端的尾页/增量请求在途时，后到的 `sessions_changed` 调用命中同一在途记录并直接等待共享结果返回；如果该请求在广播之后已经按旧状态发出并返回旧响应，后到刷新就被吞掉，界面停在旧回复/旧用时。

## 决定

- **共享叠加放在详情投影出口，记录摘要进入指纹**：新增无 `fs`、无配置依赖的纯模块 `transcript/turn-duration-overlay.ts`，按 UI 回合 id 用 `Object.hasOwn` 读取记录、仅对有限非负值返回新 turn 对象，不修改输入数组、parser/compact 缓存对象或 `source` 枚举；未命中时原样返回同一数组。主线程每次详情请求读一次记录随请求传给 worker，worker 在所有 `buildDetailPayload` 出口（全量、紧凑、原样基线、空基线）统一叠加；旧同步 `getSession` 复用同一模块。记录摘要（键排序、空/非空不相等）同时进入 ETag 指纹与 worker 任务去重键，ETag 快照比对也以同一输入计算，因此记录变化而未改转录时不会 304 或用旧任务结果；worker 不直接读状态目录。声明 `workedTime: 'native'` 的运行时没有记录，原生时长原样透传。
- **记录读按文件版本缓存，写路径永不复用缓存**：`state/turn-durations.ts` 的进程内缓存只保存解析与字段校验后的原始文件；180 天裁剪与按会话浅拷贝每次按调用方时钟重算。读取顺序为 `stat → 读 → stat`，两次签名不一致不入缓存；缺失/损坏返回空且不缓存失败；`recordTurnDuration` 写前独立从磁盘读，绝不把缓存当写基线，复用会话已有回合前按同一时钟判定 180 天过期（过期旧回合不因新写入复活），写成功后失效/更新缓存，写失败保持原值；写入口径、上限与静默失败不变。文件仍留在 Hermit 自己的状态目录，作为 sidecar 记录配合共享读层叠加，不改写只读的运行时 transcript。
- **迟到落盘走事件驱动的有界 settle 窗口**：`claude/turn-end-refresh.ts` 是唯一窗口状态机，每个会话在 `turn_end` 记录 `dev:ino:size:mtimeNs:ctimeNs` 文件签名基线，窗口 15 秒、上限 1000 条。只有现有 watcher 实际 flush 到该会话的写入事件才询问窗口：事件路径优先（项目 watcher 的相对文件名先解析为与快照同源的绝对路径），缺失才回退快照路径；先求窗口判定再合并普通刷新判定，避免标题/未入列匹配短路掉基线推进。空闲会话每个新签名触发一次定点 reparse；`running` 的后续回合每个窗口至多补解析一次并抑制后续流式变化（不更新基线），窗口过期而机会未用且确有变化时允许下一次 flush 作为 deferred drain 一次后删除条目。仅 `markUnread=true` 的编辑 gate 结束会登记窗口，失败/回滚不登记。与未读抑制、外部 tracker 解耦，不新增定时器或轮询；签名覆盖 inode 替换、截断与同大小纳秒级改写，不读取头部字节指纹。超过窗口无 flush、事件丢失或重启仍由后续 `turn_end` 重解析与 60 秒对账兜底。
- **客户端显式在途记录 + 真实 join 驱动的串行补跑**：`state/detail-flight.ts` 把在途尾页/增量请求表示为 `{ key, promise, started, invalidated, seq }`。并发同键调用 `join()` 仅在该轮请求真正发出后置位；每轮响应落地后，只有发生过真实 join、该轮允许再跑（非 404/重置/强制委派）且 `canRerun` 仍成立（记录仍是当前注册、请求序号未变、目标未切）才进入下一轮，每轮重新创建控制器与序号、完整经过 reset/分支切换/base 缺失/404/seq/目标守卫。delta 应用后把 join 键更新为窗口最后一个 server 行，下一轮从新游标继续；无新 join 时最多一轮，不设定时器、轮询或自增重试。`reloadDetail`/`refreshDetail` 新建 flight 与 `loadFull` 启动都经 `supersedeDetailFlights()` 清掉旧注册，旧循环既不会被新调用 join 到，也不会在结算时反手中止新请求；`loadFull` 在途时后到刷新仍按既有「新请求取代旧请求」契约中止它且不应用旧全量结果；循环在 promise 结算前同一 async 函数体内按引用相等清理注册，不留可被 join 的微任务窗口。

## 考虑过的方案

- **只在旧同步 `getSession` 叠加记录，详情路由后处理时再叠加**：生产详情走 worker 池会绕过 `getSession`；把解析与叠加放到主线程后处理会让 worker 返回未叠加的正文与摘要，ETag/去重键仍按未叠加状态计算，还要复制大转录；否决。
- **让 worker 直接读 `turn-durations.json`**：worker 没有状态目录上下文，主/worker 看到的文件版本与摘要可能不同，ETag 与结果不一致；由主线程读一次随请求传入并共用纯叠加与摘要模块，否决。
- **每次详情请求同步解析整份记录文件**：记录最多 500 会话 × 200 回合，整份 JSON 解析成为每个详情请求的新热路径；加按文件版本校验的进程内缓存，写路径独立读盘避免覆盖外部写入，否决无缓存方案。
- **在 transcript 中补写用时或标记**：违反会话存储只读不变量，也改变运行时文件格式与外部工具可见内容；保留 sidecar + 共享 overlay，否决。
- **定时器/轮询或全局放宽运行中会话重解析**：轮询会在无写入时空转，全局放宽会把流式写入放大成解析风暴；只在现有 watcher 事件上以文件版本签名窗口定点补解析，并给 `running` 每窗口一次上限加过期 deferred drain，否决轮询与无界重解析。
- **用头部字节指纹判断同大小改写**：transcript 只追加写，inode/大小/纳秒 `mtime`/`ctime` 已能覆盖替换、截断与同大小改写，额外读取头部会增加热路径 I/O；不引入。
- **客户端取消旧请求后重发、或引入序列号切换/流式 switchMap**：弱网下每次广播都中止在途长请求会造成请求风暴与延迟放大，旧响应也可能与应用状态交错；显式记录让真实并发调用 join 同一请求，响应落地后按真实 join 串行补跑，既不丢刷新也有界，否决取消重发与切换流派。
- **用 pending 界面状态暴露补跑、或循环外挂 promise `.finally()` 清理**：pending 状态增加状态墙且不解决刷新丢失；外层 `.finally()` 会留下「promise 已结算但仍可 join」的微任务窗口；采用显式记录与函数体内同步释放，否决。
- **记录摘要为空时与空记录共用指纹、或只比较转录 ETag**：记录变化时会让详情 304 或复用旧 worker 任务；摘要把空与非空区分开并纳入同一指纹，优于省略字段。

## 代价

- 记录摘要参与 ETag 与去重键后，记录文件变化会使相关详情投影失效并重新生成；读缓存只按文件版本命中，写路径仍整份读改写。
- settle 窗口内运行中的后续回合最多只看一次迟到变化，窗口过期或连续流式写入仍可能等到下一次 `turn_end` 或 60 秒对账；没有 `turn_end` 事件或 watcher 长时间不 flush 的极端场景由对账兜底。
- 窗口状态与运行态查询只在触发事件时评估，重启后窗口丢失、由既有重解析与对账接管。
- 客户端每轮补跑都会重新发一次详情请求并由真实 join 驱动：补跑期间持续有广播时请求数随之线性增加但有界；`workTime` 语义、协议字段与 live 合并逻辑均未改变。
- 记录缺失、写失败、过期或状态目录被清时，读侧退回原生 `turn_duration` 与行跨度，live 与刷新仍可能不同，这是沿用旧裁决接受的降级。

## 验证

- 服务端单测 / 接线测试：`turn-duration-overlay.test.ts`（记录优先、无记录原样返回同引用、不改缓存/输入/`source`、原型键防护、非法值过滤、摘要键序稳定与空/非空区分）；`turn-durations.test.ts`（读缓存命中/失效、stat/读/stat 竞态不入缓存、损坏回退、写路径不复用缓存、写失败不污染、过期会话再次写入不复活旧回合）；`claude/turn-overlay.test.ts`（旧同步 `getSession` 在 parser 缓存外叠加记录，缓存对象与 `source` 不变、原型键防护）；`turn-end-refresh.test.ts`（基线、同大小改写/截断签名、15s 窗口与过期 deferred drain、running 每窗口一次、上限清理、路径解析、先窗口后普通刷新与合并去重通知、真实迟到写入经 watcher 触发补解析、watcher 接线与多会话独立）；`run-manager.test.ts`（编辑 gate：`beginEditGate` 不调 `onTurnEnd`、仅 `markUnread=true` 的 `finishEditGate` 调 `onTurnEnd` 并登记窗口，`finishEditGate(..., false)`/`rollbackEditGate` 与中止回滚、中止已落盘均不触发/不登记）；详情、ETag 与去重：`http/detail-durations.test.ts`（HTTP 全量、分页、delta 叠加、记录变化使 ETag 失效、304、Codex 无记录原生透传）、`transcript/detail-etag.test.ts`（记录摘要进 ETag 指纹，键序无关、空与非空区分）、`transcript/interactive-pool.test.ts`（记录摘要进 worker 去重键）、`transcript/interactive-stream.test.ts`（全量/紧凑、分页与完整流式叠加及 ETag 一致）。`emptyBase` 分支按设计为 `turns: []`，叠加是 no-op，没有非空 turns 的叠加断言。
- 客户端单测与沙箱 e2e：`tests/unit/detail-flight.test.ts`（无 join 一轮、连续 join 与多波补跑、发出前 join 不补跑、rerunAllowed/canRerun 终止、游标推进、结算前释放后立即 join 开新 flight）；`tests/e2e/detail-refresh.spec.ts`（尾页/增量在途补跑、连续两波各补一轮、reset 强制重载且不循环、补跑 404 清理、切换会话停止旧 flight 且不套用到别的会话、`loadFull` 被旧 delta 释放影响且被后到刷新取代、双窗口收敛与切回保留最终回复，以及记录叠加到全量/分页/delta 详情、ETag 304 与记录变化后失效、渲染摘要从 35 秒更新到 41 秒，均基于隔离沙箱转录夹具，不读真实用户目录；每个夹具及 `turn-durations.json` 记录在用例结束的 `afterEach` 中删除并等待投影移除，后续 spec 不继承夹具状态）。
- 隔离 dev / HTTP 实测（隔离沙箱，不读写真实用户目录）：记录叠加在全量、分页与 delta 详情读到同一值，记录外部改写或删除会使 ETag 变化并返回新值或回落原生时长，带旧 ETag 的条件请求不再 304；Codex 无记录会话原生时长原样透传；客户端沙箱 e2e 实测渲染摘要随记录更新。
- 未覆盖：真实 Claude Code / Codex 运行时回合（真实 `turn_end` 后迟到落盘、真实录制 `turn-durations.json`、queued follow-up watcher flush）未运行；迟到落盘窗口由 `turn-end-refresh.test.ts` 与 `run-manager.test.ts` 的状态机、watcher 接线与编辑 gate 登记测试覆盖，e2e 以追加 transcript + `sessions_changed` 广播模拟客户端补跑，未在隔离 dev 驱动真实 `turn_end` 后迟到落盘的端到端验证；全量 e2e 未整轮运行；8 小时 soak 未运行（仅 `perf:soak:smoke`）。性能账本、工作负载与发布门禁按 [VERIFY.md](../VERIFY.md) 与 [PERF.md](../PERF.md) 执行并通过。
