# 项目合并只覆盖归属，不移动数据

Status: accepted (2026-11-18)
这不是现状依据；当前行为见 [ARCHITECTURE.md §6](../ARCHITECTURE.md#6-会话读取) 与 [COSTS.md §2](../COSTS.md#2-事件与事实)。

## 问题

同一项目可能因 symlink、目录移动或不同写法在 `~/.claude/projects` 里出现多条路径。用户希望侧栏和费用把它们看成一个项目，但会话的 cwd、resume、文件和 Git 仍必须指向真实路径；应用也不能搬动用户目录或改写 jsonl。

## 决定

`config.projectMerges` 是单向、单层、多对一的归属覆盖（源 → 目标）。合并只影响项目汇总、筛选与侧栏分组：源不再作为项目出现，其会话、费用、搜索文本和归档归到目标；`SessionSummary.projectPath` 与执行 cwd 保持真实路径。写入走 `POST /api/projects/merge|unmerge`，在配置锁内做 canonical 校验并拒绝链/环。

## 考虑过的方案

- **物理移动或重命名目录**：改动用户文件，破坏已记录的 cwd 与正在运行的进程。
- **改会话的 `cwd` 或 jsonl**：违反 `~/.claude/projects` 只读，且改变 CLI 语义。
- **多级合并**：需要处理链、环与目标再次被合并的顺序，当前没有使用场景。

## 代价

- 源被合并后不再作为独立项目出现；hidden 目标会整组隐藏。
- 删除或重命名合并源返回 `project_merged`；删除目标时在同一次锁内解除合并。
- `ProjectInfo.paths` 可能包含 symlink 或移动拼写，不能用路径数量判断是否合并；真正的合并源看 `mergedSources`。

## 验证

- 合并后侧栏、搜索、费用归到目标；会话发送、resume、文件、Git 仍用真实 cwd。
- 拒绝链/环与 tombstone 目标；删除目标时源恢复为独立项目。
- 读模型重建后归属不变。
