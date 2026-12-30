# 合并分档按改动面、去掉文件数/行数门槛

Status: accepted (2026-12-30)
这不是现状依据；当前行为见 [DEVELOPMENT.md §3](../DEVELOPMENT.md#合并与验证分档)。

## 问题

[2026-12-27 分档决定](2026-12-27-dev-flow-tiers-and-ci-allocation.md) 把快车道限定在「生产文件 ≤ 2 个、改动 ≤ 100 行」。文件数/行数与风险没有稳定关系：一次只删设置页视图、改文案与补样式的改动有 3 个生产文件、142 行变更（主要是删除），被推去标准档，触发托管 CI 的全量 verify 与约 50 分钟的 e2e；反过来，协议或权限改十几行仍需单独靠高风险档兜底。门槛也会诱导拆提交凑分类。

同时 `scripts/ci-scope.mjs` 有两个边界问题：除 web+server 外的多包组合（如 web+desktop、server+desktop）会落到第一个单包而不是 `mixed`；`packages/export/src/generated/styles.ts` 由 web 样式/token 生成，却按 unknown 归 `full`。`merge:local` 也没有校验改动面，验证基础设施仍可绕过 CI 从本地合并。

## 决定

- 分档按改动面，不按文件数或行数：快车道 = 文档与展示层改动（只改 web 展示、文案、样式且不碰共享状态、协议或服务端契约，含随源重新生成的 `packages/export/src/generated/styles.ts`），或单包内不触及其他档位高风险面的局部修复；其余 web 行为、跨包/共享包、新功能走标准档；高风险档不变。语义边界仍由实现会话自审。
- `scripts/ci-scope.mjs` 导出 `localMergeBlockReason(files)`：忽略文档与普通测试源码（`*.test.*`/`*.spec.*`，`tests/**` 中除门禁基线/配置外），基础设施优先且永不忽略；`full` 与 `mixed` 拒绝本地合并。基础设施覆盖任意层 `package.json`、`tsconfig*.json`、`vite.config.*`、`lingui.config.*`、`playwright.config.*`、`scripts/`，以及 `tests/perf/**`、`tests/tsconfig*.json`。
- `merge:local` 在跑门禁前调用该守卫；`full`/`mixed` 直接拒绝并提示 `merge:ci`。门禁步骤仍用完整 diff 分类，只改测试的分支会跑 `full` 的本地检查而不是退化成 docs。
- 合并脚本、`printScope` 与 CI scope 读取文件列表都用 `git diff --name-only --no-renames`：重命名展开为旧路径 + 新路径，否则移动协议/检查脚本后只剩新路径会绕过分类。
- `ci-scope` 把任意两个以上运行包归 `mixed`；生成物跟随其源包：`packages/export/src/generated/styles.ts` 归 `web`（由 `web/tokens/*.json` 与 `web/src/styles/**` 生成，web 构建与单测 `--check` 校验过期）。
- 不按目录裁剪 CI e2e 子集：`tests/e2e` 里设置页被 `smoke`、`settings-robustness`、`preferences-scope`、`shortcuts-notifications` 等多个 spec 交叉覆盖，按路径猜子集会静默漏检。纯展示改动走快车道本地合并；进入 CI 的 web 改动仍跑全量 e2e、只跑 web 相关 job。

## 考虑过的方案

- **保留尺寸门槛、把删除行排除**：仍是拍脑袋的代理指标，且要维护统计口径；直接按改动面判断更贴近真实风险。
- **按目录选相关 e2e spec**：看起来省时，但交叉覆盖无法从路径推导；漏跑的 e2e 是静默漏检，收益不值得这个风险。
- **本地守卫相信实现会话**：验证基础设施（检查脚本、perf 预算、子包配置）改坏后本地门禁读的是被改的脚本，无法自证；机器可判定的边界交给脚本拒绝。

## 代价

- 语义高风险仍可能被自审漏判，需要按 [REVIEW.md](../REVIEW.md) 的改动面检查；脚本只兜住跨包、协议、验证基础设施与未知共享包。
- 标准档 web 改动仍等全量 e2e；这是保留交叉覆盖覆盖面的代价。

## 验证

- `tests/unit/ciScope.test.ts` 覆盖多包 mixed、生成 styles→web、子包配置/检查脚本/tests perf 与 tsconfig→full、protocol+web 仍 full。
- `tests/unit/mergeTier.test.ts` 覆盖 `localMergeBlockReason` 的全部放行/拒绝输入，以及临时仓库里 `merge:local --dry-run`：跨包先拒绝并提示 `merge:ci`、纯重命名（R100 `git mv`）把协议文件移入 web 仍拒绝且 `--ci` 提示分类为 `full`、docs 通过、只改测试仍跑 full 本地门禁；`tests/unit/ciWorkflow.test.ts` 锁定 scope 步骤带 `--no-renames`。
- 文档链接与格式由 `pnpm check:docs`、`pnpm check` 校验。
