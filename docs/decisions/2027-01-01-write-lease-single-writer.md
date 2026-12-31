# 持久化写权限收敛为 Supervisor 裁决的 writeLease

Status: accepted (2027-01-01)
这不是现状依据；当前行为见 [OPERATIONS.md](../OPERATIONS.md#监督模式supervisor-与-api)。

## 问题

拆出可替换的 API 子进程后，同一状态目录可能出现新旧 API 并存（重启、接管、残留进程、试运行实例）。若两个进程同时写 app-state、SQLite/outbox、run spool 或审计，就会出现互相覆盖与分叉；仅靠进程退出时序或文件锁无法覆盖崩溃与失联窗口，也无法在端口上对外解释为什么写请求被拒。

## 决定

- Supervisor 维护唯一 `writeLease` 状态机（`free`/`granted`/`held`/`releasing`），用递增 epoch 与 fencing 拒绝过期持有者（`not_holder`/`not_activated`/`stale_epoch`）；只有 `held` 的激活 API 可以写持久化数据、接受新 WS 与执行写操作。
- 激活与排空都走显式控制面握手：`api.grantWrite{epoch}` → API 重载/激活 → `api.activateWriter{epoch}`；排空先停写资源、flush 审计队列、`api.releaseWrite{epoch}`，再由 Supervisor 推进 epoch 并授予新 API。
- 无写权或 draining 的 API 在 HTTP/WS 写权门统一拒绝（读与只读 WS 白名单除外），不自行降级为「尽量写」；失联时 API 立即丢弃本地 grant 窗口与审计队列并进入只读，按分类等待有界重连或退出。
- 崩溃与接管按恢复表派生动作（`keep_held`/`resume_releasing`/`resume_granted`/`regrant_active`/`start_new_api`），不对存活 holder 无条件重启或强抢；身份不匹配的进程绝不发信号。

## 考虑过的方案

- **只靠文件锁**：锁只能串行化单次写入，无法表达「整个进程是否有写权」、epoch 与排空顺序，也不能阻止无写权 API 继续服务写请求。
- **API 之间互相转让**：崩溃/半死 API 无法参与握手，且多个 API 各自判断谁是写者会分叉；由不随 API 重启的 Supervisor 裁决更可靠。
- **一律单写者即单进程**：与稳定的公共端口和可替换 API 目标冲突，等于放弃 Supervisor 架构。

## 代价

- 每次接管/重启都有短暂只读窗口与 503（`api_draining`/`api_not_writer`），活跃写请求可能被拒后由客户端重试；切换 epoch 的边界必须靠测试与故障注入守住。
- 审计、诊断与 spool 清理都需区分「有写权」与「trial/失权」，实现面比单进程大。
- Supervisor 状态文件成为新的权威来源，任何误写或陈旧状态都可能阻塞启动，需要严格的写者与恢复校验。

## 验证

- `server/src/supervisor/write-lease.test.ts`、`writer-gate.test.ts`、`recovery.test.ts`、`api-lifecycle.test.ts`、`roles/supervised-api.test.ts` 覆盖状态机、fencing、恢复表、重连与 trial 只读。
- 双进程故障注入与多副本多轮稳定性见 [VERIFY.md](../VERIFY.md#p2a-监督模式supervisor-写权-旧壳过渡)。
