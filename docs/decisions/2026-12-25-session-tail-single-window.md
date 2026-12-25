# 会话尾窗口：单变体、turn 单元与覆盖式确认

Status: accepted (2026-12-25)

这是取舍依据；当前行为见 [docs/ARCHITECTURE.md](../ARCHITECTURE.md#6-会话读取) 与 [docs/PERF.md](../PERF.md)。

## 问题

旧尾窗口按行数从末尾倒填，既可能把最新回合切成半截（同回合多 user、steered、queued），又把旧回合的缺口带到客户端；截断证据按回合 horizon 估算而非记录实际丢弃的原始 turnId，遇到 alias、读层超长行或 Codex head+tail gap 时会误判完整。客户端则把「先画未确认缓存」与「已确认尾窗口」混在一起，既闪加载/welcome，又提前暴露或清除未读；大文件首帧的缓存单段上限还低于合法帧实际形态（internal 行与嵌套 tool.input 权重）的最坏值。

## 决定

- **单一变体**：只保留 `tail=1` 的 canonically 归一窗口，复用请求的 `limit`/`maxBytes` 与既有软/硬预算（标准/默认 80 行/128 KiB、桌面软 400 行/384 KiB、投影 ≤704 KiB、帧 ≤768 KiB、单行 >512 KiB 只成旧单元屏障）；不增加 `windowKey`、双变体或新 capability，同版本多窗口可共存确认，`after`/`before`/`around` 仍走通用分页。
- **turn 单元**：按最终 `turnId` 分组（`groupTurnUnits`/`latestTurnUnit`）。最新单元从开启 prompt 到末尾整装，包含其后的所有 steered user、tool、assistant 行；软预算只约束旧单元，按整单元加入或立即停止，不跳单元、不挖洞；硬拟合按固定顺序只丢 `updatedItems`/摘要或旧单元，绝不切最新单元。最新单元自身非末尾行 >512 KiB 或整单元超 704 KiB/帧时直接 `oversized` 交 HTTP，不丢头。
- **截断证据与读层边界**：`trimTailRing` 统一记录原始 `droppedTurnIds`、`droppedVisibleUser`、`droppedUntaggedVisibleUser` 与 `untrackedTruncation`，`tailSection` 再按 parser 最终 resolver 归一到 alias，使 Ring trim/finalize 与 bounded/full 两条路径同结论。认证固定先判 `untrackedTruncation`（无论 `ringTruncated`）再判 `!ringTruncated`；被裁最新 turn 的开启 prompt（含 Claude steered `promptId !== uuid` 负例、Codex alias 开启 prompt 被裁且仅剩 steered user）、无 turnId 可见 user 在最新起点、无法归因的可见 user 缺失都判 `incomplete`。读层对无法证明的缺失保守拒绝：Claude 流式跳过 >16 MiB 行（即使 ring 未裁剪）、Codex head+tail gap 证明仅在 `gaps.length>0` 时运行，要求至少一个匹配最新 turn 的 `turn_context` 且其首次行与最新单元起始项原始行下标均在最后 gap 之后，否则置 `untrackedTruncation`；`gaps=[] && truncated=true`（bounded）不触发。内部证据字段永不进入 `ProjectedTail`/wire/日志内容。
- **oversized 交 HTTP**：尾窗只交付能完整认证且装进 704/768 KiB 的最新单元；任何装不下的最新单元或 `incomplete`/`uncertified`/busy 重试耗尽都转 skip，由客户端走通用 HTTP 详情按 `acceptDetail` 显式显示，不静默失败。active 有界读走独立 tail 车道（2 worker/队列 64），同 id 背景在途遇 active 时旧 token 失效、旧 run 被同步摘除并取消 tail/index job，新 active run 立即执行；队满 `busy` 150ms 重试最多 3 次后 skip budget，不落到 index 车道。
- **未读按覆盖结算**：未读 pending 只在覆盖目标版本的 tail 帧（或当前 ack/skip release）送达时取消；可见查看者发 `client_state` 只表示 viewing，不取消 pending、不算覆盖；隐藏连接不取消也不作为 watcher 投递，未覆盖的 viewer 不取消、pending 按原顺序暴露给其他 watcher。未确认缓存可先画但不暴露未读、不清未读也不自动已读，确认后调和；显式已读仍走 `POST /unread`。
- **单段缓存 12 MiB**：客户端 tail 单段上限改为 `12 MiB = 16 × 768 KiB`，总量 16 MiB/80 会话不变。依据 `weighValue(v) <= 16 × Buffer.byteLength(JSON.stringify(v))` 对任意 JSON 值成立；合法帧 JSON ≤768 KiB，且 `TailSegmentInput` 的 JSON 不大于帧 JSON，故 `tailBytes(input) <= 12 MiB`。实测 768 KiB JSON 下纯 internal 行约 2.8 MiB、嵌套数组 `tool.input` 约 10.3 MiB，metadata+`updatedItems` 组合同受同一帧预算约束。客户端 schema 升到 8（`DB_VERSION` 8），7→8 只删除并重建 tail 段相关存储、history 保留 schema 7；新客户端忽略并清理 schema 7，旧客户端忽略 schema 8。代价是极端会话单段可占 12/16 MiB 并淘汰其他缓存会话，写入时仍按单段与总量双层校验。

## 考虑过的方案

- 继续按可见 user 倒料填满窗口：会把同回合 steered/queued user 与中间工具拆开，且最新回合截图不完整。
- 双变体或新增 `windowKey` 区分手机/桌面窗口：同一版本多窗口仍共享内容顺序，新增协议维度只会扩大缓存与确认状态；复用 `limit`/`maxBytes` 与同一 canonical 已足够。
- 读层对无法证明的缺失继续按近似规则放行：会把截断后的不完整历史当作完整尾窗，重连或回退时产生内容洞。
- 把客户端单段继续限制在 768 KiB：会拒收合法的 10.3 MiB 最坏帧，导致尾缓存永远落不下；缩到总缓存 16 MiB 又无法同时放宽单段与保留 80 会话。

## 验证

- 服务端：`tail-window.test.ts`、`tail-ring` 合并用例、`tail-projection.test.ts`、`bounded-tail.test.ts`、`codex/rollout/rollout.test.ts`、`read-model/tail-fallback.test.ts`、`read-model/tail-logging.test.ts`、`ws/hub-tail-*.test.ts`、`http/session-tail-metadata.test.ts` 与 `pnpm test:server`。
- 客户端：`tests/unit/sessionTail.test.ts`、`sessionOpen.test.ts`、`olderPrefetch.test.ts`、`sessionCacheTail.test.ts`（最坏合法帧与 schema 7/8）、`tailInvariants.test.ts` 及滚动/打开 E2E。
- 性能与预算：`tests/unit/tailInvariants.test.ts` 锁定未变的硬上限与 12 MiB 新上界；`pnpm verify`/`pnpm deadcode`。
