# worktree 自动归到主仓库项目

Status: accepted (2026-11-23)
这不是现状依据；当前行为见 [ARCHITECTURE.md §6](../ARCHITECTURE.md#6-会话读取) 与 [COSTS.md §2](../COSTS.md#2-事件与事实)。

## 问题

项目身份由 cwd 目录决定：`ProjectInfo.id` 是路径的编码，会话的 `projectPath` 取转录里的 cwd。同一仓库的 linked worktree 是另一个 cwd，于是侧栏、费用和搜索把它当成另一个项目；编排流程还会为每个 worktree 显式 `POST /api/projects`，侧栏因此出现一排平级项目。CLI 的会话存储同样按目录分开，但它的选择器按需聚合同一仓库的 worktree（`Ctrl+W`），并且没有常驻项目列表，所以用户在 CLI 里感知不到这种分裂。

## 决定

项目分组先把 linked worktree 归到主仓库根，再应用 `config.projectMerges`。自动归并只改分组键：`SessionSummary.projectPath`、执行 cwd、resume、文件和 Git 始终是真实路径，不移动目录、不写 jsonl。从 worktree 会话新建会话仍在原 worktree 执行；目录已删则由 `missingPaths` 回退到主根，并在草稿页提示原目录不存在。

自动归并优先于旧的手动合并：`projectMerges` 里端点是 worktree 的条目在读取和写入校验时都忽略。这些条目是在自动归并之前记录的，按新规则重放会把整个主仓库并到目标项目；写接口只存归一后的主根端点。

识别不跑 git 子进程：

- 现存目录读 `.git` 文件里的 `gitdir:`；指向 `<repo>/.git/worktrees/<name>` 时主根是 `<repo>`。普通 `.git` 目录（仓库子目录）与 submodule 不归并，包括 worktree 内的 submodule（`<repo>/.git/worktrees/<name>/modules/<sub>`）。
- 已删除目录按默认布局 `<repo>/.claude/worktrees/` 反推，且要求候选主根仍是有 `.git` 的目录。
- 结果按 canonical 路径缓存；全量重建和 60s 对账时清空，写路径用不复用缓存的解析。这样 `git worktree repair` 或主 checkout 移动后，读模型最多滞后一个对账周期，写操作总是按当前磁盘状态判断。

`ProjectInfo.paths` 包含自动归并的 worktree 拼写，`knownProjectPaths()` 仍授权真实 cwd。`mergedSources` 只列手动合并源；自动归并不算合并，所以合并入口仍然可用。已删 worktree 拼写进入 `missingPaths`，客户端只把它用于新会话回退，不当作合并源缺失的警告。

手动合并保留为兜底：旧目录、独立 clone、非 git 目录，以及默认布局之外且已删除的 worktree，git 关系都认不出来。合并 API 的 `from` 不允许是 worktree（否则会把整个主仓库合并走），`to` 会归一为主仓库。

hidden 的 worktree 路径被忽略：用户当年删除的是独立的 worktree 项目，自动归并后不应升级为删除主仓库。删除 worktree claim 只删 claim，不动主仓库的合并与未读。添加或恢复 worktree 则视为主仓库重新出现：清掉主根的 tombstone，并解除主根的手动合并，行为与添加被合并源一致。

## 考虑过的方案

- **每次跑 `git rev-parse --git-common-dir`**：`listProjects()` / `knownProjectPaths()` 在授权热路径上，按会话数次启动子进程不可接受。
- **把 worktree 写成 `config.projectMerges`**：每次新建 worktree 都要写配置；已删除的 worktree 无法在创建时补记；还会和用户的手动合并混在一起。
- **删除手动合并**：仍要覆盖旧目录、独立 clone 和非 git 目录，自动规则认不出来。
- **按转录存储目录名归属会话**：CLI 在进入/退出 worktree 时移动转录，首条 cwd 与目录名可能不一致；cwd 是执行事实，继续以 cwd 为准。

## 代价

- 默认布局之外、目录已删除的 worktree 识别不到，只能手动合并。
- 同源的旧合并条目被忽略后不会自动清理；用户可以在“合并项目”里重新选择主根。
- 主项目的 `ProjectInfo.paths` 会变长（包含历史 worktree 拼写），前端按成员路径匹配，排序配置里的旧 worktree 项由现有合并逻辑丢弃。已删 worktree 拼写同时进入 `missingPaths`，只影响新会话的回退。
- 自动归并发生在手动合并之前，所以 worktree 跟随主根一起被合并；这保持了 `projectMerges` 的单向单层约束。
- hidden 集合里的旧 worktree tombstone 不再有显示效果，但也不会删除用户配置。

## 验证

- `server/src/claude/worktree-root.test.ts`：路径规则、`.git` 文件、相对 gitdir、worktree 内 submodule、普通子目录、已删 worktree、缓存与 fresh 解析。
- `server/src/claude/project-merge.test.ts`：自动归并在手动合并之前，worktree→root 自合并被丢弃，旧 worktree 端点条目被忽略，写入校验与读模型结果一致。
- `server/src/read-model/model.test.ts`：worktree 会话归主项目、paths 包含 worktree、hidden worktree 不隐藏主项目、hidden 主根隐藏整组、worktree claim 不覆盖主项目名、已删 worktree 进入 `missingPaths`。
- `server/src/costs/aggregate.test.ts`：worktree 会话计入主项目汇总，明细保留真实 cwd。
- `server/src/http/projects.test.ts`：worktree 不可作合并源、合并到 worktree 归一为主根、重命名/删除 worktree id 的语义、注册 worktree 保留执行授权、主根 tombstone 下添加/恢复 worktree、旧合并条目不阻塞新合并。
- `tests/unit/project-paths.test.ts`：存活 worktree 成员保留真实 cwd，已删 worktree 回退到主根并报告原目录。
- 真实 dev 实例：旧 `W → 无关项目` 合并下 Hermit 仍独立；worktree 会话新建会话标签为 `Hermit（worktree 名）`，已删 worktree 显示回退提示。
