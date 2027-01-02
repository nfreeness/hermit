# 开发与测试

## 1. 环境

- Node.js 24.24（仅 24.x，与 Electron 内置 Node 对齐；版本见 `.node-version`）
- pnpm
- 至少一个已接入的运行时已安装并登录（Claude Code CLI 或 Codex，终端里能直接运行）
- macOS / Linux；Windows 的 PTY 支持未验证

## 2. 常用命令

```bash
pnpm install
pnpm verify             # 提交前全量检查（CI 按同样契约拆分并行执行）
pnpm typecheck          # 全仓类型检查（packages/platform / server / web / desktop / tests）
pnpm build              # web 生产构建
pnpm test:unit          # tests/unit 单测
pnpm test:server        # server 单测
pnpm -C <pkg> typecheck # 单包类型检查（web 用 pnpm -C web exec tsc --noEmit；packages 可用 pnpm -C packages/runtime typecheck、pnpm -C packages/platform typecheck）
pnpm check              # Biome 格式与 lint（改代码后必跑）
pnpm check:docs         # Markdown 相对链接与标题锚点
pnpm check:css          # CSS 未引用选择器/变量（严格，失败退出）
pnpm deadcode           # 未使用的文件、导出与依赖（knip）
pnpm -C server costs:bench --tier smoke  # 费用账本冷启动/增量/查询基准（合成语料）
pnpm check:i18n         # 校验 web 与 @hermit/export 三语 catalog
pnpm -C packages/export build:assets  # 重新生成导出包文案/catalog/CSS 模块
pnpm -C packages/export check:assets  # 校验导出包生成物存在且与源一致
pnpm audit:css          # 同 check:css，只报告不失败
pnpm format             # 自动格式化
pnpm runtime:verify     # 真实便携归档隔离验收（1-8；可 --scenarios=1,2,5 --archive <tar.gz|zip> --json[=<path>] --real-service；1-4 生命周期/升级，5 GC/cleanup，6 服务隔离 fake manager，7 F2a Supervisor 入口与关闭回归，8 F4a 角色布局安装/运行期身份/升级与关闭回归，--real-service 追加一次隔离真实 LaunchAgent）
pnpm runtime:verify-service --real-service  # 真实 macOS LaunchAgent 隔离验收（临时 home+哈希 label+临时 LaunchAgents 目录；默认拒绝）
pnpm dev                # 检查依赖后启动 server :8788 + vite :5173 + 桌面窗口
pnpm dev --takeover     # 先停掉本仓库残留的 dev 环境再启动（hmdev 默认带上）
pnpm dev --slot 2       # worktree 端口撞槽时换一套端口（状态仍属于该 worktree）
HERMIT_NO_DESKTOP=1 pnpm dev   # 只起 server + vite（无窗口环境）
pnpm dev:fast           # 只起 server watch + vite，不拉桌面窗口

`pnpm dev` / `pnpm dev:fast` 启动前会检查 `node_modules` 与 `pnpm-lock.yaml` 是否一致、各工作区的 `workspace:*` 依赖是否已链接；拉取新增 workspace 依赖的提交后不重新安装会被直接拦下，按提示跑 `pnpm install --frozen-lockfile`。

pnpm perf:gate          # 本地/发版前手动跑与 nightly 同一组性能门禁（需干净 checkout；不算 PR 合并门禁）
pnpm perf:build         # 观察构建（性能门禁前置）
pnpm perf:renderer --enforce --mode ci
pnpm perf:ledger --check --mode ci --out tmp/perf-ledger-ci.json
pnpm perf:mobile --check --mode ci --out tmp/perf-mobile.json
pnpm perf:multi-window --check --mode ci --out tmp/perf-multi-window.json
pnpm perf:soak:smoke    # 短时 soak 门禁冒烟（非 8h 完整 soak）
pnpm perf:desktop-startup --check --mode ci --log ~/.hermit-ai/logs/desktop.log
pnpm perf:desktop-memory --check --mode ci --log ~/.hermit-ai/logs/desktop.log
pnpm perf:desktop-run --mode nightly --out tmp/perf-desktop-nightly.json
pnpm perf:validate
pnpm desktop:verify-lifecycle --app desktop/dist/mac-arm64/Hermit.app --out tmp/desktop-lifecycle-acceptance.json --artifacts artifacts/desktop-lifecycle  # 分离生命周期验收（A–K，假 CLI，隔离 home；--scenarios 默认 A,B,C,D，可选 I,J,K / 单场景 / ALL；先用 pnpm desktop:dist:arm64:fast 构建）
pnpm runtime:stage       # 生成含目标平台 Node 的便携 stage（默认 desktop/stage；固定 Node 与缓存见 OPERATIONS.md）
pnpm runtime:dist        # 从 stage 生成 Hermit-runtime-<version>-<platform>-<arch>.tar.gz|zip

pnpm app:android          # Android App assembleDebug
pnpm app:android:install  # 装到已连接的 adb 设备
pnpm app:apk              # Android App assembleRelease
pnpm app:ios:gen          # 生成 Xcode 工程（XcodeGen）
pnpm app:ios              # iOS 真机 Debug 构建（自动签名）
pnpm app:ios:sim          # iOS 模拟器构建（无签名）
```

原生壳的前置条件（XcodeGen、Android SDK、签名）见 [MOBILE-APP.md](MOBILE-APP.md)。

生产启动与构建见 [OPERATIONS.md](OPERATIONS.md#3-构建与安装)。

开发实例与正式实例默认互不干扰：主仓库的状态在 `~/.hermit-ai-dev`，端口 8788。dev 不会读写正式数据目录；需要另指数据目录时显式设置 `HERMIT_DATA_DIR`。

linked worktree 里的 `pnpm dev` 自动是一个独立实例，不需要手写环境变量：状态在 `<worktree>/tmp/dev-state`，端口按 worktree 路径稳定分配（server `8901–8999`，Vite `5201–5299`），桌面窗口用独立 userData，可以和主仓库或其他 worktree 的 dev 同时运行。这类实例会同时启动 `web/build:watch` 重建 `web/dist`，因为直接访问 server 端口的页面（包括手机）读的是构建产物而不是 Vite 页面；watcher 只做 token 生成和 `vite build --watch`，需要完整校验仍跑 `pnpm -C web build`。两个 worktree 撞到同一槽位时，其中一个用 `pnpm dev --slot <1–99>`（或 `HERMIT_DEV_SLOT`）换一套端口；状态目录仍属于该 worktree，同一 worktree 同时只有一套 dev 环境，重启用 `--takeover` 接管。`PORT` / `HERMIT_WEB_PORT` / `HERMIT_STATE_DIR` 显式设置时优先于自动分配。

每个实例启动后会写 `<状态目录>/instance.json`，给出 worktree、slot、server/Vite 端口、状态目录、token 路径、页面 URL 和隔离的桌面 userData，退出时删除；其他会话和脚本直接读它，不要猜端口或状态目录。两个 worktree 撞到同一槽位时启动会因端口占用退出，用 `--slot` 换一个。

同一状态目录与端口只能有一套 dev 环境。不带 `--takeover` 时，`pnpm dev` 发现同一状态目录的 supervisor（状态目录下的 `supervisor.json`；这是 dev 编排锁，与产品 Supervisor 状态 `runtime/supervisor.json` 分离，dev 不写入/接管/清理后者，仅做自动模式的有效性只读判断）或端口被占用就直接退出并给出提示；`--takeover`（`HERMIT_DEV_TAKEOVER=1` 同义）会先停掉旧的 dev 环境再启动：锁文件给出 supervisor 和它拉起的进程组（记录 pid + 启动时间，按 pid 复用时不会被误杀），发 `SIGTERM` 后最多等约 9 秒（server 自身的关闭上限），端口释放后仍存活的残留（桌面壳不响应 SIGTERM）直接 `SIGKILL`；supervisor 已死、子进程还在的残留按「命令行 + cwd 在本仓库 + 同一 `HERMIT_STATE_DIR`」识别后清理。worktree 或另一个状态目录的 dev 环境不会被碰；端口上认不出的进程会让接管放弃。旧环境里未结束的运行会被中断——另一终端有长任务时用普通 `pnpm dev` 让它拒绝启动。接管依赖 `ps`/`lsof`，Windows 上会直接报错而不是假装成功。状态目录下的 `supervisor.json` 是 dev 编排锁，只由 `scripts/dev-server.mjs` 读写，与运行时 `runtime/` 下的布局无关；与产品侧同名文件的区分见 [OPERATIONS.md](OPERATIONS.md#dev-与正式实例)。

桌面窗口由 dev 脚本在 Vite 就绪后拉起，和打包版是同一个壳。关窗口只是隐藏（macOS/Windows 都收进托盘），server 和 web 继续跑；dev 壳里**退出应用**（Cmd+Q 或托盘「退出」）由 supervisor 停掉 server、web 和窗口本身，打包版退出则只退壳、不动 server。`pnpm desktop:dev` 只开开发壳窗口，不归 supervisor 管，退出只退壳、不停 server，也不弹退出确认；dev 壳托盘不提供「停止本地服务…」。Vite dev 下壳不注册本地 UI handler、preload 不注入 `serverOrigin`，Web 走 Vite proxy；未打包且未设 `HERMIT_DESKTOP_URL` 时走本地 UI 模式（`HERMIT_DESKTOP_UI_DIR` 或 `web/dist`），此时才注入 `APP_ORIGIN`，详见 [DESKTOP-REMOTE.md](DESKTOP-REMOTE.md)。dev 的 server 启动与停止复用产品 F2a 判定：`HERMIT_SUPERVISOR` 开或自动模式命中迁移/有效状态时经 `--role=supervisor` 拉起，停止时经本机 owner `POST /api/server/stop` 由产品 Supervisor 自行收尾；关闭时保持旧单进程，接管与 dev 锁语义不变。

### P2a 角色入口与 F2a 开关

- **隔离测试开关**：默认未设或空为 auto（无 `state-migration.json` 的 `committed` 且无有效 `runtime/supervisor.json` 时走旧单进程）。要试监督模式显式设 `HERMIT_SUPERVISOR=1`（同时可设 `HERMIT_RUNNER_STORAGE=1`，F2a 开而 F1 关会以 `feature_flags_invalid` 拒绝）；要确认旧路径显式 `HERMIT_SUPERVISOR=0`。非法值按关处理并在日志记 `feature_flag_invalid`。隔离运行示例：`HERMIT_STATE_DIR=tmp/f2a-state HERMIT_DATA_DIR=tmp/f2a-data PORT=8892 HERMIT_SUPERVISOR=1 HERMIT_RUNNER_STORAGE=1 pnpm -C server start`；等价的手工入口为 `HERMIT_SUPERVISED=1` 下带 `--role=api` 起 API，普通入口 `--role=supervisor` 与不带 `--role` 共用三态分流。
- **`--handoff-candidate` 骨架**：`--handoff-candidate` 只打印一行提示后退出，不写状态、不监听端口、不拉起子进程；P2b/P2c 才接入真实交接。`--role=supervisor` 在 F2a 关闭时同样走旧单进程（不是错误）。
- **探针运行方式**：验证接管、旧壳附着、首次过渡停止路径（普通停止 `reason:'api'` 与 `intent:'switch'` 的边界）时，使用隔离的 `HERMIT_STATE_DIR`/端口与真实旧包或真实 App，全程不写正式 `~/.hermit-ai`/`~/.claude`/`~/.codex`，探针不调用模型（真实模型回合 0），结束前确认记录的 pid 全部退出并清理临时目录；证据只留在本地 `tmp/`/`artifacts/`，不写入 `docs/`。G1 结论与旧壳已知差异（0.2.4 不识别 `roles/api-main.ts`、无身份目标跳过升级）见 [VERIFY.md](VERIFY.md) 的 P2a 验证项。
- **默认值检查点**：当前 F2a 默认保持关，不做默认值变更。以后把默认改为开之前，必须同时具备：G1 真实旧壳探针通过、`perf:gate` 与桌面启动/内存检查点（含完整 nightly 而非短跑）证据、`pnpm verify` 全绿，并在此次变更里同步更新文档默认值说明；这些证据属于后续批次，不随 P2a 收尾提交。

### P2b 角色布局开关（F4a）

- F4a 默认关；要走角色布局的 stage/归档/安装/升级，构建与安装环境都要一致地设 `HERMIT_ROLE_LAYOUT=1`（如 `HERMIT_ROLE_LAYOUT=1 pnpm runtime:stage --platform=darwin --arch=arm64 --stage-dir=desktop/stage-f4a`，随后 `HERMIT_ROLE_LAYOUT=1 pnpm runtime:dist --platform=darwin --arch=arm64 --stage-dir=desktop/stage-f4a --output-dir=<输出目录> --skip-stage`；安装/升级用同一开关）。产物包含 `roleKeys` 与 `.hermit-release.json`，安装后写发布锚点、`runtime/api/<dir>`、`runtime/web/<key>`、`runtime/roles/{deps,node}`（存在 `runner-main.ts` 时写 `runtime/runner/<dir>`）。
- 启动 F4a 开安装产物时同时设 `HERMIT_SUPERVISOR=1 HERMIT_RUNNER_STORAGE=1 HERMIT_ROLE_LAYOUT=1`（F4a 显式开要求 F2a 解析为 Supervisor，F2a 显式开要求 F1 开，否则 `feature_flags_invalid` 拒绝）；关闭回归用未设/`0` 构建与安装，场景 1–7 的目录树/输出应与旧版一致。F4a 开安装会拒绝不含 `roleKeys` 的归档（`archive_invalid`/`role_manifest_missing`）。F4a 开时发布目录不就地改写：同版本同内容重建（仅 `builtAt` 变化）会得到同名锚点（及含 `builtAt` 的 API 角色目录），因发布清单比较含 `builtAt` 而以 `runtime_dir_conflict` 拒绝，需升版本或先清理旧发布目录（共享 Web/Runner 角色目录仍按内容键复用；F4a 关仍按旧布局覆盖复用）。F4a 关安装过的同版本锚点再以 F4a 开安装同一归档也会在锚点处 `runtime_dir_conflict`（旧锚点无 `.hermit-release.json`）；反向（F4a 开归档在关闭开关下安装）按旧布局成功，不要当作新布局使用。
- 验证：F4a 开/关各构建一份归档并运行 `pnpm runtime:verify --archive <归档> --scenarios=1,2,3,4,5,6,7,8 --json`；场景 8 在 F4a 开归档核对锚点/`.hermit-release.json`/角色目录/链接/单段 `upgrade.json`/重复安装复用、运行期角色身份与角色 API 入口、停止时序、无 `gc.lock`、离线升级共享 Web 目录与新 release 身份及 F4a cleanup dry-run/真实清理（保留新 release/web/共享 roles deps+node），在 F4a 关归档核对旧布局与开启开关时的拒绝行为、F4a 关运行期占位身份与旧命令行。运行期角色身份/`rollbackTarget`/`gc.lock`/trial 清理的集成覆盖在 `server/src/supervisor/role-release.test.ts`（含 F4a 开/关与 `previous.trial`）与 `gc-lock.test.ts`；F4a 角色布局 GC 与 Supervisor 调度覆盖在 `tests/unit/runtimeGcRole.test.ts`、`server/src/supervisor/gc.test.ts`、`gc-integration.test.ts`，清理竞态多副本多轮自测与结果记录按 [VERIFY.md](VERIFY.md) 的 P2b B4 项执行。
- **默认值检查点**：当前 F4a 默认保持关，P2b 不改默认值与环境变量。将来把默认改为开之前，必须同时具备：真实 0.2.4 探针（F4a 新布局 7 场景，含 S5 活锁、残余窗口记录与已附着旧壳/无旧壳在线停止边界）、便携场景 1–8 的 F4a 开/关回归、`perf:gate` 与桌面启动/内存检查点（完整 nightly，不以短跑代替）、`pnpm verify` 全绿证据，并在同次变更同步更新 [OPERATIONS.md](OPERATIONS.md#1-环境变量)、[DESKTOP-REMOTE.md](DESKTOP-REMOTE.md)、[DESKTOP-UPDATE.md](DESKTOP-UPDATE.md) 与 [ARCHITECTURE.md](ARCHITECTURE.md) 的默认值与兼容说明；F2a 默认开前置（见 [P2a 默认值检查点](#p2a-角色入口与-f2a-开关)与 [VERIFY.md](VERIFY.md#p2a-监督模式supervisor-写权-旧壳过渡) 第 12 项）不因 P2b 放宽。验收项见 [VERIFY.md](VERIFY.md#p2a-监督模式supervisor-写权-旧壳过渡) 第 16–17 项。


### P2c Runner 进程开关（F2b）

- **开关与依赖**：`HERMIT_RUNNER_PROCESS`（不是用户设置项，默认关）：`1`/`true` 开，`0`/`false`/空/未设关，解析规则同 F1；非法值按关并在 server 入口记一次 `feature_flag_invalid`。显式开要求 F2a 解析为 Supervisor、F4a 开、F1 开，任一不满足以 `feature_flags_invalid` 拒绝启动且不写状态（`runner_process_requires_supervisor`/`runner_process_requires_role_layout`/`runner_process_requires_runner_storage`，`flags` 为 `HERMIT_RUNNER_PROCESS` 与缺失依赖）；连接顺序按 F2a→F4a→F2b，前级组合错误优先。
- **心跳窗口**：`HERMIT_RUNNER_UNRESPONSIVE_MS`（默认 3000）、`HERMIT_RUNNER_KILL_MS`（默认 10000），正安全整数，非法/缺失回退默认并记一次 `feature_flag_invalid`，不阻止启动。
- **B1 已落地范围**：开关解析与入口链式校验；`supervisor.json` 的 `runners[]`/`nextGeneration`/`outboxPendingReplay`/顶层 `activeExports`·`activeExportsVersion`·`activeExportsUnknown` schema 与旧文件默认值；F4a 角色布局 GC 的 `outboxDrained`/已清扫记录/顶层 `activeExports`/`activeExportsUnknown` 判据；`roles/runner-main.ts` 入口校验与启动顺序骨架（owner.json → 先 bind → hello → 拒绝骨架 `runner_not_implemented`，bind 失败退出码 71）；`runner-spawn.ts` 启动规格与环境（不传 `PORT`/`HOST`）；`activeRelease.runnerDir`；IPC hello 的 Runner 字段校验与二进制帧协议类型；`supervisor/runners.ts` 纯状态机；`runner-rpc/` 方法常量、错误码/类型、写权 fencing 与幂等表；`logging` 角色 `runner` 与诊断导出发现 `runner-*`；`TermErrorCode` 追加 `terminal_unavailable`。B1 不接 Supervisor 调度，不实现 Runner 执行域、API↔Runner RPC、outbox 运行时与终端迁移。
- **隔离验证**：`HERMIT_SUPERVISOR=1 HERMIT_RUNNER_STORAGE=1 HERMIT_ROLE_LAYOUT=1 HERMIT_RUNNER_PROCESS=1` 下检查入口拒绝与启动顺序时使用临时 `HERMIT_STATE_DIR`/`HERMIT_DATA_DIR`、空端口，不写 `~/.hermit-ai`/`~/.claude`/`~/.codex`，不跑真实模型回合；`--role=runner` 单跑需 `HERMIT_SUPERVISED=1`、正整数 `HERMIT_RUNNER_GENERATION` 与 `HERMIT_SUPERVISOR_BOOT_ID`。
- **测试布局（B1 新增）**：`server/src/feature-flags.test.ts`（F2b 解析/依赖链/非法值）、`roles/entry-dispatch.test.ts` 与 `roles/runner-main.test.ts`（入口拒绝矩阵/启动顺序/bind 失败日志与 71/无第二帧）、`supervisor/schema-p2c.test.ts`（新字段往返/旧文件/非法记录）、`supervisor/active-release-runner.test.ts`（`runnerDir`）、`supervisor/runner-spawn.test.ts`（启动命令/env/角色键/失败分类）、`supervisor/runners.test.ts`（代际/状态机/裁剪）、`runner-rpc/runner-rpc.test.ts`（fencing 矩阵/幂等表/常量集合）、`ipc/auth.test.ts` 与 `ipc/protocol.test.ts`（hello 必填字段/二进制帧）、`ipc/paths.test.ts`（runner socket 绑定与回退/管道命名）、`logging/diagnostics-export-role.test.ts`（`runner-*` 导出）、`tests/unit/runtimeGcP2c.test.ts`（GC 新判据与崩溃点/真实产物形状）。
- **默认值检查点（前置）**：当前 F2b 默认保持关。将来启用默认开前，须完成 B2–B4 执行域/outbox/RPC/终端迁移与 G1 停止边界、G2 回退矩阵、便携场景 9、真实 0.2.4 探针、多副本多轮自测与 `perf:gate`/桌面启动内存检查点、`pnpm verify` 全绿，并在同次变更同步文档默认值；F2a/F4a 默认开前置不因 P2c 放宽。


## 3. 测试

### 合并与验证分档

改动按风险分三档，不再为每个改动串行走方案审查、实现、独立验证、代码审查：

- **快车道（默认）**：改动面限于文档与展示层，或单包内不触及其他档位高风险面的局部修复；不按文件数或行数设门槛，不新增依赖，不改协议、schema、配置格式、权限或状态语义。典型是只改 web 展示、文案、样式且不碰共享状态、协议或服务端契约的改动（含随源重新生成的 `packages/export/src/generated/styles.ts`）。单会话完成：按 [AGENTS.md](../AGENTS.md#工作流) 的问题定性修根因，再补最低层回归测试；跑受影响检查并实际操作受影响界面，提交后用 `pnpm merge:local` 合并本地 main。不另开方案审查、独立验证或代码审查。
- **标准档**：新功能、其余 web 行为改动、跨包或共享包改动、需要新增接口/状态但语义明确的改动。实现前在同一会话写 5–15 行方案（范围、不做、验收），实现后补受影响测试和真实运行证据；把任务分支推到远端，用 `pnpm merge:ci` 等托管 CI（按改动范围路由的静态/测试/构建 + e2e）全绿后合并本地 main。默认不另开独立审查；范围或风险判断不清时升级。
- **高风险档**：触及 `packages/protocol/**`、服务端运行/会话/权限/鉴权、transcript/jsonl 解析、读模型与持久化写路径、原生桥、跨模块不变量，或验证基础设施（门禁、CI、hooks、合并脚本、构建与测试配置，以及会跳过 / 放宽已有断言、降低门槛的测试改动）。普通测试的新增或修改跟随被测代码分档，不因 `tests/**` 或 `*.test.*` 路径本身升级。写方案与实现后按 [REVIEW.md](REVIEW.md) 做独立方案审查与代码审查；CI 仍需通过，重型验证按下文分配。
- 快车道中一旦排查发现同类问题涉及共享层或改动超出上述改动面，立即升级到标准/高风险档；不要为了快把跨层问题塞进单文件修复。脚本只拦机器可判定的边界（`merge:local` 用 `scripts/ci-scope.mjs` 拒绝跨包与验证基础设施的 `full`/`mixed`）；「不碰共享状态、协议」等语义判断仍由实现会话自审。
- 同一次修复要补能抓住这一类问题的最低层回归测试；修不好测就写明原因。同类问题第二次出现时，把规则落成脚本、CI 检查或测试，不只补文档。

单台 Mac 与单个 GitHub 账号下的验证分工：

- **本地**：受影响包的检查、真实运行证据；`merge:local` 跑格式、文档、CSS、deadcode、类型、单测、受影响 server 测试 / web 构建、i18n 与发布剥离检查，不跑性能与 e2e。
- **托管 CI**（GitHub 托管的 Ubuntu 与 macOS runner）：PR 与 `merge:ci` / `merge:main` 按改动范围跑静态检查、平台测试、web 构建与 e2e，是标准/高风险档的合并门禁。PR 与合并门禁用同一套路由：e2e 只跑受影响 spec（`scripts/e2e-scope.mjs` 显式映射的叶子功能区），共享层/未知路径回退全量；桌面壳、原生 App、仅服务端/桌面消费的共享包、文档、普通单测与非 e2e 的脚本/工具配置不触发 e2e（`none`）；根与 `web/` 的 `package.json` 改动不改浏览器运行时，也不触发 e2e（依赖变化看 `pnpm-lock.yaml`，未同步时 `--frozen-lockfile` 安装会失败）；nightly `main-full` 再全量兜底一次。
- **自托管 Mac**：只跑定时或手动重型任务（`perf-gate`、`perf-desktop`、`soak`）；PR、普通 dispatch 与合并 CI 不触发自托管，避免排队和抢本机资源。
- 夜间 `main-full` / `flake-watch` 兜底全量与 flake；nightly 变红或超过一个月的 soak 未通过时，发版前必须补跑并修复。

共享层同一时间只保留一个负责会话：协议、会话视图/滚动与尾窗口、读模型与持久化、运行/权限、原生桥等。并行任务先拆层或串行；发现同一问题的多个表现时先合并成一个修复入口，不让多个会话各自出方案。

CI 按行为契约拆成 DAG 并汇总到单一必需检查 `required`（`scripts/ci-required.mjs` 按 `changes` 的范围核对每个 job 的结果，应跑的必须成功、跳过的允许 skipped）：

- `changes`：运行 `scripts/ci-scope.mjs`，输出 `run_typecheck` / `run_unit` / `run_server_tests` / `run_web_build` / `run_e2e` 与 e2e 路由（`e2e-scope.mjs`：`full` 默认 2 片（仓库变量 `E2E_SHARDS` 可调，1–8）、`affected` 1 片、`none`）；`workflow_dispatch` 可传 `base` 指定比对基线（合并门禁传本地 main SHA）。
- `static`：只在 Ubuntu 跑一次 `pnpm check`、`pnpm check:docs`，以及按范围的 `check:css`、`deadcode`、`typecheck`。
- `tests`：`test:unit`、`test:server` 在 Ubuntu、macOS 两个平台跑（都使用 `.node-version` 的 Node 24）；任一平台失败会取消同矩阵其余平台。
- `build`：只在 Ubuntu 跑一次 `lingui extract --clean` catalog 校验、`pnpm -C web run build` 与发布构建剥离检查。
- `e2e`：在 macOS 上等前三个 job 通过后启动；全量按 `E2E_SHARDS` 片并行（默认 2，仓库变量可调 1–8；`playwright test --shard k/N`，给账号级 macOS 并发下的并行分支留余量），PR 与合并门禁按同一套路由只跑受影响 spec，`--grep-invert @quarantine`，失败分片各自上传 `e2e-test-results-<k>`。Playwright 浏览器按 lockfile 缓存。单 spec 调试走独立的 `e2e (single spec)` job，不参与 `required`。
- `pr-title`：PR 标题前缀校验。
- `required`：唯一稳定必需检查；`merge:ci` / `merge:main` 的显式 dispatch 传本地 main SHA 作为 `base`、按同一套路由决定范围，轮询时一旦发现已完成的失败 job，会立即取消该 run 并报失败退出。

`packages/export` 显式归共享运行时包（服务端导出与 web 都消费），不再落入 unknown；`packages/runtime`、`packages/platform`、`packages/web-shell` 是仅服务端/桌面消费的共享包，归 `mixed`（跑服务端测试，不跑 web 构建与 e2e）；纯 CI 配置、根目录脚本（含 dev 启动与检查脚本，e2e 工具链除外）与 `.claude/`、以及 `tests/unit` 这类非 e2e 单测归 `ci` 契约（PR 与合并门禁都不跑服务端测试、web 构建与 e2e，且始终拒绝 `merge:local`；nightly `main-full` 兜底）。`scripts/e2e-server.mjs` / `scripts/e2e-sharded.mjs` 仍归 `full`（改 e2e 工具链要跑全量）。macOS runner 默认走 GitHub 托管的 `macos-latest`（仓库变量 `MACOS_RUNNER` 可覆盖为其他供应商，如 Namespace），job id 与必需检查名不变。性能采样门禁（渲染器/账本/workload/export/mobile/multi-window 与 nightly soak 冒烟）只在固定硬件的自托管 macOS runner 上由 `perf-gate` job 跑：每日定时用 nightly 档，`workflow_dispatch` 显式传 `perf=true` 时用 CI 档；PR 与普通合并 dispatch 都不触发。交互延迟门禁仅墙钟绝对阈值超限时进入同机同轮配对判定（受信任 base 检出与候选各跑 6 个 trial，见 [PERF.md §3](PERF.md#3-分项账本与预算)）；零容忍计数与采集/结构/校验错误不触发配对、直接阻断。每日 `main-full` 不再跑性能采样。完整 8h `perf:soak` 每月 1 号定时或由 `workflow_dispatch` 的 `soak=true` 在自托管 macOS runner 上执行（GitHub 托管 runner 单 job 上限 6 小时），本地用 `pnpm perf:soak`；短时验证用 `pnpm perf:soak:smoke`（跳过漂移，仍检查绝对上限与报告结构）。桌面真实壳门禁在 `.github/workflows/perf-desktop.yml`：每日定时或手动触发，在自托管 macOS runner 上运行，PR 不打标签触发。

```bash
pnpm test:unit          # tests/unit 的纯逻辑单测（Node 原生跑 TS）
node --import ./tests/unit/lingui-setup.mjs --test tests/unit/<file>.test.ts   # 单文件
pnpm test:server        # server 内的 *.test.ts
pnpm typecheck:tests    # tests/ 的类型检查（单测与 e2e 不在子包 tsconfig 里）
pnpm test:e2e           # e2e；自带隔离的 server :8898 + Vite :5174
pnpm test:e2e:changed   # 本地预检：按 main...HEAD 路由跑受影响 spec（full 默认只跑基础 spec，--full 才全量分片；--base 可换基线；--dry-run 只看计划）
pnpm test:e2e:sharded   # 阻塞档全量 e2e 分片并行（默认 4 片，每片独立端口/沙箱/产物目录）
pnpm perf:entry-bytes   # 构建后测量 web 入口/关键 chunk 字节（基线见 tests/perf/perf-entry-baseline.json）
```

测试布局：

- `tests/unit/`：不依赖 server 进程的纯函数与状态机（快捷键注册表、角标集合运算、缓存 core、两阶段绘制、增量尾页合并、`run_resync` 分块组装/错误状态机与服务端累积器/客户端 reducer 共享转移等价 `run-resync.test.ts`、`run_resync` 新字段校验与记录（`runnerGeneration`/`reset`、payload `run.seq` 一致性）`run-resync-fields.test.ts`、协议能力注册表/epoch/31-32-33-64-65 边界与新旧兼容矩阵 `protocol-capabilities.test.ts`、客户端 resync 请求队列并发/优先级/有限重试/目标选择 `run-resync-queue.test.ts`、`frame_chunk` 帧分片重组状态机 `frame-chunks.test.ts`、截断 `hello`/`run_snapshot` 合并 `run-snapshot.test.ts`、client store 消费通道/生产 hooks 渲染/虚拟窗口与 keyed 行窗口/查找数据索引/大文本缓存/入口字节），以及 fast-check 属性用例；W5/W6 另有 `perfBudget.test.ts`（三档预算/缺键/负例）、`perfDesktopMemory.test.ts`（`desktop.log` JSONL 解析/冷却/阈值/周期采样/生命周期行忽略）、`perfDesktopStartup.test.ts`（启动里程碑 JSONL 解析/缺日志/坏行/超限/隐藏窗口提前加载）、`perfDesktopRun.test.ts`（桌面壳运行器、JSONL `logReady`/扫描与门禁接线）、`desktopLog.test.ts`（桌面壳 JSONL 写入/迁移 `.legacy`/级别/轮转/无锁零 I/O）、`clientLog.test.ts`（渲染层日志缓冲/flush/去重/console 包装/WS 窗口合并）、`desktop-startup.test.ts`（启动缓存白名单/损坏/超大与骨架安全边界）、`desktop-startup-flow.test.ts`（隐藏窗口延迟加载/用户关闭不弹回/菜单命令排队/失败重试/server 恢复后重新加载）、`wsTicket.test.ts`（换票单飞/超时/强制作废）；运行时包另有 `runtimePortable.test.ts`（marker/链接/布局/launcher/进程描述符）、`runtimeGc.test.ts`（GC 分类/保护集/引用计数/锁/dry-run/deferred）、`desktopUpgradeIntegration.test.ts`（真实隔离进程切换/回滚/旧 server 兼容）、`serviceLifecycle.test.ts`（服务托管/GC 协同/跨 current 链接的切换）、`hermitCli.test.ts`/`hermitCliCleanup.test.ts`/`hermitCli.integration.test.ts`（CLI 解析、cleanup 隔离与日志脱敏）。
- `server/src/**/*.test.ts`：与实现同目录，覆盖鉴权/Origin、进程登记与回收、run 路由、后台任务、会话分页、增量解析、未读状态与 presence、设置写入等；P2a 另覆盖入口分流与开关（`roles/entry-dispatch.test.ts`、`supervisor/flag.test.ts`）、Supervisor 状态/启动/健康/停止/公共端口（`supervisor/state.test.ts`、`startup.test.ts`、`health.test.ts`、`public-server.test.ts`、`skeleton.test.ts`）、IPC 协议/认证/路径（`ipc/auth.test.ts`、`protocol.test.ts`、`paths.test.ts`）、写权与写权门（`supervisor/write-lease.test.ts`、`writer-gate.test.ts`）、API 生命周期/试运行/恢复表/重连（`supervisor/api-lifecycle.test.ts`、`recovery.test.ts`、`api-spawn.test.ts`、`roles/supervised-api.test.ts`、`control.test.ts`）、安全状态首刷与防抖（`supervisor/security-boot.test.ts`、`security/state.test.ts`）、activeRelease 解析（`supervisor/active-release.test.ts`）以及 token 缓存跨进程同步（`config.token.test.ts`、`logging/index-inject.test.ts` 与 `logging/logger.test.ts` 的角色日志/bindings）；W3 另覆盖后台 worker 车道与取消/队列上限（`costs/worker-lane.test.ts`）、app-state 合批/锁内判定/失败回滚/双进程并发（`state/app-state.test.ts`）、费用 SQLite 页缓存与查询计划（`costs/store/read-budget.test.ts`）、异步命令队列（`process/command-runner.test.ts`）、文件/Git/扩展缓存失效（`http/files-async.test.ts`、`http/git.test.ts`、`extensions/cache.test.ts`、`claude/extension-version.test.ts`、`claude/extensions-provider-cache.test.ts`）以及终端 256KB ring/outbound 背压（`terminal/output-ring.test.ts`、`terminal/outbound-queue.test.ts`、`terminal/terminal-backpressure.test.ts`）；W4 覆盖 `/ws` outbound 队列/合并/硬上限/超大有界分片与共享预算（`ws/outbound.test.ts`）、慢连接两阶段 4003/1013 与 `run_resync` 分块流控/缓冲/恢复及经解析器的消息端到端（`ws/hub-resync.test.ts`、`ws/parse-client-message.test.ts`、协议 v2 开关解析与非法值只记一次 `protocol-flag.test.ts`、真实 WebSocket 下能力协商/`capability_table_v2` 同连接重发/截断与拒绝日志/`reset` 回显（`ws/hub-capabilities-v2.test.ts`）、`/api/meta` 与 `/api/health` 的默认关闭与 v2 字段（`http/protocol-epoch.test.ts`））、分片暂存/共享预算/commit/supersede/error flush（`ws/hub-large-frame.test.ts`）、`hello`/`run_snapshot` 回放预算（`ws/hub-snapshot.test.ts`）、真实 WebSocket 溢出重连恢复与默认 4 MiB 上限下超大 `hello` 的有界发送/旧客户端兼容/3 并发 `resync_busy`（`ws/hub-resync-ws.test.ts`）、真实 WebSocket 超大单帧与 >64 MiB 聚合帧分片重组/重连不循环（`ws/hub-large-frame-ws.test.ts`）、RunManager 帧回放预算/多 run 分摊/`startRunResync` 完整回归（`agent/run-snapshot-wire.test.ts`）、run spool 溢写/压缩/上限/写失败/孤立清理/边界 seq/待写字节记账/分块写/worker 崩溃重建与故障期关闭删除/恢复清扫/同 id 复用（`agent/run-spool.test.ts`）、队列 shutdown 落盘（`agent/run-manager.test.ts`）以及 RunManager 溢写 resync/draft 与跨 EVENT_LIMIT/受控终止/清理（`agent/run-manager-spool.test.ts`）。费用冷启动/增量/查询基准用 `pnpm -C server costs:bench --tier smoke`；W4 的 `sessions_changed` 窗口放大与 delta 合并基准结论见 [PERF.md](PERF.md)。
- `tests/e2e/`：Playwright；默认自带隔离的 server + Vite，不需要先跑 `pnpm dev`。`tests/e2e/transcript-virtual.spec.ts` 通过拦截会话详情造 >80 行的合成转录，覆盖转录行 DOM 虚拟化的窗口/overscan/行高/锚定/折叠/查找/导航/跨行复制/手机端；`tests/e2e/ws-resync.spec.ts` 用 `routeWebSocket` 改写截断 `hello`/`run_snapshot` 并应答 `run_resync`，覆盖连接不重连、「+」保持可用、只请求当前查看会话 run、并发上限 2、切换会话与双窗口各自同步、commit 后 items 显示及分片重组/非法分片丢弃；`tests/e2e/diagnostics-log.spec.ts` 验证页面 `console.error` 上报后可通过 `/api/diagnostics/logs?source=client&level=warn` 查到带同一 per-tab `clientId` 的记录；其余会话/滚动/折叠/搜索/移动端 spec 作为两套 shell 的回归。

e2e 默认在 `tmp/e2e-sandbox` 里起一套隔离环境：server 用 `:8898`，Vite 用 `:5174`（`strictPort`，端口被占直接失败而不是漂移），每次运行前清空；分片运行时每片使用独立端口（从 :8890 / :5180 起依次递增，避开单跑 e2e 的 :8898 / :5174 与 worktree dev 的 8901–8999 / 5201–5299）和目录（`tmp/e2e-sandbox-shard-<n>`、`tmp/e2e-results-shard-<n>`（含该片的 `flaky.txt`），Vite 缓存也在 `tmp/vite-cache-shard-<n>`），`HERMIT_E2E_SHARDS` 改片数，`HERMIT_E2E_API_PORT` / `HERMIT_E2E_WEB_PORT` 改起始端口。沙箱路径由 `HERMIT_E2E_SANDBOX_DIR` 覆盖，仍必须位于仓库 `tmp/` 下。Hermit 自己的配置、状态、附件、令牌和会话语料都在沙箱内。会话不是从本机复制的：`tests/e2e/corpus.ts` 生成一份确定性语料（项目、compact 边界、目标已达成、子代理、长消息、分页长会话、超尾窗口的分页时间线等），`CLAUDE_CONFIG_DIR` 指向它；`tests/e2e/codex-corpus.ts` 生成一份 Codex rollout（一个已完成回合、一次已回答的 `request_user_input`），`CODEX_HOME` 指向沙箱。所以干净检出和 CI 跑的断言与开发者本机完全一致，也不会读写 `~/.claude` 或 `~/.codex`。项目列表与置顶/归档状态同样由生成器写入。偏好（详细程度、外观、快捷键、上次权限模式等）**不复制**，从默认值开始——用例改偏好只影响沙箱。语言、外观、详细程度、通知、数字键目标是设备级：用例用 `page.addInitScript` 在页面启动前写设备 store（`tests/e2e/display.ts`），Playwright 每个 test 一个新 context，所以设备状态天然隔离，不需要服务端 PATCH 恢复。跑完可以直接删 `tmp/e2e-sandbox`；沙箱目录必须位于仓库 `tmp/` 下，指到别处（比如 `~/.hermit-ai`）会直接拒绝启动。

想对已经在跑的实例跑测试时，设置 `HERMIT_URL`（例如 `HERMIT_URL=http://127.0.0.1:5173 pnpm test:e2e`，指向 `pnpm dev` 的 Vite），此时不再启动沙箱，也不再生成语料。令牌优先用 `HERMIT_E2E_TOKEN`，否则按端口从 `~/.hermit-ai-dev/token` / `~/.hermit-ai/token` 里找。注意这条路径会让用例直接写该实例的偏好，用例也会按该实例的真实会话查找目标，缺少某种形状时会 `test.skip`。

语料要改形状时，改 `tests/e2e/corpus.ts` 并同步本节的语料说明；固定会话 id 是 spec 的契约，新增形状优先加会话，不要改已有 id 的语义。用例不应退回「读本机碰运气」：需要新形状就在语料里造，`test.skip` 只作为生成器缺数据的兜底，CI 上应保持 0 skip。

全量 e2e 单进程串行约 13–15 分钟（空闲机器）；阻塞档（排除 `@quarantine`）默认分 4 片并行，空闲约 4–5 分钟，机器有其他重负载时可能到 10 分钟以上且时序用例会抖动（合并门禁用与 CI 相同的一次重试，单跑仍不重试）。多片并行时若有分片未通过，脚本会等所有分片结束后把失败用例逐片串行复跑确认，串行仍失败才阻塞（并发争用造成的假阴性由这一步兜住）：

```bash
pnpm test:e2e:sharded
pnpm test:e2e:sharded --shards 2
pnpm test:e2e tests/e2e/scroll-position.spec.ts   # 只调一条用例：独立沙箱直接跑
```

分片各起一套 server/Vite/Chromium，必须单独占用端口；不要和 `pnpm dev` 或其他分片跑撞同一组端口，脚本拒绝带 `HERMIT_URL` 运行。需要在托管 runner 上复核单 spec 时仍可 `gh workflow run CI --ref <branch> -f spec=tests/e2e/scroll-position.spec.ts`（`spec` 非空时静态/平台测试/构建跳过，job 名为 `e2e (single spec)`，不受 `required` 汇总影响）。

e2e 的环境是钉死的：Playwright 自带 Chromium（版本跟 lockfile，本地和 CI 用同一构建）、`timezoneId: 'UTC'`、`deviceScaleFactor: 1`、`reducedMotion: 'reduce'`。reduced motion 会把 `--motion-fast/base/enter` 归零、把跳转改成瞬时写入，动画窗口不再参与断言；专门验证平滑滚动分支的用例自己切到 `no-preference`。本地预检直接 `pnpm test:e2e`（不重试，比 CI 更严格）；要连重试行为一起复现 CI 才用 `CI=1 pnpm test:e2e`（合并门禁的分片 e2e 置 `CI=1`，与 CI 同档）。合并前想先按路由筛一遍用 `pnpm test:e2e:changed`（复用 `e2e-scope` 路由；`affected` 跑受影响 spec + 基础 spec，共享层/未知路径默认只跑基础 spec，`--full` 才走全量分片）；它不挂进 `merge:ci`，避免每次合并重复跑 e2e。

快车道合并到本地 main 走本地快检，不推远端：

```bash
pnpm merge:local
```

前置：当前 checkout 在该分支、工作区干净、分支已 rebase 到 main（main 是分支祖先）、提交信息符合 `type(scope): 描述` 且不含 merge commit。守卫 `localMergeBlockReason` 先分类 `git diff --no-renames main...HEAD`（重命名展开成旧/新两条路径，避免移动协议或检查脚本后只剩新路径）：忽略文档与普通测试源码（`*.test.*` / `*.spec.*`，`tests/**` 中除门禁基线/配置外），任意层的构建/测试配置与被引用的门禁脚本（`package.json`、`tsconfig*.json`、`vite.config.*`、`lingui.config.*`、`playwright.config.*`、子包 `scripts/`）、`tests/perf/**`、协议、未知/共享包归 `full`；仅服务端/桌面消费的共享包（`packages/runtime` / `packages/platform` / `packages/web-shell`）与跨包归 `mixed`；`.github/**`、根目录 `scripts/**`、`tests/unit/**` 与 `.claude/**` 归 `ci`；`full`/`ci`/`mixed` 直接拒绝并提示改用 `merge:ci`。通过后门禁按完整 diff 用 `scripts/ci-scope.mjs` 分类，在本机依次跑：

- 只有 `docs/**`、`*.md`：`pnpm check` 与 `pnpm check:docs`
- 改到 `server/**`：加 `check:css`、`deadcode`、`typecheck`、单测与 server 测试
- 改到 `web/**`（含 `packages/export/src/generated/styles.ts`）：加 i18n catalog 校验、web 构建与发布构建剥离检查
- 只改普通测试文件：`tests/unit` 归 `ci`（格式、文档、类型与单测，不跑 server 测试/web 构建/e2e）；包内联测试跟随所在包
- 协议、根/子包配置与检查脚本、锁文件、`tests/perf/**`、共享包与认不出的路径：归 `full`，`merge:local` 在第一步就拒绝，改走 `merge:ci`
- `.github/**`、根目录 `scripts/**`、`tests/unit/**` 与 `.claude/**`（即使和某个包源码一起改）：归 `ci`/被守卫拦截，`merge:local` 同样拒绝，改走 `merge:ci`

默认全量，只有能明确归类的改动才缩小范围；`--force docs|ci|server|web|desktop|full` 只给远端 dispatch 调试用。本地门禁不跑性能与 e2e；需要它们时用标准/高风险档的托管 CI，或按 [PERF.md](PERF.md) 手动运行。全绿后才 ff 合并进本地 main，不推送远端；通常几十秒到几分钟。`--dry-run` 只打印将执行的检查与写操作（仍会执行守卫与前置检查）。合并前会检查线性历史与提交信息格式，不符合直接拒绝。

标准档与高风险档走托管 CI 门禁：

```bash
pnpm merge:ci        # 推任务分支跑托管 CI，绿了只合并本地 main，不推 main
pnpm merge:main      # 同上并推送 main；仅在明确要求同步远端/发版时用
```

两者都把分支推上去，对分支 `workflow_dispatch` 跑 CI（静态/平台测试/构建 + 按路由的 e2e，不含性能门禁），把当时本地 main 的 SHA 作为 `base` 传入以计算改动范围，绿了才 ff 合并本地 main；`merge:main` 额外推送 main。门禁开始前要求分支已基于最新 main；CI 通过后若 main 已前进，合并会被拒绝并提示先在分支上 rebase main 再重跑。`--skip-ci` 只用于同一 commit 已在远端跑过通过的门禁（例如上一次 `merge:ci` 或 nightly `main-full`）的情况。`merge:local`、`merge:ci`、`merge:main` 共用主工作区 git common dir 下的 `hermit-merge-gate.lock`：同一仓库同时只允许一个门禁推进 main，后到者排队等待；持有进程已退出或超过 2 小时的陈旧锁自动清理。main 不在每次 push 时重复跑 CI：合并后 main 就是分支验证过的同一个 commit；每天 18:00 UTC 对 main 跑一次全量（`main-full` 与 `flake-watch`），自托管 `perf-gate` 每日跑夜间性能门禁；兜住分层漏检、绕过门禁的直接推送和长期性能回退。

不直接推 main：本地 main 只由三个合并入口 ff 推进，合并前都会检查线性历史与提交信息格式；需要同步远端时用 `pnpm merge:main`。

布局相关的失败先按环境时序判断：本地通过不代表修好。可先用 CDP `Emulation.setCPUThrottlingRate` 节流 4–6 倍并 `--repeat-each` 在本机尝试复现；复现不了就以 CI 慢机为准。断言阅读位置时比较视口顶部那一行，不要比较 `scrollTop`——上方占位行晚测量会改变滚动偏移，而阅读位置不变。

终端起不来时的 `node-pty` 修复见 [OPERATIONS.md](OPERATIONS.md#终端起不来)。

### 一个测试是否值得存在

新增测试前回答四个问题：

1. 它保护哪个生产入口、哪个可观察结果？
2. 依据是哪条行为、缺陷、核心体验不变量（[EXPERIENCE.md](EXPERIENCE.md)）或规则？
3. 现有测试为什么覆盖不到？
4. 最小的失败输入是什么，放在哪一层？

答不上来就不加。测试走真实入口，断言可观察结果；只 mock 昂贵或不确定的边界（网络、时钟、子进程），不要 mock 被测逻辑本身。回归测试先让新用例失败，再修到通过。

性能预算：单文件 <5s，不出现 ≥100ms 的真实等待，模块只加载一次；需要等待时用条件轮询，不用固定 sleep。性能门禁、账本与基线预算见 [PERF.md](PERF.md)。

验证真实运行：

- 命令通过不等于交互正确。UI、桌面壳、原生壳改动按 `docs/VERIFY.md` 在真实运行的应用上走一遍，截图和关键响应放 `artifacts/`。
- 属性测试用 fast-check（`server/src/claude/view.property.test.ts`、`tests/unit/` 里的 `property:` 用例）。生成式用例限制 `numRuns`，失败时保留 fast-check 打印的 seed。
- 解析器改动跑 `pnpm -C server view:corpus`：把本机真实会话截成前缀 + 追加，比较增量解析与全量重读的 items、turns、branches 与 summary。改行为前先 `--dump tmp/view-baseline.json`，改完 `--compare tmp/view-baseline.json`；只比较字节内容未变的会话。它读 `~/.claude/projects`，只写临时目录；dump 含会话原文，只放 `tmp/`，不进 CI。
- 本地提醒在 `scripts/verify-gate.mjs`：Claude Code 通过 `.claude/settings.json` 的 Stop 调用，检查本轮改过代码后是否跑过验证（含 `pnpm check` 格式与 lint，`pnpm -C web build` 不能替代）；`docs/` 与 `tmp/` 不在检查范围，不做 shell / Git 命令静态拦截。其他 agent 可用 `--host generic` 按脚本头部的中立事件格式接入。验证基础设施规则默认 observe，只提醒不阻断；`HERMIT_INFRA_GATE=off|observe|enforce` 切换，误报清零后再 enforce。Hermit 会把 CLI 的 `system/informational` 反馈显示为 notice，提醒在终端和 Hermit 里都可见。
- e2e 的固定等待只用于动画/防抖窗口；新用例优先条件断言。用例不稳定先找根因，不要靠 sleep、重试或 skip 变绿；确实修不了就删除并写明原因。
- flake 处理：CI 的 e2e 重试一次，首次失败、重试后通过的用例由 `tests/e2e/flaky-reporter.ts` 记入 `test-results/flaky.txt`，并在日志和 GitHub 注解里点名；它仍是 flake，按根因排期修，不算已修复。同一条用例一周内 flake 两次，就加 `@quarantine` 标签（`test('…', { tag: '@quarantine' }, …)`）：阻塞的 e2e 用 `--grep-invert @quarantine` 排除它，每天一次的 `flake-watch` 仍会重复跑。隔离要带原因和负责人，修好或删除后再摘标签。

### 协议 v2 测试开关

`HERMIT_PROTOCOL_V2` 是服务端协议 v2 的测试开关，不是用户设置项（不进入配置、设置界面或 `config.json`），只用于测试与受控验证。

- 取值：未设置、空、`0`、`false` 关闭；`1`、`true` 开启（忽略首尾空白、大小写不敏感）。其余值按关闭处理并写一次结构化日志 `feature_flag_invalid`（`flag:'HERMIT_PROTOCOL_V2'`、截断到 64 字符的 `value`；同一原始值每进程只记一次，见 [OPERATIONS.md §4](OPERATIONS.md#日志)）。
- 关闭时（默认）：`hello`、`/api/meta`、`/api/health` 不出现 `protocolEpoch`，`hello`/`/api/meta` 能力表为 epoch 1 基线加 additive 能力（`session_bounded_detail`、`session_state_watch`；默认关闭时也声明，供新客户端在 hello 后按名协商；`CLIENT_CAPABILITIES`/`SERVER_CAPABILITIES` 与首帧 `initialClientCapabilities()` 仍为 0.2.4 基线且不含 additive），`client_state.capabilities` 走旧解析器（16 上限 + 白名单，白名单含基线加 additive，未知能力与 epoch 2 扩展能力仍整条拒绝），`run_resync` 不回显 `reset`。
- 开启时服务端按 epoch 2 声明 `protocolEpoch: 2` 与 epoch 2 能力表加 additive 能力，`client_state.capabilities` 走 v2 校验（未知过滤、去重、逻辑上限 32、硬上限 64），`run_resync` 接受 `cursor`/`reset` 并回显 `reset:true`；协议语义见 [ARCHITECTURE.md §4.1](ARCHITECTURE.md#websocket-ws)。
- 测试代码用构造选项显式开启：`new Hub(..., { protocolV2: true })`、`apiRouter({ ...deps, protocolV2: true })`；显式选项优先于环境变量，未传时分别读取 `HERMIT_PROTOCOL_V2`。`protocol-flag.test.ts` 覆盖解析与日志，`hub-capabilities-v2.test.ts`、`protocol-epoch.test.ts` 覆盖开启/关闭两条路径。

### Runner 存储开关（F1）

`HERMIT_RUNNER_STORAGE` 是服务端 Runner 存储边界（F1）的测试开关，不是用户设置项，只用于测试与受控验证。

- 取值解析同 `HERMIT_PROTOCOL_V2`：未设置、空、`0`、`false` 关闭（默认）；`1`、`true` 开启（忽略首尾空白、大小写不敏感）；其余值按关闭处理并写一次 `feature_flag_invalid`（`flag:'HERMIT_RUNNER_STORAGE'`，见 [OPERATIONS.md §4](OPERATIONS.md#日志)）。
- 关闭时沿用旧单存储路径（`STATE_DIR/queue.json`、`runs.json`、`processes.json`、`run-spool/`、`DATA_DIR/task-inventory/`）与直接写回，不创建 `STATE_DIR/runner/`、`outbox*`、`session-runtime.json` 或迁移文件；旧入口启动前评估迁移状态：无状态文件、`prepared`、`rolled_back` 允许启动，`committed`（或状态文件损坏）以 `state_migration_committed` 拒绝并以 1 退出。
- 开启时 Runner 域读写 `STATE_DIR/runner/<HERMIT_RUNNER_GENERATION>/`，写回经 `outbox.jsonl`/`outbox.meta.json` 与 API 侧 `OutboxConsumer`（启动闸门就绪后消费、先业务写再写 `runner-outbox-ack.json`），会话运行态写 `session-runtime.json`；首次开启启动在实例守卫与取得 `instance.lock` 后、创建 Runner 域前自动迁移旧条目（持 `ops.lock`，`prepared` → 备份 → 构建新代 → `committed` → 移入 `migrated-legacy/<stamp>/`），失败保持旧数据并以 1 退出，下次启动续跑；崩溃点、自愈、旧入口 gate 与 `prepared`/`rolled_back` 行为见 [OPERATIONS.md「Runner 存储布局与迁移」](OPERATIONS.md#runner-存储布局与迁移f1)。
- `HERMIT_RUNNER_GENERATION`：代际号，正整数（忽略首尾空白），缺省与非法值（非正整数、畸形、超出安全整数）均回退 `1` 且不写日志；选择 `STATE_DIR/runner/<gen>/`，也决定 `hermit export-legacy` 导出哪一代。
- 回退命令 `hermit export-legacy [--state-dir <STATE_DIR>] [--json]`：停止 server 且无活跃工作后把 `committed` 代导出回旧路径并写 `rolled_back`，删除 `runner/<gen>/`（保留备份），不自动切开关；退出码 0（`exported`/`no_export_needed`/`already_rolled_back`）、1（`export_legacy_failed`，带 `reason`）、64（用法错误）。阻断项、`legacy_target_changed` 与 JSON 字段见 [OPERATIONS.md「Runner 存储布局与迁移」](OPERATIONS.md#runner-存储布局与迁移f1)。
- 测试：`runner-storage.test.ts`（开关解析/日志、路径、`run-spool` 按代际、背压）/ `outbox.test.ts`（outbox 格式、合并/丢弃、背压、尾部半行修复、压缩）/ `applier.test.ts`（消费器顺序、去重、缺口、未知事件、重试）/ `session-runtime.test.ts`（种子、版本、损坏隔离）/ `startup.test.ts`（启动闸门）/ `migration.test.ts`（迁移状态机、备份/新代、崩溃续跑、gate）/ `export-legacy.test.ts`（导出、阻断、CLI JSON/退出码）/ `migration-entry.test.ts`（真实子进程入口：gate、首启迁移、守卫先于迁移）/ `idle.test.ts`（空闲判据与导出活跃计数）；隔离与操作步骤见 [VERIFY.md「Runner 存储与迁移（F1）」](VERIFY.md#runner-存储与迁移f1)。

### 前置探针

旧壳（0.2.4）与内部 IPC 的前置探针脚本放在已忽略的 `tmp/`（`tmp/p0-v024-probe/scripts/`、`tmp/p0-prototype/`），不进仓库、不随产品分发，也不替代 `tests/` 的回归测试；证据 JSON、原始结果与报告同样写 `tmp/`。

- **隔离**：每次运行用 `mkdtemp` 建独立临时根，把 `HERMIT_STATE_DIR`/`HERMIT_DATA_DIR`/`HERMIT_DESKTOP_HOME` 指向该根，`PORT`/`HERMIT_DESKTOP_PORT` 用空闲端口，`CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`CLAUDE_BIN` 指向隔离路径；不写 `~/.hermit-ai`、`~/.claude`、`~/.codex`。启动被测 server 前先清掉环境中的全部 ambient `HERMIT_*`（尤其 `HERMIT_RUNTIME_BUILD_KEY`/`HERMIT_RUNTIME_BUILT_AT`/`HERMIT_RELEASE_HOOK`）与 `PORT`/`HOST`、`CLAUDE_*`/`CODEX_*`、`ELECTRON_RUN_AS_NODE`，再显式传入受控变量，避免污染运行时身份。清理只按记录的 pid 与唯一隔离根匹配（进程命令行含临时根），不按进程名批量杀。
- **0.2.4 产物与校验**：优先用仓库 tag `v0.2.4` 自建（不下载已发布 DMG）：`git archive v0.2.4 | tar -x -C <临时目录>` 后 `pnpm install --frozen-lockfile`、`pnpm runtime:dist`、`pnpm desktop:dist:arm64:fast`，另解压便携归档供 CLI 探针使用。便携归档、App 二进制与 stage manifest 的 SHA-256 记入探针目录的 `artifacts/manifest.json`，便携归档保留在 `artifacts/`，App 按命令重建；探针用 0.2.4 检出里的 `server/node_modules/.bin/tsx`（根 `node_modules` 不含 tsx）。fast 构建的 App 未公证，不是发布包。
- **运行**：`node tmp/p0-v024-probe/scripts/probe.mjs --worktree=<仓库> --v024-dir=<0.2.4 检出> --app=<检出>/desktop/dist/mac-arm64/Hermit.app --archive=<解压归档>`（`--only`/`--scenario` 见其 `README.md`）；内部 socket 与 handle 原型用固定便携 Node（版本以 `desktop/node-runtime.json` 为准，如 `~/.hermit-ai/runtime/node/current/bin/node`）运行 `tmp/p0-prototype/socket-proto.mjs`、`boundary.mjs 102 103 104 105 106`、`STEPS=25 RUNS=2 handle-handoff.mjs` 等。本机 Node 26 的 `sun_path` 放宽不代表产品固定 Node 行为。
- **真实模型回合**：探针默认 0 次真实模型回合（不调用模型）；若探针路径会触发真实模型回合，按 [VERIFY.md 真实模型回合](VERIFY.md#真实模型回合) 在任务书一次列全路径与回合次数上限。

## 4. 代码约定

长期不变量与工作流以根目录 [AGENTS.md](../AGENTS.md) 为准，这里不重复。只补几条测试/协议/提交约定：

- **协议改动**：先改 `packages/protocol/src/index.ts`，再同步 server 与 web；避免两端各写一份类型。
- **测试位置**：纯逻辑放 `tests/unit/`；与实现耦合的放 `server/src/**/*.test.ts`；跨进程/UI 走 `tests/e2e/`。
- **注释**：写契约、原因和取舍，不写逐行旁白；能从代码直接读出的不复述。
- **不制造共享追加点**：一项内容一个文件；顺序、计数和清单尽量派生，不靠多处同时维护同一个列表或计数器。
- **提交**：`type(scope): 中文描述`，按逻辑拆分；格式化与功能改动分开提交。详见 [CONTRIBUTING.md](../CONTRIBUTING.md#提交规范)。

## 5. 调试

- `GET /api/health`：实例 pid、owner、buildId、活跃 run/task 计数；排空期间仍可读。
- `GET /api/meta`：运行时元信息。
- server 日志：桌面壳写入 `~/.hermit-ai/logs/server.log`；`HERMIT_LOG_FILE` 可覆盖。
- 状态目录：默认 `~/.hermit-ai`；主仓库 dev 是 `~/.hermit-ai-dev`，worktree dev 是 `<worktree>/tmp/dev-state`（运行时以 `instance.json` 为准）。排查时可以临时指向空目录，避免污染真实状态。
- 进程残留：`processes.json` 记录 server 启动的 run 与终端；下次启动会清扫。
- 端口冲突：server 与 Vite 端口都可配置（`PORT`、`HERMIT_API_PORT`、`HERMIT_WEB_PORT`）。

## 6. 文档维护

分工、写作与分层见 [docs/README.md](README.md) 和根目录 [AGENTS.md](../AGENTS.md)；相对链接与标题锚点由 `pnpm check:docs` 校验。

## 7. 依赖升级

`@anthropic-ai/claude-agent-sdk` 决定内置的 Claude Code CLI：SDK `0.3.x` 对应 CLI `2.1.x`，升级 SDK 会同时换掉各平台包里的 CLI 二进制。

便携运行时 Node 版本同样固定：升级时改 `desktop/node-runtime.json`（version、各平台下载地址与官方 SHA-256）与相关测试常量，重新 `pnpm runtime:stage` 核对 `.hermit-node.json` 的 `nodeKey`/版本、原生模块与三平台 stage/归档构建，再跑受影响单测与 `pnpm runtime:verify`；`desktop/.cache/node-runtime` 缓存按版本/平台/架构隔离，旧缓存可删。不要手改 `runtime/node/` 或 stage 内 Node 二进制。

- 日常跟 Dependabot 的 `npm-minor-patch` PR（每周一巡检）。`0.x` 的 caret 只放行 patch，跨 minor 要手动改 `server/package.json` 的范围。
- 合并前 `pnpm install`，确认 `node_modules/.pnpm/@anthropic-ai+claude-agent-sdk-<platform>-*` 里各平台包版本一致，再跑 `pnpm verify`。
- CI 覆盖不到 CLI 的启动行为。SDK 升级后要实际新建一个会话发两轮：第一轮的工具集里应有 MCP 入口工具（`mcp__*`），第二轮的 `cache_read_input_tokens` 命中上一轮的前缀。用隔离实例验证（`HERMIT_STATE_DIR=tmp/<name> PORT=8892 pnpm -C server start`），避免写到正式状态。
