# 读模型内存有界解析与按后端解析版本

Status: accepted (2026-12-15)
这不是现状依据；当前行为见 [ARCHITECTURE.md §6](../ARCHITECTURE.md#6-会话读取)。

## 问题

全量重建或全局版本失效时，索引解析会把整个 transcript 与所有行的解析对象同时放进 worker 堆；默认 8 个 worker 并发，Electron 自带的 Node 24 在真实语料上超过堆上限后 SIGABRT。版本号又只有全局一个，改任一后端的解析语义都会让所有后端重算。需要让单文件峰值与文件大小解耦，并把失效范围收到对应运行时。

## 决定

- 超过 4MB 的 transcript 用同一 fd 两遍流式读取：第一遍只保留紧凑视图图，第二遍按文件顺序消费；`collectText` 通过 `UnitCollector` 直接生成截断后的轻量 unit，不再累计完整 items，并与详情路径 `extractUnits` 使用同一套 unit 构造与替换规则（新 recap 替换任意位置的旧 recap，即使新 recap 规范化后为空；被替换的旧 unit 不计入 dropped，缺位不回填）。Codex 在 fold/alias 合并后再收集 unit。详情读取与超过 4MB 的追加也回退到同一流式路径；单行超过 16MB 丢弃、记日志并计入共享降级计数。不做断点续算。
- 搜索文本有每会话与全局两层预算：每会话 `MAX_SESSION_UNIT_CHARS=1_000_000` / `MAX_SESSION_UNITS=10_000`，全局投影 `MAX_PROJECTION_UNIT_CHARS=32_000_000` / `MAX_PROJECTION_UNITS=200_000`。超限保留整 unit 的 head 前缀与滚动 tail 后缀（保序、不回填、按实际丢弃计数），记录 `unitsTruncated`/`unitsDropped` 并持久化；加载与多会话插入都按剩余全局预算裁剪，但不驱逐已加载会话；隐藏项目时移除文本并清理标记。`degraded` 从投影现状派生，重启后仍能反映截断；搜索结果按会话暴露 `searchTruncated`，索引状态带 `degraded`。
- 详情与旁路读取统一走 fd 快照与流式行读取：快照身份包含 inode/dev/nlink 与 ctime，能识别同尺寸改写并恢复 mtime；活跃文件追加可继续读取，截断、inode 替换与改写被拒绝。详情解析遇到 `TranscriptChangedError` 重新 stat 并重试一次；`resolveForkPoint` 两遍共享成功 JSON 行计数与长行计数，错误或并发变化返回 `undefined`；`transcriptEdits`、`aggregateTranscript`、`parentScan` 在失败时按原契约回退，超 16MB 行记日志跳过。详情增量缓存用 `CompactViewRows.clone()` 代替展开整张 Map。
- `READ_MODEL_VERSION` 只表示持久化结构与校验规则（当前 11）；每个后端在注册表声明解析语义版本 `PARSER_VERSION`（当前 Claude Code=2、Codex=3）。新鲜判定为 `mtime:size` 加 parserVersion。解析输出变化只 bump 对应后端；持久化形状变化才 bump 全局版本。v7/v9 投影按 `parserVersion=0` 的陈旧条目加载，v10 加载为陈旧条目，首次 Pass 1 有界全量重算且不复用旧 units；未知或损坏版本重建。
- 解析后确认不是会话的 transcript（子线程、仅命令、无会话头的旧 rollout）把否定结论连同 `mtime:size`、后端与 parserVersion 持久化在 `ignored`，与 `sessions` 共用新鲜度规则；文件或 parserVersion 变化、删除或移动时清理并重算。只把结论存在内存会让每次热启动重新解析全部被忽略文件，无会话头的 rollout 还会按解析失败反复重试，读模型投影因此不完整。
- Codex `history_base` 前缀按 head 加切点前 tail 的有界窗口读取，压缩文件流式解压到切点即停，超界上报 `truncated`。
- 解析 worker（含费用索引器）带 V8 堆 `resourceLimits`。内容超限只拒该 job 并按文件退避：费用索引器在进程内按 `source+path+mtime/ctime/size/ino/schemaVersion` 跳过该文件直到签名变化，期间不进 pending、计入 `unreadableFiles` 并在 `lastError` 报 `costs_source_content_limit`；读模型按会话字节 key 放弃。两者都不计入基础设施故障、不禁用池、不回退主线程，替换 worker 后继续服务。
- 启动时先让读模型完成首次摘要与正文 pass，回收空闲解析 worker 后再启动费用索引器，避免两套解析池叠加峰值；这取代了 [费用索引器启动即预热](2026-11-28-costs-warm-start.md) 中“监听后固定 5 秒直接拉起”的时序，预热本身不变。
- 新增 `read-model:bench` 基准，显式设置 `projectVisibility: "all"`，分别记录 Node 与 Electron 的单文件两档、冷重建耗时、热启动、持久化文件大小、unit 统计与子进程 maxRSS，并与同机基线比较墙钟倍率；`dense` 档用高文本密度多会话语料覆盖搜索文本上限与单文件 ≤200MB RSS。

## 考虑过的方案

- **断点续算 / 任务级 checkpoint**：崩溃根因是单文件峰值，续算不能避免崩溃，只保留现有的按文件新鲜度与字节检查点。
- **降低并发掩盖峰值**：限制 worker 数量会拖慢冷重建，且单文件仍可能超限；保留 8 并发，先修单文件。
- **继续全局版本号**：每次改一个后端语义都重算全部语料；改为每后端版本后只失效不匹配的后端。
- **旧投影全部当作新鲜**：无法证明旧解析输出与当前一致；全部当陈旧重算一次，但条目先保留让列表立即可用。
- **费用索引器仍固定 5 秒后启动**：与读模型首次重建叠加 worker，合并启动峰值超预算；改为等首次 pass 完成并回收空闲 worker 后再启动。

## 代价

- 大文件需要两遍读取和两遍 JSON.parse，冷重建墙钟略有增加；4MB 以下仍走单遍，避免小文件付双倍 CPU。
- 超过 16MB 的单行被跳过并计入降级，不再是无限支持的数据范围。
- v7/v9 投影升级后的首次启动仍要全量重算一次；之后按后端版本增量。
- `resourceLimits` 只约束 V8 堆，不约束 native / 外部内存，仍依赖流式解析作为主修复。
- 搜索文本截断后中段不可搜；每会话与全局预算只裁剪搜索副本，不影响会话列表、详情或完整性标志。
- 旁路读取超过 16MB 的单行会被跳过并记日志，行为与索引解析对齐，不再保证支持任意大单行。

## 验证

- 流式等价、rewind/branch/compact/goal/title、损坏行、快照竞态与 1MB 单行测试；96MB/205MB 高文本密度与 50MB 合成文件在 128MB 堆内 `collectText=false/true` 解析通过，正文 4 倍增长峰值有界，单 16MB 行与 40MB 文件的 fork/changes/subagents 旁路在 128MB 堆内通过；Codex >8MB history_base fork 索引与详情有界且上报 `truncated`。
- 搜索 unit 与详情等价（含拆分 assistant、纯 thinking/tool、compaction 占位、Codex alias/跨项合并）、recap 替换、单位/字符上限与全局预算、截断持久化重启/隐藏清理、`degraded`/`searchTruncated` 均有测试；旁路覆盖读取期间 append、同尺寸改写恢复 mtime、截断、>16MB 行与错误回退；详情流式 >16MB 行输出告警并计入共享降级计数。
- 版本迁移测试覆盖 v7/v9/v10 全量陈旧重算、未知版本重建；否定结论测试覆盖重启零解析、文件变化/parserVersion 变化重算、删除清理与坏条目丢弃。
- Electron Node 24 与 Node 26 上验证内容 OOM 只拒绝该 job、池不禁用、后续文件正常、cost 任务不回退主线程；费用索引器对内容超限文件按签名跳过且 watchdog 不重试，签名变化后重新索引。
- 真实语料与 dense 档基准（同机 Node 26 与 Electron Node 24）对比 Phase 0：单文件两档 RSS 在 200MB 以内；冷重建 Node 峰值在 1.5GB 硬上限内、Electron 在 2GB 硬上限内；热启动无变化字节时不再提交 index job；dense 档记录多会话冷/热启动、持久化文件大小与 unit 截断统计；合并启动在真实 v9 投影升级加 costs warm start 场景下峰值有界。具体数值记录在验收证据中，不写入当前行为文档。
