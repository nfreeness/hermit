# Supervisor 作为稳定控制面，业务进程可替换

Status: accepted (2027-01-01)
这不是现状依据；当前行为见 [OPERATIONS.md](../OPERATIONS.md#监督模式supervisor-与-api)。

## 问题

单进程 server 重启或切换二进制时，公共端口、实例所有权、鉴权运行态与运行中会话状态同时消失；桌面壳和远程客户端只能靠重连与重启等待恢复，也无法在不打断既有连接的前提下切换/升级承载业务的进程。直接把业务与生命周期控制耦在同一个进程里，会让「重启业务」和「停掉服务」变成同一件事。

## 决定

- 拆成 Supervisor 与 API 两个进程：Supervisor 持有公共端口、`instance.lock`、鉴权运行态、`audit.log` 与写权裁决；API 子进程承载全部业务路由、WS、run/终端执行与读模型，并可被替换/重启。P2a 的 Runner 域仍内嵌在 API，不单独成进程。
- Supervisor 经认证内部通道（HMAC 握手、Unix socket）管理 API 的生命周期、安全状态下发、写权与审计转交；公共流量由 Supervisor 原样转发到当前激活 API 的内部 socket，并剥离客户端可伪造的内部头、注入真实连接元数据。
- 内部通道与状态文件遵循单一权威：`runtime/supervisor.json` 只由 Supervisor 写，先写它再 reconcile `server.json`；API 在无写权或失联时只读并 fail-closed，不自行扩大权限或刷新安全状态。
- 写权以租约形式独占（见 [writeLease 单写者](2027-01-01-write-lease-single-writer.md)），API 崩溃后由 Supervisor 按恢复表接管或重启，端口保持可用。

## 考虑过的方案

- **单进程内热重启模块**：共享内存里的状态与原生句柄无法完整快照，崩溃边界仍等于整个进程，无法做到 API 替换而端口不断。
- **外部看门狗进程单独管理 server**：需要再造一套实例声明与鉴权转发规则，与桌面壳/CLI 现有附着契约冲突；把控制面放进同一可执行文件的不同角色，可复用现有 process 身份与发布产物。
- **每个 Runner 也独立进程（P2a 即做）**：跨进程执行与终端状态迁移成本高，先把进程边界放在 API 一处，Runner 进程化留给后续阶段。

## 代价

- 多一层进程与内部 IPC：启动/停止、日志与诊断都需按角色区分，故障模式更多（API 失联、内部通道断连、Supervisor 崩溃后的重连）。
- 写操作必须经过写权与 fencing，排空与切换路径比单进程复杂；旧壳/旧快照对角色进程的识别存在已知差异。
- 过渡期内存在旧单进程（legacy）与监督双进程两种形态，需要保持两者对外契约一致，直到默认切换完成。

## 验证

- 入口分流、启动仲裁、health/stop 直答、转发头剥离与真实来源、安全状态首刷与防抖、写权状态机与恢复表、API 失联重连、trial 只读由 `server/src/supervisor/*.test.ts`、`server/src/ipc/*.test.ts`、`server/src/roles/*.test.ts`、`server/src/security/state.test.ts` 覆盖。
- 真实进程故障注入（kill API、kill Supervisor、接管、残留清理）与便携场景 7 见 [VERIFY.md](../VERIFY.md#p2a-监督模式supervisor-写权-旧壳过渡) 与 [OPERATIONS.md](../OPERATIONS.md#监督模式supervisor-与-api)。
