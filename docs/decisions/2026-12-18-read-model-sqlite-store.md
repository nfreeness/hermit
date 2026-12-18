# 读模型持久层默认改为 SQLite + 单写者存储 worker

Status: accepted (2026-12-18)
这不是现状依据；当前行为见 [OPERATIONS.md §2](../OPERATIONS.md#2-数据位置) 与 [ARCHITECTURE.md §6](../ARCHITECTURE.md#6-会话读取)。

## 问题

读模型旧持久层是一个 `read-model.json` 文件。冷启动需要主线程同步读取并解析整份 JSON，大语料会阻塞事件循环；增量保存要重写整份文件，写入量与库大小成正比，且进程崩溃或并发写时容易丢投影。缓存形状、解析语义和 SQLite 自身 schema 又混在一起，升级任何一个都会触发全量重算。

## 决定

- 默认持久层迁到 `STATE_DIR/read-model.sqlite`（WAL、文件 0600、目录 0700），由独立存储 worker（`server/src/read-model/store-worker.ts`）作为唯一写者加载、写入与维护；主线程不直接同步读库。
- 冷启动由存储 worker 分块流式读出，经背压 ack 送给主线程；加载完成前保持 `building`/partial 契约，不阻塞事件循环，大库加载可取消或随关闭收尾。
- 首次以 SQLite 启动且存在旧 `read-model.json` 时，worker 在单独事务里无损导入（保留每会话 `parserVersion`、条目与忽略记录），成功后才删除 JSON，不重新解析转录；重启后列表立即可用。
- 增量持久化把 dirty 会话/忽略项/路径攒成一个批次，单事务写入并计数写字节；提交失败回滚并保留脏项，单次可重试失败按 debounce 重试，连续失败达到阈值或遇到不可重试 SQLite 错误时回退旧 JSON 并记录 `fallbackReason`。
- 存储 worker 崩溃退出后不隐式重建未打开 store 的 worker，下一次持久化检测到不可用即回退；只有显式 load 才重新建立 store 会话。`HERMIT_READ_MODEL_STORE=json` 可强制旧 JSON 模式，作为应急回退。
- 版本拆成三层：`READ_MODEL_VERSION` 仍表示旧 JSON 的形状与校验规则，`STORE_SCHEMA_VERSION`（`PRAGMA user_version`）表示 SQLite 表结构，`PARSER_VERSION` 按后端声明解析语义版本；持久化形状变化才 bump 对应版本。
- schema v2 把 `units` 表从 `WITHOUT ROWID` 改为普通 rowid 表，避免大 unit 行落进独占 4KiB overflow page 导致库容量接近翻倍；旧库结构版本不匹配时隔离为 `.bak-<stamp>*` 并后台重建，最多保留 3 组备份。
- 主库是派生投影，不是用户数据源：停止 server 后已做截断 checkpoint，复制主库即可恢复；在线备份必须主库、`-wal`、`-shm` 同组复制。删除后可重建。
- 后台任务失败只 reject 并退避，不回主线程解析语料；首个 Pass 1/Pass 2 完成后回收空闲解析 worker，再拉起费用索引器 warm start，避免解析池叠加峰值。

## 考虑过的方案

- **继续用 JSON 整文件重写**：实现简单，但冷启动同步解析阻塞主线程，写放大和崩溃一致性无法接受，否决。
- **主线程同步打开 SQLite**：少一个 worker 和协议，但冷加载会把大库解析重新压回事件循环，与优化目标冲突，否决。
- **JSON 与 SQLite 双写**：切换期看似安全，实际要维护两套一致性、回退和备份语义；改为首次无损导入并在运行时回退时按更新时间整份同步，否决。
- **把 SQLite schema 并入 `READ_MODEL_VERSION`**：一次表结构变化会让所有会话按解析版本失效并重算转录；拆成独立 `STORE_SCHEMA_VERSION` 后形状升级只重建投影，否决合并。
- **不回退 JSON**：SQLite 打不开或 worker 异常退出时服务直接不可用；保留旧 JSON 作为可诊断的降级路径，接受多一条代码路径的代价。

## 代价

- 多了一个存储 worker、加载背压 ack、worker 崩溃/回退状态与诊断字段，测试面明显变大。
- 在线备份与恢复必须把主库和 `-wal` / `-shm` 当成一组，不能只拷单个文件；`.bak-*` 隔离备份会额外占磁盘（保留最近 3 组）。
- SQLite 库在部分场景仍比旧 JSON 占磁盘；schema 变化或损坏时需要后台重建，首次冷启动会重新跑解析 pass。
- 存储 worker 共享 Node 进程地址空间，RSS 无法按 worker 单独归因，只能靠性能账本和 workload 门禁约束总体内存。
- 强制 JSON 模式与运行时回退不计为常规路径，但需要持续测试其导入、回退和恢复行为。

## 验证

- `server/src/read-model/store.test.ts`、`store-worker.test.ts` 覆盖 schema 版本、旧 JSON 无损导入、脏批次事务/回滚/重试、worker 退出回退、损坏库隔离与恢复；`perf:workload --check --mode ci` 覆盖 SQLite 落定后的磁盘与空闲内存预算。
- `docs/PERF.md` §4.5 的冷启动与磁盘上界脚本验证 `PRAGMA user_version = STORE_SCHEMA_VERSION`、`meta.read_model_version = 11`、WAL 截断、重启加载与回退标志；`read-model:bench` 记录 Node/Electron 冷重建、热启动与持久化字节。
- 真实 server 复测确认 SQLite schema v1→v2 迁移无数据丢失，工作负载主库约 6.4MB→3.06MB，状态总磁盘回到 main 水平。
