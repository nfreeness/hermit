# 尾投影落盘改用压缩数据并升级 schema 5

Status: accepted (2026-12-25)

这不是现状依据；当前行为见 [docs/ARCHITECTURE.md](../ARCHITECTURE.md#6-会话读取)、[docs/PERF.md](../PERF.md) 与 [docs/OPERATIONS.md](../OPERATIONS.md)。

## 问题

尾投影以明文 JSON（`session_tails.tail_json TEXT`）写入 `read-model.sqlite` 及 WAL/临时文件，重复的字段名与文本让 64 MiB 逻辑预算对应的物理库体积远超预算，读写放大并拖累持久化与冷启动；同时 SQLite schema 版本在测试、脚本与文档间各自硬编码，已出现校验漂移（文档仍写 schema 2，代码已是 schema 4）。

## 决定

- SQLite schema 5：`session_tails.tail_json` 改为 zstd 压缩的 `tail_data BLOB`，`tail_bytes` 继续记录解压后的逻辑 JSON UTF-8 字节数，`staticBytes` 一致性校验与 64 MiB 逻辑淘汰预算不变；写入批次物理字节记账改为压缩后大小，元数据表、分块与 16 MiB 预算不变。
- 读取时按 `TAIL_PROJECTION_MAX_BYTES` 限制解压输出并校验解压后长度与 `tail_bytes` 一致；类型不符、解压异常、超限或长度不符的行按损坏行返回空（批量读加入 stale 清理并只记 `{ sessionId, reason }` 结构化告警，不记正文），不影响会话投影。
- 迁移：schema 2 保留主表并在同一事务重建空尾表；schema 3/4 清空并重建两张尾表（旧明文尾行可随时从转录重建），会话、搜索、忽略与路径记录保留；schema 5 正常校验。
- `STORE_SCHEMA_VERSION=5` 与 `READ_MODEL_VERSION=11` 收口到无依赖、无副作用的 `server/src/read-model/store-schema.ts`，存储、持久化、测试与 `scripts/perf-validate.mjs` 共享常量，不再多处硬编码。

## 考虑过的方案

- 把 `session_tails` 移出 `readModelBytes` 统计、调整基线或修改预算键：掩盖真实磁盘占用，且破坏既有性能指标语义。
- 只压缩 48 KiB 元数据或改为外部独立文件：收益有限或失去单文件备份 / 记账契约。
- 不压缩、只清理旧行：明文重复字段的体量问题仍在，写放大无法缓解。

## 代价

压缩与解压消耗 CPU（在存储 worker 内执行，不阻塞主线程）；运行环境需要 `node:zlib` 的 zstd 同步接口（Node 与 Electron 运行时均需探针验证，不可用视为阻塞而不静默回退明文）；损坏行按 stale 清理后需从转录重建；schema 3/4 升级会清空尾缓存行，首次访问重新生成投影。

## 验证

- `store` / `store-worker` / 迁移单测（2→5、3/4→5、损坏压缩行、长度不符、超限、冷启动回读与 worker 真实读写）。
- Node 与 Electron `ELECTRON_RUN_AS_NODE=1` 下 zstd 运行时探针。
- `pnpm -C server typecheck`、`pnpm verify`、性能校验脚本（`perf:validate` 共享版本常量）。
