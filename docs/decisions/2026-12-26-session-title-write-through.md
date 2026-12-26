# 会话重命名写穿与标题覆盖

Status: accepted (2026-12-26)
这不是现状依据；当前行为见 [ARCHITECTURE.md § 6. 会话读取](../ARCHITECTURE.md#6-会话读取)。

## 问题

`PATCH /sessions/:id` 成功只调用原生改名并让读模型失效重解析，读模型在 100–500ms 后才跟上。在这个窗口内 `/sessions`、`/sessions/changes`、详情与尾帧仍可能返回旧标题，乐观确认后侧边栏会闪回旧标题；Codex 的池模式详情直接解析 rollout，不叠加 `session_index.jsonl` 的运行时名称，且索引没有 watcher，原生改名后列表与详情都靠下一次全量解析。直接让读路由等重解析会阻塞交互，把标题复制进 app-state 又会形成双事实源，外部改名和重启后照旧漂移。

## 决定

- **按会话串行写穿**：PATCH 校验并按会话 FIFO 排队，原生改名成功后在主线程同步写穿读模型快照并立刻广播 metadata（`{ reparse: false }`）；改名失败或只读拒绝按原错误返回，不写覆盖。随后异步 stat 实际写入文件绑定 key，并让重解析收敛；Codex 改名成功后另强制刷新一次名称索引。
- **数值 key 与解析 watermark**：文件 key 统一解析为 `{mtimeMs, size}` 按 mtime、size 比较，避免字符串字典序把旧文件判新。每会话 watermark 只由被接受的全量解析推进；apply 与 stat 都不推进，清覆盖也不清 watermark，删除或重置投影才一起清。
- **覆盖与迟到解析裁决**：覆盖记录目标标题、单调 token、apply 时 `baseKey`、stat 后的 `writeKey` 与 `appliedAt`。Claude 直接替换快照与尾投影标题；解析结果按 watermark 与覆盖状态裁决，迟到旧字节被忽略并补 dirty 重试，确认、外部更新或 `writeKey` 之后的新文件采用文件标题并清覆盖；`writeKey` 未就绪或 stat 失败时靠标题匹配收敛，最长 30s TTL 后强制回落文件标题并重 dirty。读写日志只记会话、后端与原因，不记标题正文。
- **Codex 内存名称快照与读时叠加**：`session_index.jsonl` 改为单飞异步刷新进内存快照（热路径无同步 fs），由启动、watcher、改名成功与节流热读调度；变化经注入回调只广播 metadata。读出口用纯函数把覆盖、运行时名称与索引 key 叠加到 rollout 基准标题上：名称匹配确认、索引 key 晚于写入证据视为外部更新、证据缺失不早清、TTL 到期回落；名称生成路径在生成前后强制新鲜读索引，避免模型标题覆盖手动改名。
- **池详情带显示标题**：主线程按同一解析器算出 `displayTitle` 传入交互 worker，worker 只覆写 payload 的 `summary.title`，不做主线程缓冲、解压或重写；`displayTitle` 进入 ETag 指纹与任务去重键，使预检、流式头与最终 ETag 随标题变化，不会对换标题后的请求返回 304 或复用旧任务。
- **客户端不改队列**：现有乐观队列、sticky 覆盖与回滚逻辑保持，只用服务端响应实际写入的标题确认。

## 考虑过的方案

- **把运行时标题复制进 app-state**：读写快，但引入双事实源，外部改名、重启或原生索引修复后都会漂移，否决。
- **PATCH 内同步全量重解析**：实现直接，却在请求路径上解析转录并阻塞主线程，且仍可能与其他读交错返回旧快照，否决。
- **只靠客户端 sticky 或缩短防抖**：其他窗口、刷新与非 UI 客户端仍读旧标题，缩短防抖也只是把窗口变小，否决。
- **让 stat 推进 watermark**：stat 独立于解析结果，可能把旧解析当成已确认或产生 key 与标题错配，否决。
- **保留热路径同步 stat/read，或为主线程读索引加边界例外**：会把磁盘延迟带回请求与广播路径，也绕过既有的主线程同步调用边界，否决。
- **主线程解压/改写池详情流**：会重新引入主线程缓冲与帧大小/背压分叉，改为 worker 只改 summary 标题，否决。

## 代价

- 覆盖与 watermark 只在内存，进程重启后以文件与索引的持久内容为准；覆盖确认前若进程退出，重启读到的是原生写入后的文件。
- `writeKey` 未就绪或 stat 失败时最多显示 30s 的覆盖标题，之后回落文件标题；期间若发生外部改名，靠名称匹配或索引 key 证据尽早清除。
- 标题确认与外部更新通过 metadata 广播通知，客户端需要一次重新读取；Codex 名称快照最多滞后一个节流间隔或 watcher 事件。
- 池详情 ETag 与去重键包含 `displayTitle`，标题变化必然重新生成响应，即使转录快照未变。

## 验证

- 单测：`server/src/read-model/title-write-through.test.ts`（覆盖 apply 同步、数值 key、迟到/并发解析裁决、stat 失败、TTL、remove/reset、持久化重载）；`server/src/codex/rollout/names.test.ts`、`display-title.test.ts`、`server/src/codex/watch.test.ts`、`title.test.ts`；`server/src/http/session-rename-write-through.test.ts`（真实读模型、真实 Claude SDK 改名、假 Codex RPC 写索引、池详情 displayTitle/gzip/ETag/304、FIFO 并发与失败回退）；`server/src/transcript/interactive-stream.test.ts`、`interactive-pool.test.ts`、`detail-etag.test.ts` 与 `tests/unit/optimisticSessionMutations.test.ts`。
- 沙箱 e2e：`tests/e2e/sidebar-rename-sync.spec.ts` 覆盖双击改名后双窗口不闪回旧标题、PATCH 后立即读取与刷新、失败回滚、快速连续改名收敛、Codex 临时索引写入/外部覆盖/删除回落及池详情。
- 全量：`pnpm verify` 与相关测试命令结果见本分支实现报告；真实 UI 人工走查、真实 Codex app-server 改名与性能门禁由独立验证会话执行。
