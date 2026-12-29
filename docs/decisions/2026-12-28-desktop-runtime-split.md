# 桌面壳与本地 server 运行时分离

Status: accepted (2026-12-28)
这不是现状依据；当前行为见 [ARCHITECTURE.md §2](../ARCHITECTURE.md#2-进程模型)、[OPERATIONS.md §2](../OPERATIONS.md#2-数据位置)。

## 问题

桌面 App 目前从自己的 `.app` 包内直接启动 server（`Resources/stage/server`，借 Electron 二进制当 Node），退出或安装更新时先停掉 server 并回收子进程。正在跑长任务的 harness 会话由 server 托管，于是替换桌面 App（自动更新或本地 fast 安装）必然打断任务。功能快速推进阶段桌面 UI 也随 server 版本走，换 App 不能立即看到新界面。旧 `feat/task-module`、`feat/workbench-mobile` 分支以任务模块和 protocol v2 为前提，已经放弃，不能作为这次拆分的基础。

## 决定

**按「稳定 runtime + 独立客户端」拆分，界面独立提前做，服务端升级延后到空闲。**

- **runtime 移出 `.app`**：继续发布单个 App 包；打包版启动前把 App 内的 `stage`（server + web + 依赖）复制到 `~/.hermit-ai/runtime/`，从副本拉起 server。布局按构建键分目录，`node_modules` 按依赖键在 `runtime/deps/<depsKey>` 共享；fast 重建复用同一依赖副本，只复制代码与 web。App 更新不删除旧 runtime 目录。`HERMIT_DESKTOP_STAGE_DIR` 是开发/验收用的原地 stage 覆盖，不走复制。
- **客户端自带 UI**：Electron 与手机壳加载各自打包的 `web/dist`，通过可配置的 server 地址与 token 连接 API/WS；server 仍保留一份自带 Web UI 给浏览器访问。换 App 立即生效，不等 server 升级。
- **常驻生命周期**：桌面退出、自动更新、fast 安装都不再停止 server，也不因活跃会话拒绝安装；新客户端附着到已经健康的 server。用户显式停止服务才停。
- **server 升级延后**：新 runtime 先落盘登记为待切换，没有运行中的会话、任务与终端时再优雅切换；切换失败回滚旧版本。新 UI 必须容忍旧 server，API/WS 走能力协商与向后兼容；用户主动「立即切换」才中断并明确告知影响。
- **三平台边界**：进程启动/回收、服务托管（LaunchAgent / systemd user / Windows 计划任务）、runtime 打包按平台/架构适配；第一阶段先落 macOS 路径，但接口不写死 macOS。桌面壳继续使用 Electron，不因本次拆分重写为 GPUI。
- **旧分支冻结留档**：不合并、不 rebase 两个旧 feat 分支；只借鉴实例归属、陈旧进程校验、登录竞态等经验，代码与新设计按 main 重写。原生手机 App 留到下一阶段，从 main 新开分支，只带会话/审批/配对/推送，不带任务模块。

## 考虑过的方案

- **界面继续由 server 提供，等空闲切 server 时一起更新**：少做一层客户端协议兼容，但功能快速推进阶段换 App 后看不到新 UI，之后还要再迁一次。
- **旧 feat 分支摘任务模块后合并**：落后 main 三百多个提交，协议与任务模型都已改变，冲突和回归面远大于重写。
- **把 server 拆成独立发布物**：能独立升级 server 或做无头机器，但本次目标不需要；先单包分发、运行时复制出去，后续有需要再单独发 runtime。
- **做 socket/PTY 热交接**：能连 server 升级也不中断，但需要常驻 holder 与 PTY 交接协议，远大于「换 App 不打断任务」的最小需求；先做生命周期分离与空闲切换。

## 代价

- 首次安装或依赖变化后需要在状态目录复制一份依赖（APFS 克隆，一次数秒）；之后按内容键复用。
- 客户端与 server 可以版本不一致，必须维护 API 兼容与能力协商；新界面要能降级连接旧 server。
- 旧 runtime 版本目录需要等没有进程引用后再回收；已由 `@hermit/runtime/gc` 与 CLI `cleanup` 落地（见 [ARCHITECTURE.md](../ARCHITECTURE.md) 旧运行时回收、[OPERATIONS.md](../OPERATIONS.md) GC 一节），不提供自动即时回收，依赖保留宽限期与引用保护。
- server 启动已改用随包分发的便携 Node 运行时（`runtime/node/<nodeKey>`），不再借当前 App 的 Electron 二进制；旧 Electron-only runtime 仍可附着与跨类型回滚。

## 验证

- `tests/unit/desktopRuntime.test.ts`：runtime 复制到状态目录、依赖共享与复用、构建键变化生成新目录且保留旧目录、缺失/损坏 manifest 的确定性回退、不修改源 stage。
- 桌面设置 `HERMIT_DESKTOP_HOME`/端口后实际替换 App：运行中的长会话 server pid 与任务不断，新 App 附着；
- 新 App + 旧 server 界面可用、旧 App + 新 server 作为回滚可启动；
- 空闲时切换新 runtime、失败回滚；三平台打包/服务适配在对应平台补齐后各自验证。
