# 角色入口按三态开关分流，兼容旧单进程

Status: accepted (2027-01-01)
这不是现状依据；当前行为见 [OPERATIONS.md](../OPERATIONS.md#监督模式supervisor-与-api) 与 [DEVELOPMENT.md](../DEVELOPMENT.md#p2a-角色入口与-f2a-开关)。

## 问题

同一份可执行入口既要能跑旧的单进程（legacy），也要能跑监督模式的 Supervisor 与 API 子进程；现有桌面壳、CLI、服务定义与便携启动器都按固定命令行拉起 server，升级过程中新旧版本会混跑。入口必须默认保持旧行为，同时允许显式启用新形态、拒绝非法配置，并让 `--role=supervisor` 在旧形态下可安全启动。

## 决定

- 角色由参数与开关共同决定：`--role=supervisor|api|runner` 显式指定角色，不带 `--role` 时按 `HERMIT_SUPERVISOR` 三态分流（`1/true` 开、`0/false` 关、未设/空 auto——`state-migration.json` 已 committed 或存在有效 `runtime/supervisor.json` 才启用，否则 legacy）。
- `HERMIT_SUPERVISOR` 默认未设即 auto，因此当前默认关、走旧单进程；`--role=supervisor` 与不带 `--role` 共用同一套三态分流，F2a 关闭时同样回退 legacy 而不是报错。
- 非法开关值按关处理并记 `feature_flag_invalid`（同值一次，值截断，不记敏感内容）；F2a 开而 F1（`HERMIT_RUNNER_STORAGE`）关以 `feature_flags_invalid` 拒绝启动。`--role=api`/`runner` 需要 `HERMIT_SUPERVISED=1`，`runner` 在 P2a 返回 `role_not_implemented`，未知/空角色拒绝。
- `--handoff-candidate` 在确定 Supervisor 入口后生效，P2a 仅打印提示并退出，不写状态、不监听、不拉子进程；真正交接由后续阶段启用。

## 考虑过的方案

- **默认开启新形态，保留开关关闭**：升级中的旧壳、旧 CLI 与旧服务定义没有准备好处理双进程与角色进程，默认开会在混跑窗口造成无法回退的破坏；先以开关灰度，待迁移与性能检查点齐备再改默认（见 [F2a 默认关](2027-01-01-f2a-default-off.md)）。
- **拆成两个可执行入口**：需要新增发布文件、打包与启动器分支，旧壳/服务定义仍指向旧入口；同入口分流不扩大产物形态，也便于旧壳按原命令行拉起。
- **角色由环境变量单独控制**：显式参数更适合 Supervisor 拉起 API 子进程与排查，环境变量只用来标记受监督上下文（`HERMIT_SUPERVISED=1`）与内部通道参数。

## 代价

- 同一入口内长期保留两套启动路径，测试与文档必须覆盖三态组合；非法值只降级为 legacy 而不是硬失败，可能掩盖配置错误（靠日志事件提示）。
- auto 依赖状态目录里的迁移/监督状态文件，旧状态目录与全新目录的行为需要分别验证。

## 验证

- `server/src/roles/entry-dispatch.test.ts`、`server/src/supervisor/flag.test.ts`、`server/src/supervisor/skeleton.test.ts` 覆盖参数解析、三态分流、非法值、F2a/F1 组合拒绝与 `--handoff-candidate` 退出。
- 便携场景 7 与 `HERMIT_SUPERVISOR=0` 关闭回归见 [VERIFY.md](../VERIFY.md#p2a-监督模式supervisor-写权-旧壳过渡)。
