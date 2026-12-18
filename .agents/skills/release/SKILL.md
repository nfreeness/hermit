---
name: release
description: 发布 Hermit 新版本。用户说「发版」「发布 0.1.2」「发个新版」「出个 release」时使用：定版本号、准备 CHANGELOG 并让用户审阅、再构建签名公证并上传 GitHub Release。Use when the user asks to cut a release, publish a version, or ship a new build.
---

发版步骤、版本号规则和命令选项以 [docs/OPERATIONS.md §5](../../../docs/OPERATIONS.md#5-版本与发版) 为准；这里只写 agent 的执行纪律。

## 定版本号

- 用户给了版本号就用；只说「发个新版」时按规则建议一个并说明理由：PATCH 默认（修 bug、小功能、行为微调），破坏性变更或里程碑才 MINOR。
- 版本号只升不降，且必须大于当前根 `package.json` 的 `version`；预发布用 `<version>-beta.N`。

## 前置检查

- `git status --short` 必须干净；`git fetch origin main` 后本地 `main` 必须等于 `origin/main`。落后先同步，领先先向用户说明并推送——发布要求干净且同步的 `main`。
- 必须在主工作区的 `main` 上执行，不能在任务分支或 worktree 里发版。
- 本机需要 `gh` 登录、Developer ID 证书和公证凭据（`NOTARY_KEYCHAIN_PROFILE`，或 `APPLE_*` 环境变量）；缺了会构建失败，先确认再跑。
- 确认最近一次月度 8h `soak` 与 `desktop-gate` nightly 通过（`gh run list -w CI`、`gh run list -w perf-desktop.yml`）；超过一个月没跑或变红时，先 `gh workflow run CI -f soak=true` 并处理失败再发版。

## 第一步：只准备，然后停下

```bash
pnpm release <version>
```

它同步版本号、递增构建号、生成 CHANGELOG 草稿到 `tmp/`，**不提交、不构建**。

把 `CHANGELOG.md` 的当前版本段落（或草稿）改写成用户语言后给用户看，等用户提意见或定稿。
写法按 §5「更新日志怎么写」：一条一句、只说用户能感知的结果、每版 1–4 条，不写实现细节和
内部术语；草稿里的提交式措辞不能直接贴给用户。

不要自己定稿后不经确认继续，也不要在用户确认前运行 `--continue`。

## 第二步：用户定稿后才继续

用户明确确认发布说明后，先执行本机发布 hook（如果配置了）：

```bash
if [ -n "${HERMIT_RELEASE_HOOK:-}" ]; then "$HERMIT_RELEASE_HOOK" pre; fi
```

hook 负责本机特有的环境准备（例如代理模式）。没设置就跳过；设置了但失败就停下确认，不要忽略。然后运行：

```bash
pnpm release <version> --continue --yes
```

它会提交版本号与 CHANGELOG（同一个 commit）→ `pnpm verify` → ff 合并并推送 `main` → 双架构构建、签名、公证 → 打 tag → 建 Release 并上传产物与 `SHA256SUMS.txt` → 验证 feed。

- `--continue` 会推送 tag，是对外发布动作且不可撤销；没有用户确认绝不执行。
- tag 推上去不能删、不能改指向。

发布结束（成功或放弃重试）后恢复本机环境：

```bash
if [ -n "${HERMIT_RELEASE_HOOK:-}" ]; then "$HERMIT_RELEASE_HOOK" post; fi
```

失败还要重试时不要 post；post 失败要说明，不要静默放过；会话中断也要手动检查本机环境。

## 失败与续跑

- verify 或构建失败：修复后重跑同一条 `--continue` 命令。
- tag 已推、上传中断：同一条命令复用 tag 并补传；已合并就在 `main` 上直接跑。
- `--skip-build` 只用于同一次构建的断点续传，不能拿跨次残留产物发版。
- 不要用 `pnpm version:set` 或 `pnpm desktop:release` 代替发版流程。

## 完成后

报告 Release 地址、版本号与产物清单；提醒用户重启 App（或「设置 → 关于」手动检查）才能看到更新。旧的 Release 不要删，差分下载需要旧 tag 的 blockmap。
